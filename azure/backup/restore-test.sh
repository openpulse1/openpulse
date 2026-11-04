#!/usr/bin/env bash
# Monthly restore test: download the latest nightly backup from S3, restore it into a
# throwaway local PostgreSQL 17 (pgvector + PostGIS) inside the job container, and
# compare every table's row count with the backup manifest. The manifest was taken in
# the same snapshot as the dump, so counts must match exactly.
#
# Runs in the Container Apps job from images/restore (digest-pinned; extension versions
# must equal production's). It reads S3 with a read-only key and touches no production
# database. Besides row counts it rebuilds the cluster roles from the security catalog,
# restores WITH ownership, and requires the restored security catalog (owners, ACLs, RLS
# flags, policies, function owners/SECURITY DEFINER, default ACLs) and extension versions
# to equal the catalog captured in the backup snapshot.
# Prints one JSON line (event=restore_test) for alerting.
set -Eeuo pipefail
set +x
umask 077

: "${S3_BUCKET:?}" "${S3_PREFIX:=azure-nightly}" "${AWS_DEFAULT_REGION:=af-south-1}"
: "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
work=$(mktemp -d)
exec 2>"$work/diagnostics.log"
cleanup() {
  if [ -n "${PGDATA:-}" ] && [ -f "$PGDATA/postmaster.pid" ]; then
    runuser -u postgres -- pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null 2>&1 || :
  fi
  [ -n "${sampler:-}" ] && kill "$sampler" 2>/dev/null || :
  rm -rf "$work"
}
trap cleanup EXIT
emit() { printf '{"event":"restore_test","outcome":"%s","started_at":"%s","detail":%s}\n' "$1" "$started" "$2"; }
fail() {
  if command -v jq >/dev/null 2>&1; then
    emit failure "$(printf '%s' "$1" | jq -Rs .)"
  else
    emit failure '"required JSON tool unavailable"'
  fi
  exit 1
}
trap 'fail "line $LINENO exited with status $?"' ERR

# Runtime installation is removed; runuser, clients and extensions are image prerequisites.
for tool in aws jq runuser psql pg_restore initdb pg_ctl sha256sum; do
  command -v "$tool" >/dev/null || fail "required restore tool unavailable"
done

latest=$(aws s3 ls --recursive "s3://${S3_BUCKET}/${S3_PREFIX}/" | awk '{print $4}' | grep '/SHA256SUMS$' | sort | tail -1)
[ -n "$latest" ] || fail "no backup found"
prefix=${latest%/SHA256SUMS}
for f in openpulse.dump manifest.json SHA256SUMS; do aws s3 cp --only-show-errors "s3://${S3_BUCKET}/${prefix}/$f" "$work/$f"; done
(cd "$work" && sha256sum -c SHA256SUMS >/dev/null) || fail "checksum mismatch for $prefix"
# Check parsing in the foreground. Fail closed on identifiers the v1 TSV format cannot encode.
jq -e '
  .schema == "openpulse_backup_manifest_v2" and
  (.security.objects | type == "object" and (.relations | length > 0)) and
  (.security.cluster.roles | type == "array" and length > 0) and
  (.security.objects_query | type == "string" and length > 0) and
  (.roles | type == "array" and all(.[]; type == "string")) and
  (.counts | type == "object" and length > 0 and
    all(to_entries[];
      (.key | test("^[a-z_][a-z0-9_]*\\.[a-z_][a-z0-9_]*$")) and
      (.value | type == "number" and . >= 0 and . == floor)))
' "$work/manifest.json" >/dev/null || fail "invalid backup manifest"
expected_tables=$(jq '.counts | length' "$work/manifest.json")
jq -r '.counts | to_entries[] | [.key, (.value|tostring)] | @tsv' "$work/manifest.json" > "$work/counts.tsv"
jq -jr '.roles[] | ., "\u0000"' "$work/manifest.json" > "$work/roles.list"

export PGDATA="$work/pgdata"
mkdir -p "$PGDATA" && chown postgres "$PGDATA" "$work"
runuser -u postgres -- initdb -D "$PGDATA" -A trust >/dev/null
# Throwaway server: minimal WAL and no fsync keep the 8 GiB job disk for data. Containers get a
# small /dev/shm, so parallel index builds use mmap files in PGDATA instead of POSIX shared memory.
runuser -u postgres -- pg_ctl -D "$PGDATA" -o '-c maintenance_work_mem=1GB -c listen_addresses= -c wal_level=minimal -c max_wal_senders=0 -c max_wal_size=512MB -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c dynamic_shared_memory_type=mmap' -l "$work/pg.log" -w start >/dev/null
# Sample disk use every 15 s so each run reports its peak (headroom trend on the 8 GiB disk).
( while sleep 15; do df -B1 --output=used "$work" | tail -1; done > "$work/disk.samples" ) &
sampler=$!
# Clients run as root and connect as postgres over the local socket: the downloaded files
# are private to root (umask 077) and must stay that way.
P() { psql -X -qAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
P -c 'create database restoretest template template0'
# Rebuild cluster roles from the catalog: attributes as captured, always NOLOGIN and
# without passwords. Azure platform roles and superusers become plain NOLOGIN roles so
# memberships and ACLs resolve without copying platform privileges.
jq -c '.security.cluster' "$work/manifest.json" > "$work/cluster.json"
P -d restoretest -v cluster="$(cat "$work/cluster.json")" <<'SQL'
select format('CREATE ROLE %I NOLOGIN %s %s %s %s %s CONNECTION LIMIT %s', r->>'name',
  case when platform then 'NOSUPERUSER' else case when (r->>'super')::bool then 'SUPERUSER' else 'NOSUPERUSER' end end,
  case when (r->>'inherit')::bool then 'INHERIT' else 'NOINHERIT' end,
  case when not platform and (r->>'createrole')::bool then 'CREATEROLE' else 'NOCREATEROLE' end,
  case when not platform and (r->>'createdb')::bool then 'CREATEDB' else 'NOCREATEDB' end,
  case when not platform and (r->>'bypassrls')::bool then 'BYPASSRLS' else 'NOBYPASSRLS' end,
  (r->>'connlimit')::int)
from jsonb_array_elements(:'cluster'::jsonb->'roles') r,
     lateral (select (r->>'name') in ('azuresu','azure_pg_admin','azure_superuser','replication','localadmin')
                     or (r->>'super')::bool as platform) x
where not exists (select 1 from pg_roles where rolname = r->>'name')
\gexec
select format('GRANT %I TO %I WITH ADMIN %s, INHERIT %s, SET %s', m->>'role', m->>'member', m->>'admin', m->>'inherit', m->>'set')
from jsonb_array_elements(:'cluster'::jsonb->'memberships') m
where m->>'member' <> 'postgres' and m->>'role' <> m->>'member'
  and exists (select 1 from pg_roles where rolname = m->>'role')
  and exists (select 1 from pg_roles where rolname = m->>'member')
\gexec
SQL
# Roles referenced by grants/policies that are not in the cluster catalog (should be none).
while IFS= read -r -d '' r; do
  P -d restoretest --set=backup_role="$r" <<'SQL'
SELECT format('CREATE ROLE %I NOLOGIN', :'backup_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'backup_role')
\gexec
SQL
done < "$work/roles.list"
restore_status=0
# With ownership: owners, grants, policies and default ACLs are restored as captured.
pg_restore -U postgres -d restoretest --exit-on-error -j 2 "$work/openpulse.dump" > "$work/restore.log" 2>&1 || restore_status=$?
errors=$(grep -c 'pg_restore: error' "$work/restore.log" || true)
first_error=$(grep -m1 -E 'pg_restore: error|ERROR:' "$work/restore.log" | cut -c1-300 || true)

mismatch=0; checked=0
while IFS=$'\t' read -r table expected; do
  got=$(P -d restoretest -c "select count(*) from $table" 2>/dev/null) || got=missing
  checked=$((checked+1))
  [ "$got" = "$expected" ] || { mismatch=$((mismatch+1)); echo "MISMATCH $table expected=$expected restored=$got" >> "$work/mismatch.txt"; }
done < "$work/counts.tsv"
[ "$checked" -eq "$expected_tables" ] || fail "not every manifest table was checked"
invalid=$(P -d restoretest -c 'select count(*) from pg_index where not indisvalid')
peak_disk=$( (cat "$work/disk.samples"; df -B1 --output=used "$work" | tail -1) | sort -n | tail -1)
disk_total=$(df -B1 --output=size "$work" | tail -1)
# Security and extension parity: same query text as the backup snapshot, compared exactly.
jq -r '.security.objects_query' "$work/manifest.json" > "$work/objects.sql"
security_diffs=-1; extension_diffs=-1
if [ "$restore_status" -eq 0 ]; then
  P -d restoretest -f "$work/objects.sql" > "$work/restored-objects.json"
  jq -S '.security.objects' "$work/manifest.json" > "$work/expected-objects.json"
  jq -S '.' "$work/restored-objects.json" > "$work/actual-objects.json"
  security_diffs=$(jq -n --slurpfile e "$work/expected-objects.json" --slurpfile a "$work/actual-objects.json" \
    '[($e[0] | keys[]) as $k | select($k != "extensions" and $e[0][$k] != $a[0][$k])] | length')
  security_diff_keys=$(jq -nc --slurpfile e "$work/expected-objects.json" --slurpfile a "$work/actual-objects.json" \
    '[($e[0] | keys[]) as $k | select($k != "extensions" and $e[0][$k] != $a[0][$k]) |
      {section:$k, missing:[($e[0][$k] - $a[0][$k])[:3][] | tostring | .[0:240]], extra:[($a[0][$k] - $e[0][$k])[:3][] | tostring | .[0:240]]}]')
  extension_diffs=$(jq -n --slurpfile e "$work/expected-objects.json" --slurpfile a "$work/actual-objects.json" \
    '[$e[0].extensions[] | select(. as $x | ($a[0].extensions | index($x)) == null)] | length')
fi

detail=$(jq -nc --arg backup "$prefix" --argjson checked "$checked" --argjson mismatch "$mismatch" \
  --argjson restore_exit "$restore_status" --argjson errors "${errors:-0}" --argjson invalid "$invalid" \
  --argjson security "$security_diffs" --argjson extensions "$extension_diffs" \
  --argjson security_detail "${security_diff_keys:-[]}" \
  --arg first_error "${first_error:-}" \
  --argjson peak_disk "${peak_disk:-0}" --argjson disk_total "${disk_total:-0}" \
  '{backup:$backup,tables_checked:$checked,count_mismatches:$mismatch,restore_exit:$restore_exit,restore_errors:$errors,invalid_indexes:$invalid,security_catalog_diffs:$security,security_diff_detail:$security_detail,extension_version_diffs:$extensions,first_restore_error:$first_error,peak_disk_bytes:$peak_disk,disk_total_bytes:$disk_total}')
if [ "$restore_status" -eq 0 ] && [ "$checked" -gt 0 ] && [ "$mismatch" -eq 0 ] && [ "$invalid" -eq 0 ] && [ "${errors:-0}" -eq 0 ] \
  && [ "$security_diffs" -eq 0 ] && [ "$extension_diffs" -eq 0 ]; then emit success "$detail"; else emit failure "$detail"; exit 1; fi
