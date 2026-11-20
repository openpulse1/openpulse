#!/usr/bin/env bash
# Restores the newest nightly backup into the separate database openpulse_rehearsal on the
# production Postgres server, for Phase 3.7 rehearsals. Production data (database openpulse)
# is never written. Runnable by any authorised operator.
#   bash scripts/entities/rehearsal-restore.sh plan            read-only
#   bash scripts/entities/rehearsal-restore.sh apply           restore (asks for "yes")
#   bash scripts/entities/rehearsal-restore.sh apply --replace drop and recreate an existing rehearsal DB
#   bash scripts/entities/rehearsal-restore.sh finish-acl <workdir>  apply only the grants (and
#        compare counts) after a restore that stopped at the permission section
#   bash scripts/entities/rehearsal-restore.sh apply --rename-existing  keep an existing one as
#        openpulse_rehearsal_<ARCHIVE_SUFFIX> (default 20261008, the 8 Oct Supabase snapshot)
set -euo pipefail; set +x; umask 077
mode=${1:?plan, apply or finish-acl}; replace=${2:-}
DB=openpulse_rehearsal; SUFFIX=${ARCHIVE_SUFFIX:-20261008}
# The suffix becomes part of a database name and a SQL literal, so accept only a plain token.
[[ $SUFFIX =~ ^[a-z0-9_]{1,40}$ ]] || { echo "REFUSED: ARCHIVE_SUFFIX must match [a-z0-9_]{1,40}"; exit 2; }
ARCHIVE=${DB}_${SUFFIX}
HOST=pg-openpulse-primary-prod.postgres.database.azure.com
SERVER=pg-openpulse-primary-prod; RG=rg-openpulse-scheduler-prod
BUCKET=openpulse-backups-927120871028-afs1; PREFIX=azure-nightly
ME=$(az account show --query user.name -o tsv)
WORK=/home/lunga/openpulse-evidence-private/rehearsal-restore-$(date -u +%Y%m%dT%H%M%SZ)
[ "$mode" = finish-acl ] && { WORK=${2:?finish-acl needs the restore work folder}; [ -f "$WORK/openpulse.dump" ] || { echo "no dump in $WORK"; exit 1; }; }
IMG=postgres:17-alpine
say() { printf '\n== %s\n' "$*"; }
token() { # retries short network or DNS blips; never prints the token
  local t i
  for i in 1 2 3 4 5; do
    t=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv 2>/dev/null) && [ -n "$t" ] && break
    echo "token attempt $i failed; retrying in 15 s"; t=; sleep 15
  done
  [ -n "$t" ] || { echo "could not get a database token (network?); stopping"; exit 1; }
  export PGPASSWORD=$t; }
trap 'unset PGPASSWORD' EXIT
docker image inspect $IMG >/dev/null
pg() { local db=$1; shift; docker run --rm -e PGPASSWORD -v "$WORK":/w $IMG psql \
  "host=$HOST dbname=$db user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6 tcp_user_timeout=300000" -X -v ON_ERROR_STOP=1 "$@"; }

# Grants owned by the platform superuser (azuresu: pg_catalog, pg_stat_statements, PostGIS
# spatial_ref_sys) cannot be re-granted by the Entra admin and already exist on a fresh
# database, so they are skipped. Default privileges FOR openpulse_owner are skipped too:
# rehearsal objects are owned by the restoring admin, so they would never apply.
make_lists() {
  docker run --rm --network none -v "$WORK":/w $IMG pg_restore -l /w/openpulse.dump > "$WORK/toc.all"
  grep -vE '^[0-9]+; [0-9]+ [0-9]+ (ACL .* azuresu$|DEFAULT ACL )' "$WORK/toc.all" > "$WORK/restore.list"
  grep -E '^[0-9]+; [0-9]+ [0-9]+ ACL ' "$WORK/toc.all" | grep -v ' azuresu$' > "$WORK/acl.list"
  echo "restore entries: $(grep -cE '^[0-9]+;' "$WORK/restore.list"), grants to apply: $(wc -l < "$WORK/acl.list"), platform entries skipped: $(( $(grep -cE '^[0-9]+;' "$WORK/toc.all") - $(grep -cE '^[0-9]+;' "$WORK/restore.list") ))"; }
compare_counts() {
  say "4. Compare every table count with the manifest"
  token
  # Manifest keys become identifiers and values become literals: accept only plain table names and integers.
  jq -e '.counts | to_entries | all(.key | test("^[a-z_][a-z0-9_]{0,62}\\.[a-z_][a-z0-9_]{0,62}$")) and all(.value | type == "number" and floor == .)' \
    "$WORK/manifest.json" >/dev/null || { echo "REFUSED: manifest counts must be plain schema.table names with integer values"; exit 1; }
  jq -r '.counts | to_entries[] | "select '"'"'\(.key)'"'"' || chr(9) || count(*) || chr(9) || \(.value) from \"\(.key | split(".")[0])\".\"\(.key | split(".")[1])\";"' "$WORK/manifest.json" > "$WORK/counts.sql"
  pg $DB -At -f /w/counts.sql > "$WORK/counts.tsv"
  mism=$(awk -F'\t' '$2 != $3' "$WORK/counts.tsv" | tee "$WORK/mismatches.tsv" | wc -l)
  echo "tables compared: $(wc -l < "$WORK/counts.tsv"), mismatches: $mism"
  pg postgres -At -c "select 'size: ' || pg_size_pretty(pg_database_size('$DB'))"
  (cd "$WORK" && sha256sum counts.tsv mismatches.tsv manifest.json > RESULT-SHA256SUMS)
  [ "$mism" = 0 ] && echo "rehearsal restore ok: $DB from ${src:-$WORK}" || { echo "count mismatches: see $WORK/mismatches.tsv"; exit 1; }; }

mkdir -p "$WORK"
say "Newest backup"
latest=$(aws s3 ls --recursive "s3://$BUCKET/$PREFIX/" | awk '{print $4}' | grep '/SHA256SUMS$' | sort | tail -1)
[ -n "$latest" ] || { echo "no backup found"; exit 1; }
src=${latest%/SHA256SUMS}; echo "$src"
say "Server storage"
az postgres flexible-server show -g $RG -n $SERVER --query "{sku:sku.name, storageGb:storage.storageSizeGb, autoGrow:storage.autoGrow}" -o tsv
token
say "Databases on the server"
pg postgres -At -c "select datname || '  ' || pg_size_pretty(pg_database_size(datname)) from pg_database where not datistemplate order by 1"
exists=$(pg postgres -At -c "select count(*) from pg_database where datname = '$DB'")
echo "$DB exists: $exists"
[ "$mode" = plan ] && exit 0
if [ "$mode" = finish-acl ]; then
  [ "$exists" = 1 ] || { echo "$DB does not exist; nothing changed."; exit 1; }
  (cd "$WORK" && sha256sum -c SHA256SUMS)
  make_lists
  read -r -p "Apply the $(wc -l < "$WORK/acl.list") grants to $DB (not production) and compare counts? type yes: " ok
  [ "$ok" = yes ] || { echo "nothing changed"; exit 1; }
  say "3b. Grants"
  token
  docker run --rm -e PGPASSWORD -v "$WORK":/w $IMG pg_restore --verbose -L /w/acl.list \
    -d "host=$HOST dbname=$DB user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6 tcp_user_timeout=300000" \
    --exit-on-error --no-owner -j 1 /w/openpulse.dump
  compare_counts; exit 0
fi
[ "$mode" = apply ] || { echo "unknown mode"; exit 2; }
if [ "$exists" = 1 ] && [ "$replace" != --replace ] && [ "$replace" != --rename-existing ]; then
  echo "$DB already exists; re-run with --rename-existing (keeps it) or --replace (drops it). Nothing changed."; exit 1; fi
if [ "$exists" = 1 ] && [ "$replace" = --rename-existing ]; then
  [ "$(pg postgres -At -c "select count(*) from pg_database where datname = '$ARCHIVE'")" = 0 ] || { echo "$ARCHIVE already exists; nothing changed."; exit 1; }
  [ "$(pg postgres -At -c "select count(*) from pg_stat_activity where datname = '$DB'")" = 0 ] || { echo "$DB has active connections; nothing changed."; exit 1; }
fi

say "1. Download and verify $src"
for f in openpulse.dump manifest.json SHA256SUMS; do  # retried: this link has dropped S3 connections (19 Nov)
  for attempt in 1 2 3 4 5; do aws s3 cp --only-show-errors "s3://$BUCKET/$src/$f" "$WORK/$f" && break
    [ "$attempt" = 5 ] && { echo "download failed five times: $f"; exit 1; }; echo "download retry in 20 s: $f"; sleep 20; done; done
(cd "$WORK" && sha256sum -c SHA256SUMS)
jq -e '.schema == "openpulse_backup_manifest_v2" and (.counts | length > 0)' "$WORK/manifest.json" >/dev/null
echo "manifest tables: $(jq '.counts | length' "$WORK/manifest.json")"

say "2. Create $DB"
if [ "$exists" = 1 ] && [ "$replace" = --replace ]; then echo "existing $DB will be DROPPED and rebuilt (it is not production)."; fi
if [ "$exists" = 1 ] && [ "$replace" = --rename-existing ]; then echo "existing $DB will be RENAMED to $ARCHIVE (kept, nothing deleted)."; fi
read -r -p "Restore the backup into $DB on the production server now? type yes: " ok
[ "$ok" = yes ] || { echo "nothing changed"; exit 1; }
token
[ "$exists" = 1 ] && [ "$replace" = --replace ] && pg postgres -c "drop database $DB with (force)"
[ "$exists" = 1 ] && [ "$replace" = --rename-existing ] && pg postgres -c "alter database $DB rename to $ARCHIVE"
pg postgres -c "create database $DB template template0"

say "3. Restore by section, table data one table at a time with retries"
make_lists
# Ownership is not restored: the Entra admin holds ADMIN but not SET on openpulse_owner, so
# rehearsal objects are owned by the restoring admin. Grants and policies are restored.
# Ownership-sensitive behaviour (SECURITY DEFINER owners) is verified on production at the gate.
# TCP keepalives make a silently dropped connection fail within about two minutes instead of
# hanging for hours (seen 4-5 Nov). Larger maintenance memory speeds up the index builds.
# Long copies over this link have failed with "SSL error: bad record mac" (7 Nov, three times), and
# one restore job then had to start again from nothing. So the restore runs in pg_restore's three
# sections, and each table's data is a separate step retried up to three times. A failed COPY is one
# statement that rolls back, so a retry never duplicates rows.
restore_part() { local list=$1; shift; token
  docker run --rm -e PGPASSWORD -e PGOPTIONS="-c maintenance_work_mem=256MB" -v "$WORK":/w $IMG pg_restore --verbose -L "/w/$list" \
    -d "host=$HOST dbname=$DB user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6 tcp_user_timeout=300000" \
    --exit-on-error --no-owner -j 1 "$@" /w/openpulse.dump; }
restore_part restore.list --section=pre-data
grep -E '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA ' "$WORK/restore.list" > "$WORK/data.list"
echo "table data entries: $(wc -l < "$WORK/data.list")"
# A table too large to copy in one stream over this link (entity_discovery_observations failed
# three times on 19 Nov) falls back to chunks: pg_restore writes that table's COPY offline, and
# every 20,000 rows go in their own psql transaction, each retried up to five times. COPY text
# format keeps one row per line (embedded newlines are escaped), so splitting on lines is exact.
# A failed chunk rolls back whole; the final count comparison catches any lost or doubled chunk.
restore_chunked() { local entry=$1 sql="$WORK/one-table.sql"
  docker run --rm -v "$WORK":/w $IMG pg_restore -L /w/one.list --section=data --no-owner -f /w/one-table.sql /w/openpulse.dump
  local copy_line; copy_line=$(grep -n -m1 -E '^COPY .* FROM stdin;$' "$sql" | cut -d: -f1)
  [ -n "$copy_line" ] || { echo "no COPY statement for: $entry"; return 1; }
  local end_line; end_line=$(awk -v s="$copy_line" 'NR>s && $0=="\\." {print NR; exit}' "$sql")
  [ -n "$end_line" ] || { echo "no end of COPY for: $entry"; return 1; }
  head -n "$copy_line" "$sql" > "$WORK/chunk-head.sql"
  rm -f "$WORK"/chunk-rows-*
  sed -n "$((copy_line + 1)),$((end_line - 1))p" "$sql" | split -l 20000 -d -a 5 - "$WORK/chunk-rows-"
  local chunks; chunks=$(find "$WORK" -maxdepth 1 -name 'chunk-rows-*' | wc -l)
  echo "chunked copy: $((end_line - copy_line - 1)) rows in $chunks chunks: $entry"
  local part n=0
  for part in $(find "$WORK" -maxdepth 1 -name 'chunk-rows-*' | sort); do
    n=$((n + 1))
    { cat "$WORK/chunk-head.sql" "$part"; printf '%s\n' '\.'; } > "$WORK/chunk.sql"
    for attempt in 1 2 3 4 5; do
      token; pg "$DB" -q -1 -f /w/chunk.sql && break
      [ "$attempt" = 5 ] && { echo "chunk $n of $chunks failed five times: $entry"; return 1; }
      echo "chunk $n of $chunks: retrying in 20 s"; sleep 20
    done
  done
  rm -f "$WORK"/chunk-rows-* "$WORK/chunk.sql" "$WORK/chunk-head.sql" "$sql"; }
while IFS= read -r entry; do
  printf '%s\n' "$entry" > "$WORK/one.list"
  for attempt in 1 2; do
    restore_part one.list --section=data && continue 2
    echo "copy failed ($attempt of 2); retrying in 20 s: $entry"; sleep 20
  done
  restore_chunked "$entry" || { echo "table data failed, chunked copy included: $entry"; exit 1; }
done < "$WORK/data.list"
# The rest of the data section (sequence values) in one short step.
grep -vE '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA ' "$WORK/restore.list" > "$WORK/nondata.list"
restore_part nondata.list --section=data
restore_part restore.list --section=post-data

compare_counts
