#!/usr/bin/env bash
# Phase 3.7 milestone 1: apply the entity migrations to PRODUCTION (database openpulse).
#
#   bash scripts/entities/production-migrate.sh plan    read-only: pre-checks, state, counts
#   bash scripts/entities/production-migrate.sh apply   pre-checks again, then apply (asks for "yes")
#
# README
# - Order. The migrations in MIGRATIONS below are applied oldest first, one file per transaction
#   (psql --single-transaction), stopping at the first failure. A file whose completion probe is
#   already true is skipped, so a re-run after a stop resumes where it left off. Each applied
#   file is probed again straight away; a false probe stops the run.
# - Backend first. The backend application code (the readiness-diagnostics consumers) must be
#   released BEFORE 20261107130000_entity_readiness_diagnostics.sql is applied. apply asks for a
#   second typed confirmation before that file.
# - Rollback. There is no down-migration. A failed file rolls itself back (single transaction).
#   To undo files that did apply, restore from the backup this script verified in pre-check 1
#   (same UTC day, recorded in the evidence folder): see azure/backup/README.md and
#   skills/openpulse-backup-restore. Rows written by the application after the backup would be
#   lost by a restore, so decide quickly and stop the entity jobs first.
# - Extending. Add a migration by appending one "file|sha256|probe" line to MIGRATIONS (and the
#   same probe to scripts/entities/rehearsal-migrate.sh); rehearse it first, because pre-check 2
#   refuses any file whose probe is not true on openpulse_rehearsal.
#
# Pre-checks (plan and apply; all read-only):
#   1. A nightly backup from today (UTC) is in S3: its SHA256SUMS lists the dump, the dump object
#      exists, the manifest verifies against SHA256SUMS and has the v2 schema; and the newest
#      execution of job-openpulse-backup-prod started today and Succeeded.
#   2. Every listed migration is COMPLETE on openpulse_rehearsal by the same probes.
#   3. Every migration file's sha256 equals the value pinned below.
#   4. No other session holds a lock on an entity graph table or the graph advisory lock.
#   5. Counts before (entities, bindings, connections, receipts, matter and dependency tables,
#      public functions).
# Post-checks (apply): counts after, the readiness state, the RLS-policy and grant checks, and
# scripts/entities/rehearsal-checks.sql.
#
# Why rehearsal-checks.sql is safe on production: the whole file runs in ONE transaction that
# ends in ROLLBACK, and any failed assertion raises and aborts it, so no row it writes (test
# matters, a test retraction and its queue rows) is ever committed or visible to other
# sessions. What it does leave: sequence values it consumed are not returned (gaps only), WAL
# is written, and while it runs it holds the entity graph lock (row-exclusive on the retraction
# and queue tables plus the advisory lock), so concurrent entity writers wait for a few seconds.
# lock_timeout bounds how long it waits for others; run it while the entity jobs are idle.
#
# Secrets: the database password is a short-lived Entra token from az; it is passed to psql
# through the environment only and is never printed or written to the evidence folder.
set -euo pipefail; set +x; umask 077
mode=${1:?plan or apply}
[ "$mode" = plan ] || [ "$mode" = apply ] || [ "$mode" = probes ] || { echo "mode must be plan or apply"; exit 2; }
DB=${PROD_DB:-openpulse}
[ "$DB" = openpulse ] || { echo "REFUSED: this script only targets database openpulse (got '$DB')"; exit 2; }
REHEARSAL_DB=openpulse_rehearsal
HOST=pg-openpulse-primary-prod.postgres.database.azure.com
RG=rg-openpulse-scheduler-prod; BACKUP_JOB="job-openpulse-backup-prod"
BUCKET=openpulse-backups-927120871028-afs1; PREFIX=azure-nightly
BACKEND_FIRST=20261107130000_entity_readiness_diagnostics.sql
# The first commit whose backend carries the readiness-diagnostics consumers (released 20 Nov 2026).
BACKEND_REQUIRED_COMMIT=65a2c094073fd3f954fdb4efd0ddca72ddb0990b
LOCK_TIMEOUT=10s
REPO=$(cd "$(dirname "$0")/../.." && pwd)
STAMP=$(date -u +%Y%m%dT%H%M%SZ); TODAY=$(date -u +%Y/%m/%d)
OUT=$HOME/openpulse-evidence/production-migrate-$mode-$STAMP
IMG=postgres:17-alpine

def_has() { printf "coalesce(position('%s' in pg_get_functiondef(to_regprocedure('%s'))),0)>0" "$2" "$1"; }
granted() { printf "coalesce(has_function_privilege('service_role',to_regprocedure('%s'),'execute'),false)" "$1"; }
# file|sha256|probe. Probes are the completion probes of scripts/entities/rehearsal-migrate.sh.
MIGRATIONS=(
  "20261017010000_general_person_identity_evidence.sql|fd8091305ab47701967590b5f17ada49216a80c64109d6894ad87baf0b50cb09|to_regprocedure('public.publish_person_identities(jsonb)') is not null"
  "20261105090000_entity_matters.sql|6651ef7390e844e4861cf0e1e59a7b717894d48bfcaefd3dc1bcd75a8a81c200|to_regclass('public.entity_matter_anchors') is not null"
  "20261105100000_entity_dependencies.sql|f20e2a2beceaf777fa4adbae03a30c50c63842ed63d869954857aeaca5637dc2|to_regclass('public.entity_dependencies') is not null"
  "20261105110000_entity_retraction_reads.sql|bb3c483740379c5c8f0223a62dee4411cb8a9f7ddbc0e24e3b2b33413552e77a|coalesce(position('entity_evidence_retractions' in pg_get_functiondef(to_regprocedure('public.lookup_person_entity_evidence(text[],integer,text)'))),0)>0"
  "20261106090000_entity_link_fixes.sql|053681865379525fb3c73237029f193d6f3703c5649a6236c2f2f3a484a20507|to_regprocedure('public.entity_held_source_text(text,text)') is not null"
  "20261107100000_entity_retraction_guards.sql|db738f724fc6622cfc764f09b497d2035b459625eed5346b4c5090a81f50a6a5|$(granted 'public.entity_graph_lock()') and $(def_has 'public.queue_dependency_on_retracted()' 'perform public.entity_graph_lock()')"
  "20261107110000_entity_matter_guards.sql|86f30cb12adb5c97390ce68c17899824ffa984d83d0808a6bb1052b453ed575b|$(granted 'public.guard_entity_matter_anchor()') and $(def_has 'public.store_matter(jsonb)' 'guard_entity_matter_participant checks the entity')"
  "20261107120000_entity_identity_allocation.sql|e47ee78137f0273eaa27d3efe14cc60adc915c7738469f5a8347bfba44ca84aa|$(def_has 'public.validate_person_evidence_connection(jsonb)' 'person_mention_attachment(o->>')"
  "20261107130000_entity_readiness_diagnostics.sql|c9291df4d054a4f4182ccf93d9c04e9d11d10783b1a1d93a4638baece7159e87|$(def_has 'public.load_entity_query_context_v2(text[],text[],text[],text[])' 'person_read_failure_code(failure_message)') and $(def_has 'public.person_read_failure_code(text)' 'REGISTER_VERSION_MISMATCH')"
  "20261107140000_entity_held_source_lookup.sql|ccb83119032cb62f2249d7fec8b21e061d006dd8f7910e38039645025330e155|$(granted 'public.entity_held_source_text(text,text)') and $(def_has 'public.entity_held_source_text(text,text)' 'v_id := p_record::uuid')"
  "20261107150000_entity_identity_cue_scope.sql|9eb7dbfde782bdbca5a478f26232c7cb53a11970455ad0eec531e5b752f5b305|$(def_has 'public.person_mention_attachment_lexicon()' 'person-attachment-grammar-v') and to_regprocedure('public.person_mention_grammar_attachment(text,text,text[])') is not null"
  "20261107170000_entity_question_reference.sql|4128d3e13615bc4fb994510c9bacb70053c9ed6451133a01412ed1cd943646a4|$(granted 'public.matter_question_anchor_problem(text,text)') and $(def_has 'public.normalize_matter_reference(text)' 'QUESTION-')"
  "20261119090000_scheduler_source_health.sql|73b461dfe06e83c263a18d2c643b5d389a8b42990b5855555c41382c846084cf|to_regclass('public.scheduler_source_health') is not null and $(granted 'public.record_scheduler_source_health(text,boolean)') and $(def_has 'public.observe_official_documents(jsonb)' 'consecutive_failures < 3')"
  "20261120090000_entity_identity_predicate_scope.sql|483466862fb2935aaf77390a21f64a16292ae29d5c21ffd36f69a9cc708e9a11|$(def_has 'public.person_mention_attachment_lexicon()' 'person-attachment-grammar-v2') and $(def_has 'public.person_mention_grammar_attachment(text,text,text[])' 'predicates')"
  "20261209150000_tabular_chunk_provenance.sql|c04734a3cc887557448f66993057939c4c9aee17bd7b9e6d96be3443a9734fc4|$(def_has 'public.valid_chunk_provenance(jsonb,integer,integer)' 'source_table_row_1_based') and $(granted 'public.valid_chunk_provenance(jsonb,integer,integer)')"
  "20261210110000_m2_entity_publication.sql|68653f21a44baac4cc5ff873ee588a8cc4e8e9a52e72fc5b2512fb929152278a|to_regclass('public.entity_m2_fact_heads') is not null and $(granted 'public.publish_entity_publication(jsonb)')"
  "20261209100000_m3_discovery_worker.sql|594cf5e2caa48a28dfdd1db7c69be1065891072e9bf7277500d27c7e23916e92|to_regclass('public.entity_discovery_v2_registry') is not null and to_regprocedure('entity_publication_internal.m3_projection_source(text)') is not null and to_regprocedure('public.m3_discovery_finish(uuid,text,jsonb)') is not null"
)
# shellcheck source=scripts/entities/install-probes.sh
source "$REPO/scripts/entities/install-probes.sh"
if [[ $mode == probes ]]; then print_install_probes; exit 0; fi
MIGRATIONS+=("${INSTALL_MIGRATIONS[@]}")
m_file() { printf '%s' "${1%%|*}"; }
m_sha() { local rest=${1#*|}; printf '%s' "${rest%%|*}"; }
m_probe() { local rest=${1#*|}; printf '%s' "${rest#*|}"; }

say() { printf '\n== %s\n' "$*" | tee -a "$OUT/run.log"; }
fail() { echo "STOP: $*" | tee -a "$OUT/run.log"; seal; exit 1; }
seal() { (cd "$OUT" && sha256sum ./*.txt ./*.log ./*.json ./SHA256SUMS.backup 2>/dev/null | grep -v ' ./SHA256SUMS$' > SHA256SUMS) || true; }
token() { # retries short network blips; never prints the token
  local t i
  for i in 1 2 3 4 5; do
    t=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv 2>/dev/null) && [ -n "$t" ] && break
    echo "token attempt $i failed; retrying in 15 s"; t=; sleep 15
  done
  [ -n "$t" ] || { echo "could not get a database token; stopping"; exit 1; }
  export PGPASSWORD=$t; }
trap 'unset PGPASSWORD' EXIT
# psql against one database; PGOPTIONS carries the timeouts. Never pass the token on argv.
pg() { local db=$1; shift; docker run --rm -e PGPASSWORD -e PGOPTIONS="-c lock_timeout=$LOCK_TIMEOUT -c statement_timeout=900000" \
  -v "$REPO":/repo:ro $IMG psql \
  "host=$HOST dbname=$db user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6" \
  -X -q -v ON_ERROR_STOP=1 "$@" < /dev/null; }
# The same, reading SQL from standard input (never used while a prompt is pending).
pgin() { local db=$1; shift; docker run --rm -i -e PGPASSWORD -e PGOPTIONS="-c lock_timeout=$LOCK_TIMEOUT -c statement_timeout=900000" \
  $IMG psql "host=$HOST dbname=$db user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6" \
  -X -q -v ON_ERROR_STOP=1 -At "$@"; }
# Same transaction-shape rule as rehearsal-migrate.sh: at most one outer begin/commit, the
# commit last, and no other transaction control.
tx_shape() { awk '
  /^[[:space:]]*(--.*)?$/ { next }
  { line=tolower($0); gsub(/^[[:space:]]+|[[:space:]]+$/, "", line); last=line }
  line == "begin;" || line == "begin transaction;" || line == "begin work;" || line == "start transaction;" { b++; if (c) bad=1 }
  line == "commit;" || line == "commit transaction;" || line == "commit work;" || line == "end transaction;" { c++ }
  line ~ /^(rollback|abort|savepoint|release|prepare transaction|commit prepared)([[:space:];]|$)/ { bad=1 }
  END { if (bad || b > 1 || c > 1 || (c == 1 && last !~ /^commit/) || (c == 1 && b == 0)) exit 1 }' "$1"
}
counts_sql() { cat <<'SQL'
begin read only;
select t || '=' || case when to_regclass('public.' || t) is null then 'absent'
  else (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', t), false, true, '')))[1]::text end
from unnest(array['entities','entity_authority_bindings','entity_evidence_connections','entity_publication_receipts',
  'entity_publication_binding_versions','entity_person_name_surfaces','entity_matters','entity_matter_anchors',
  'entity_matter_participants','entity_dependencies','entity_evidence_retractions','entity_reevaluation_queue']) t
union all select 'public_functions=' || count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
union all select 'public_tables=' || count(*) from pg_tables where schemaname = 'public';
commit;
SQL
}
locks_sql() { cat <<'SQL'
begin read only;
select coalesce(string_agg(format('pid=%s %s %s granted=%s app=%s', l.pid, coalesce(c.relname, 'advisory'), l.mode, l.granted,
  coalesce(a.application_name, '')), E'\n'), 'none')
from pg_locks l
left join pg_class c on c.oid = l.relation
left join pg_namespace n on n.oid = c.relnamespace
left join pg_stat_activity a on a.pid = l.pid
where l.pid <> pg_backend_pid()
  and ((l.locktype = 'relation' and n.nspname = 'public' and (c.relname = 'entities' or c.relname like 'entity\_%'))
    or (l.locktype = 'advisory' and l.classid = 3707 and l.objid = 4));
commit;
SQL
}

mkdir -p "$OUT"
echo "mode=$mode db=$DB host=$HOST started=$STAMP" > "$OUT/run.log"
for tool in jq aws az; do
  command -v "$tool" >/dev/null || fail "jq, aws and az are required"
done
docker image inspect $IMG >/dev/null || fail "docker image $IMG is not present"
ME=$(az account show --query user.name -o tsv)

say "3. Migration files: transaction shape and pinned sha256"
for m in "${MIGRATIONS[@]}"; do
  f=$(m_file "$m"); path=$REPO/supabase/migrations/$f
  [ -f "$path" ] || fail "missing $f"
  tx_shape "$path" || fail "$f has transaction control other than one outer begin/commit"
  actual=$(sha256sum "$path" | cut -d' ' -f1)
  echo "$f expected=$(m_sha "$m") actual=$actual" | tee -a "$OUT/file-hashes.txt"
  [ "$actual" = "$(m_sha "$m")" ] || fail "$f differs from the pinned sha256 (it changed after it was rehearsed)"
done

say "1. Today's nightly backup ($TODAY UTC) and the backup job"
sums=$(aws s3 ls --recursive "s3://$BUCKET/$PREFIX/$TODAY/" | awk '{print $4}' | grep '/SHA256SUMS$' | sort | tail -1 || true)
[ -n "$sums" ] || fail "no backup under s3://$BUCKET/$PREFIX/$TODAY/ (the nightly runs 01:00 UTC)"
src=${sums%/SHA256SUMS}; echo "backup: s3://$BUCKET/$src" | tee "$OUT/backup.txt"
aws s3 cp --only-show-errors "s3://$BUCKET/$src/SHA256SUMS" "$OUT/SHA256SUMS.backup"
aws s3 cp --only-show-errors "s3://$BUCKET/$src/manifest.json" "$OUT/manifest.json"
grep -q ' \*\?openpulse\.dump$' "$OUT/SHA256SUMS.backup" || fail "backup SHA256SUMS does not list openpulse.dump"
grep -E ' \*?manifest\.json$' "$OUT/SHA256SUMS.backup" | (cd "$OUT" && sha256sum -c -) | tee -a "$OUT/backup.txt" \
  || fail "manifest.json does not match the backup SHA256SUMS"
jq -e '.schema == "openpulse_backup_manifest_v2" and (.counts | length > 0)' "$OUT/manifest.json" >/dev/null \
  || fail "manifest is not an openpulse_backup_manifest_v2 with counts"
dump_size=$(aws s3api head-object --bucket "$BUCKET" --key "$src/openpulse.dump" --query ContentLength --output text) \
  || fail "could not read openpulse.dump metadata"
[ "${dump_size:-0}" -gt 0 ] 2>/dev/null || fail "openpulse.dump is missing or empty"
echo "dump bytes: $dump_size; manifest tables: $(jq '.counts | length' "$OUT/manifest.json")" | tee -a "$OUT/backup.txt"
job=$(az containerapp job execution list -g $RG -n $BACKUP_JOB \
  --query "sort_by([], &properties.startTime)[-1].[name, properties.status, properties.startTime]" -o tsv | tr '\t\n' '  ') \
  || fail "could not list $BACKUP_JOB executions"
echo "newest backup job execution: $job" | tee -a "$OUT/backup.txt"
read -r job_name job_status job_start <<< "$job"
[ "$job_status" = Succeeded ] || fail "newest $BACKUP_JOB execution $job_name is '$job_status', not Succeeded"
[ "${job_start:0:10}" = "$(date -u +%F)" ] || fail "newest $BACKUP_JOB execution started $job_start, not today (UTC)"

token
say "Target"
target=$(pg "$DB" -At -c "select current_database() || ' ' || inet_server_addr()::text || ' ' || pg_size_pretty(pg_database_size(current_database()))")
echo "$target" | tee -a "$OUT/run.log"
[ "${target%% *}" = "$DB" ] || fail "connected to '${target%% *}', not $DB"

say "2. Every listed migration is complete on $REHEARSAL_DB"
[ "$(pg "$REHEARSAL_DB" -At -c 'select current_database()')" = "$REHEARSAL_DB" ] || fail "could not reach $REHEARSAL_DB"
for m in "${MIGRATIONS[@]}"; do
  f=$(m_file "$m"); state=$(pg "$REHEARSAL_DB" -At -c "begin read only; select ($(m_probe "$m"))::text; commit;" | head -1)
  echo "$f rehearsal=$state" | tee -a "$OUT/rehearsal-probes.txt"
  [ "$state" = true ] || fail "$f is not complete on $REHEARSAL_DB; rehearse it first"
done

say "Production migration state"
pending=()
for m in "${MIGRATIONS[@]}"; do
  f=$(m_file "$m"); state=$(pg "$DB" -At -c "begin read only; select ($(m_probe "$m"))::text; commit;" | head -1)
  echo "$f production=$state" | tee -a "$OUT/production-probes-before.txt"
  case "$state" in
    true) ;;
    false) pending+=("$f") ;;
    *) fail "$f is partial or inconclusive" ;;
  esac
done
echo "pending: ${pending[*]:-none}" | tee -a "$OUT/run.log"

say "4. Locks on the entity graph held by other sessions"
locks=$(locks_sql | pgin "$DB")
echo "$locks" | tee "$OUT/locks-before.txt"
[ "$locks" = none ] || fail "another session holds entity graph locks; wait for it to finish (lock_timeout=$LOCK_TIMEOUT)"

say "4b. Owner privileges (read-only)"
# The migrations ALTER, add triggers to and replace functions on tables owned by openpulse_owner. This
# login does not SET ROLE, so it must inherit the owner's privileges; new objects it creates are owned
# by this login (recorded in owner.txt). 19 Nov review, finding 3.
pg "$DB" -At -c "begin read only;
select 'owner_of_entities=' || pg_get_userbyid(c.relowner) from pg_class c where c.oid = 'public.entities'::regclass;
select 'login=' || current_user;
select 'inherits_owner_privileges=' || pg_has_role(current_user, c.relowner, 'USAGE') from pg_class c where c.oid = 'public.entities'::regclass;
commit;" | tee "$OUT/owner.txt"
grep -q '^inherits_owner_privileges=true$' "$OUT/owner.txt" || fail "this login does not inherit the entity tables' owner privileges; the migrations would fail"

say "5. Counts before"
counts_sql | pgin "$DB" | tee "$OUT/counts-before.txt"

if [ "$mode" = plan ]; then
  seal
  echo "plan complete; nothing changed. evidence: $OUT"; exit 0
fi

say "Apply ${#pending[@]} migration(s) to PRODUCTION $DB"
[ ${#pending[@]} -gt 0 ] || echo "nothing to apply; running the post-checks only"
read -r -p "Apply ${#pending[@]} migration(s) to PRODUCTION database $DB, backed up at $src? type yes: " ok
[ "$ok" = yes ] || fail "not confirmed; nothing changed"
# 19 Nov review, finding 2: 20261105100000 adds triggers that write tables whose service_role policies
# arrive only in 20261106090000, and the matter tables' policies arrive there too. On Azure service_role
# does not bypass RLS, so these four files are applied as ONE transaction when all four are pending:
# their own outer begin/commit lines are removed and the whole is wrapped once. A partial earlier
# run (resume) applies whatever remains of them file by file.
GROUP=(20261105090000_entity_matters.sql 20261105100000_entity_dependencies.sql
  20261105110000_entity_retraction_reads.sql 20261106090000_entity_link_fixes.sql)
group_pending=0; for g in "${GROUP[@]}"; do for f in "${pending[@]}"; do [ "$f" = "$g" ] && group_pending=$((group_pending + 1)); done; done
GROUPDIR=$(mktemp -d); trap 'unset PGPASSWORD; rm -rf "$GROUPDIR"' EXIT
build_group() { { echo 'begin;'
  for g in "${GROUP[@]}"; do
    echo "-- ===== $g"
    awk '{ l=tolower($0); gsub(/^[[:space:]]+|[[:space:]]+$/, "", l) }
      l == "begin;" || l == "begin transaction;" || l == "begin work;" || l == "start transaction;" || l == "commit;" || l == "commit transaction;" || l == "commit work;" { next }
      { print }' "$REPO/supabase/migrations/$g"
  done; echo 'commit;'; } > "$GROUPDIR/group.sql"; }
# The Data API (PostgREST) caches the function list; the new backend calls new functions through it.
# 19 Nov review, finding 1: tell it to reload after every commit.
reload_api() { pg "$DB" -At -c "notify pgrst, 'reload schema';" && echo "Data API schema reload sent" | tee -a "$OUT/journal.txt"; }
for f in "${pending[@]}"; do
  for m in "${MIGRATIONS[@]}"; do [ "$(m_file "$m")" = "$f" ] && entry=$m; done
  if [ "$group_pending" = 4 ] && [ "$f" != "${GROUP[0]}" ] && printf '%s\n' "${GROUP[@]}" | grep -qx "$f"; then continue; fi
  if [ "$group_pending" = 4 ] && [ "$f" = "${GROUP[0]}" ]; then
    for g in "${GROUP[@]}"; do for m in "${MIGRATIONS[@]}"; do [ "$(m_file "$m")" = "$g" ] || continue
      [ "$(sha256sum "$REPO/supabase/migrations/$g" | cut -d' ' -f1)" = "$(m_sha "$m")" ] || fail "$g changed during the run"; done; done
    build_group; sha256sum "$GROUPDIR/group.sql" | tee -a "$OUT/journal.txt"; cp "$GROUPDIR/group.sql" "$OUT/group-applied.sql.txt"
    say "Apply ${GROUP[*]} as one transaction"; token
    set +e; docker run --rm -e PGPASSWORD -e PGOPTIONS="-c lock_timeout=$LOCK_TIMEOUT -c statement_timeout=900000" -v "$GROUPDIR":/g:ro $IMG psql \
      "host=$HOST dbname=$DB user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6" \
      -X -q -v ON_ERROR_STOP=1 -f /g/group.sql < /dev/null > "$OUT/apply-group.log" 2>&1; status=$?; set -e
    tail -3 "$OUT/apply-group.log"
    [ "$status" = 0 ] || fail "the four-file group FAILED (psql exit $status) and was rolled back; earlier files remain applied"
    for g in "${GROUP[@]}"; do for m in "${MIGRATIONS[@]}"; do [ "$(m_file "$m")" = "$g" ] || continue
      state=$(pg "$DB" -At -c "begin read only; select ($(m_probe "$m"))::text; commit;" | head -1)
      [ "$state" = true ] || fail "$g ran in the group but its completion probe is '$state'"
      echo "$g applied (group) and probed $(date -u +%FT%TZ)" | tee -a "$OUT/journal.txt"; done; done
    reload_api; continue
  fi
  # Re-verify the file just before it runs: plan-time hashes are not trusted at apply time.
  [ "$(sha256sum "$REPO/supabase/migrations/$f" | cut -d' ' -f1)" = "$(m_sha "$entry")" ] || fail "$f changed during the run"
  if [ "$f" = "$BACKEND_FIRST" ]; then
    # 20 Nov 2026: a typed "released" once arrived 13 minutes before the backend was live. The gate now
    # also requires the newest backend release record to show a completed deploy (status 200) of a
    # commit that contains the readiness-diagnostics consumers. Wait here until that is true.
    while :; do
      rel_dir=
      for d in "$HOME"/openpulse-evidence/backend-release-apply-*/; do
        [[ -d $d && ( -z $rel_dir || $d -nt $rel_dir ) ]] || continue
        if grep -q '^status endpoint: 200$' "$d/verify.txt" 2>/dev/null; then rel_dir=$d; fi
      done
      rel_commit=
      if [[ -n $rel_dir ]]; then
        rel_commit=$(sed -n 's/^source: \([0-9a-f]\{40\}\)$/\1/p' "$rel_dir/source.txt" | head -1)
      fi
      git -C "$REPO" fetch -q origin 2>/dev/null || true
      if [ -n "$rel_commit" ] && git -C "$REPO" merge-base --is-ancestor "$BACKEND_REQUIRED_COMMIT" "$rel_commit" 2>/dev/null; then
        echo "live backend release: $rel_commit (${rel_dir%/}) contains $BACKEND_REQUIRED_COMMIT" | tee -a "$OUT/journal.txt"; break
      fi
      echo "no completed backend release containing ${BACKEND_REQUIRED_COMMIT:0:7} yet (newest deployed: ${rel_commit:-none})."
      read -r -p "Release the backend first (backend-release.sh apply), then press Enter to check again, or type stop: " rel
      [ "$rel" = stop ] && fail "stopped before $f to wait for the backend release (earlier files are applied)"
    done
    read -r -p "$f: the backend release is confirmed. Apply it now? type released: " rel
    [ "$rel" = released ] || fail "backend not confirmed released; stopped before $f (earlier files are applied)"
  fi
  say "Apply $f"; token
  state=$(pg "$DB" -At -c "begin read only; select ($(m_probe "$entry"))::text; commit;")
  [[ $state == true ]] && continue
  [[ $state == false ]] || fail "$f changed during the run. Stop for review."
  set +e; pg "$DB" --single-transaction -f "/repo/supabase/migrations/$f" > "$OUT/apply-$f.log" 2>&1; status=$?; set -e
  tail -3 "$OUT/apply-$f.log"
  [ "$status" = 0 ] || fail "$f FAILED (psql exit $status) and was rolled back; earlier files remain applied"
  state=$(pg "$DB" -At -c "begin read only; select ($(m_probe "$entry"))::text; commit;" | head -1)
  [ "$state" = true ] || fail "$f ran but its completion probe is '$state'"
  echo "$f applied and probed $(date -u +%FT%TZ)" | tee -a "$OUT/journal.txt"
  reload_api
done

say "Counts after"; token
counts_sql | pgin "$DB" | tee "$OUT/counts-after.txt"

say "Readiness state (read-only)"
pg "$DB" -At -c "begin read only; select public.person_publication_readiness(null, 5)::text; commit;" | tee "$OUT/readiness.json"

say "RLS policies and grants (read-only)"
pg "$DB" -At -c "begin read only;
select 'service_role_rls_tables_without_policy=' || count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and has_table_privilege('service_role', c.oid, 'select')
    and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
      and ('service_role' = any(p.roles) or 'public' = any(p.roles)));
select 'anon_or_authenticated_execute_on_new_functions=' || count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and (p.proname like 'person\_mention\_%' or p.proname in ('store_matter','retract_evidence_connection',
    'entity_graph_lock','entity_held_source_text','validate_person_evidence_connection','publish_person_identities'))
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'));
commit;" | tee "$OUT/grants.txt"
grep -q '^service_role_rls_tables_without_policy=0$' "$OUT/grants.txt" || fail "a service_role RLS table has no policy"
grep -q '^anon_or_authenticated_execute_on_new_functions=0$' "$OUT/grants.txt" || fail "anon or authenticated can execute a milestone function"

say "rehearsal-checks.sql on production (one transaction, rolled back)"; token
set +e; pg "$DB" -c "set openpulse.check_m45 = 'on'" -f /repo/scripts/entities/rehearsal-checks.sql > "$OUT/checks.log" 2>&1; checks_status=$?; set -e
grep -E "NOTICE|ERROR|CHECK_FAIL" "$OUT/checks.log" || true
[ "$checks_status" = 0 ] || fail "post-checks FAILED (psql exit $checks_status); nothing they wrote was kept"
grep -q "M45 rehearsal checks passed" "$OUT/checks.log" || fail "M45 checks did not report success"
grep -q "all rehearsal checks passed" "$OUT/checks.log" || fail "post-checks did not report success"
seal
echo "production migrations ok; evidence (with SHA256SUMS): $OUT"
