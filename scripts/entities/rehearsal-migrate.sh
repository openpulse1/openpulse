#!/usr/bin/env bash
# Applies the entity migrations to openpulse_rehearsal ONLY, in order, skipping any
# already present, then runs scripts/entities/rehearsal-checks.sql (rolled back).
# Production (database openpulse) is never connected to. Runnable by any authorised operator.
#   bash scripts/entities/rehearsal-migrate.sh plan    read-only: what is applied, row counts
#   bash scripts/entities/rehearsal-migrate.sh apply   apply the missing ones (asks for "yes")
set -euo pipefail; set +x; umask 077
mode=${1:?plan or apply}
DB=openpulse_rehearsal
HOST=pg-openpulse-primary-prod.postgres.database.azure.com

REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$HOME/openpulse-evidence/entity-m45-rehearsal-migrate-$(date -u +%Y%m%dT%H%M%SZ)
IMG=postgres:17-alpine
# Probe helpers. Each returns SQL that is true only when the named object is in its final
# form, so a probe can prove a migration COMPLETED, not merely started.
#   def_has SIGNATURE TEXT  the function exists and its body contains TEXT (no single quotes)
#   granted SIGNATURE       service_role holds EXECUTE on the function
def_has() { printf "coalesce(position('%s' in pg_get_functiondef(to_regprocedure('%s'))),0)>0" "$2" "$1"; }
granted() { printf "coalesce(has_function_privilege('service_role',to_regprocedure('%s'),'execute'),false)" "$1"; }
# file|probe: any SQL boolean that is true once the migration is present. From 20261107100000 on,
# each probe checks the last definition or grant its file makes.
MIGRATIONS=(
  "20261017010000_general_person_identity_evidence.sql|to_regprocedure('public.publish_person_identities(jsonb)') is not null"
  "20261105090000_entity_matters.sql|to_regclass('public.entity_matter_anchors') is not null"
  "20261105100000_entity_dependencies.sql|to_regclass('public.entity_dependencies') is not null"
  "20261105110000_entity_retraction_reads.sql|coalesce(position('entity_evidence_retractions' in pg_get_functiondef(to_regprocedure('public.lookup_person_entity_evidence(text[],integer,text)'))),0)>0"
  "20261106090000_entity_link_fixes.sql|to_regprocedure('public.entity_held_source_text(text,text)') is not null"
  "20261107100000_entity_retraction_guards.sql|$(granted 'public.entity_graph_lock()') and $(def_has 'public.queue_dependency_on_retracted()' 'perform public.entity_graph_lock()')"
  "20261107110000_entity_matter_guards.sql|$(granted 'public.guard_entity_matter_anchor()') and $(def_has 'public.store_matter(jsonb)' 'guard_entity_matter_participant checks the entity')"
  "20261107120000_entity_identity_allocation.sql|$(def_has 'public.validate_person_evidence_connection(jsonb)' 'person_mention_attachment(o->>')"
  "20261107130000_entity_readiness_diagnostics.sql|$(def_has 'public.load_entity_query_context_v2(text[],text[],text[],text[])' 'person_read_failure_code(failure_message)') and $(def_has 'public.person_read_failure_code(text)' 'REGISTER_VERSION_MISMATCH')"
  "20261107140000_entity_held_source_lookup.sql|$(granted 'public.entity_held_source_text(text,text)') and $(def_has 'public.entity_held_source_text(text,text)' 'v_id := p_record::uuid')"
  "20261107150000_entity_identity_cue_scope.sql|$(def_has 'public.person_mention_attachment_lexicon()' 'person-attachment-grammar-v') and to_regprocedure('public.person_mention_grammar_attachment(text,text,text[])') is not null"
  "20261107170000_entity_question_reference.sql|$(granted 'public.matter_question_anchor_problem(text,text)') and $(def_has 'public.normalize_matter_reference(text)' 'QUESTION-')"
  "20261119090000_scheduler_source_health.sql|to_regclass('public.scheduler_source_health') is not null and $(granted 'public.record_scheduler_source_health(text,boolean)') and $(def_has 'public.observe_official_documents(jsonb)' 'consecutive_failures < 3')"
  "20261120090000_entity_identity_predicate_scope.sql|$(def_has 'public.person_mention_attachment_lexicon()' 'person-attachment-grammar-v2') and $(def_has 'public.person_mention_grammar_attachment(text,text,text[])' 'predicates')"
  "20261209150000_tabular_chunk_provenance.sql|$(def_has 'public.valid_chunk_provenance(jsonb,integer,integer)' 'source_table_row_1_based') and $(granted 'public.valid_chunk_provenance(jsonb,integer,integer)')"
  "20261210110000_m2_entity_publication.sql|to_regclass('public.entity_m2_fact_heads') is not null and $(granted 'public.publish_entity_publication(jsonb)')"
  "20261209100000_m3_discovery_worker.sql|to_regclass('public.entity_discovery_v2_registry') is not null and to_regprocedure('entity_publication_internal.m3_projection_source(text)') is not null and to_regprocedure('public.m3_discovery_finish(uuid,text,jsonb)') is not null"
)
# shellcheck source=scripts/entities/install-probes.sh
source "$REPO/scripts/entities/install-probes.sh"
if [[ $mode == probes ]]; then print_install_probes; exit 0; fi
for entry in "${INSTALL_MIGRATIONS[@]}"; do
  rest=${entry#*|}
  MIGRATIONS+=("${entry%%|*}|${rest#*|}")
done
[[ $mode == plan || $mode == apply ]] || exit 2
ME=$(az account show --query user.name -o tsv 2>/dev/null)
say() { printf '\n== %s\n' "$*"; }
token() {
  local t i
  for i in 1 2 3 4 5; do
    t=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv 2>/dev/null) && [ -n "$t" ] && break
    echo "token attempt $i failed; retrying in 15 s"; t=; sleep 15
  done
  [ -n "$t" ] || { echo "could not get a database token; stopping"; exit 1; }
  export PGPASSWORD=$t; }
trap 'unset PGPASSWORD' EXIT
docker image inspect $IMG >/dev/null
pg() { docker run --rm -e PGPASSWORD -v "$REPO":/repo:ro $IMG psql \
  "host=$HOST dbname=$DB user=$ME sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=6 options='-c statement_timeout=900000'" \
  -X -v ON_ERROR_STOP=1 "$@"; }
counts() { pg -At -c "begin read only; select 'entities=' || (select count(*) from public.entities)
  || ' bindings=' || (select count(*) from public.entity_authority_bindings)
  || ' connections=' || (select count(*) from public.entity_evidence_connections)
  || ' receipts=' || (select count(*) from public.entity_publication_receipts)
  || ' knowledge_chunks=' || (select count(*) from public.knowledge_chunks)
  || ' functions=' || (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public')
  || ' tables=' || (select count(*) from pg_tables where schemaname = 'public'); commit;"; }

mkdir -p "$OUT"
# Each file is applied with --single-transaction, so psql's own BEGIN covers the whole file.
# A file may add at most one begin; and one commit; of its own (psql warns and continues),
# but the commit must be its last statement: a COMMIT part-way through would end the single
# transaction early and leave the rest running outside it. ROLLBACK and the like are refused.
tx_shape() { awk '
  /^[[:space:]]*(--.*)?$/ { next }
  { line=tolower($0); gsub(/^[[:space:]]+|[[:space:]]+$/, "", line); last=line }
  line == "begin;" || line == "begin transaction;" || line == "begin work;" || line == "start transaction;" { b++; if (c) bad=1 }
  line == "commit;" || line == "commit transaction;" || line == "commit work;" || line == "end transaction;" { c++ }
  line ~ /^(rollback|abort|savepoint|release|prepare transaction|commit prepared)([[:space:];]|$)/ { bad=1 }
  END { if (bad || b > 1 || c > 1 || (c == 1 && last !~ /^commit/) || (c == 1 && b == 0)) exit 1 }' "$1"
}
for m in "${MIGRATIONS[@]}"; do
  f=${m%%|*}; [ -f "$REPO/supabase/migrations/$f" ] || { echo "missing $f"; exit 1; }
  verify_install_pin "$f"
  tx_shape "$REPO/supabase/migrations/$f" || { echo "$f has transaction control other than one outer begin/commit; stopping"; exit 1; }
done
token
say "Target"
pg -At -c "select current_database() || ' on ' || inet_server_addr()::text || ', ' || pg_size_pretty(pg_database_size(current_database()))"
[ "$(pg -At -c 'select current_database()')" = "$DB" ] || { echo "not $DB; stopping"; exit 1; }
say "Roles the migrations grant to"
pg -At -c "select string_agg(rolname, ' ' order by rolname) from pg_roles where rolname in ('anon','authenticated','service_role')"
say "Migration state"
pending=()
for m in "${MIGRATIONS[@]}"; do
  f=${m%%|*}; probe=${m#*|}
  state=$(pg -At -c "select ($probe)::text")
  echo "$f applied=$state sha256=$(sha256sum "$REPO/supabase/migrations/$f" | cut -c1-16)"
  case $state in
    true) ;;
    false) pending+=("$f") ;;
    *) echo "$f incomplete or inconclusive probe. Stop for review."; exit 1 ;;
  esac
done
say "Counts before"; counts | tee "$OUT/counts-before.txt"
[ "$mode" = plan ] && { echo "pending: ${pending[*]:-none}"; exit 0; }
[ "$mode" = apply ] || { echo "unknown mode"; exit 2; }
[ ${#pending[@]} -gt 0 ] || echo "nothing to apply; running checks only"
read -r -p "Apply ${#pending[@]} migration(s) to $DB (not production) and run the checks? type yes: " ok
[ "$ok" = yes ] || { echo "nothing changed"; exit 1; }
probe_for() { local m; for m in "${MIGRATIONS[@]}"; do [ "${m%%|*}" = "$1" ] && { printf '%s' "${m#*|}"; return; }; done; return 1; }
for f in "${pending[@]}"; do
  verify_install_pin "$f"
  say "Apply $f"; token
  state=$(pg -At -c "select ($(probe_for "$f"))::text")
  [[ $state == true ]] && continue
  [[ $state == false ]] || { echo "$f has changed. Stop for review."; exit 1; }
  # One transaction per file, stopping at the first error: a failed file leaves nothing behind.
  set +e; pg --single-transaction -f "/repo/supabase/migrations/$f" > "$OUT/apply-$f.log" 2>&1; status=$?; set -e

  [ "$status" = 0 ] || { echo "$f FAILED (psql exit $status); it was rolled back; evidence in $OUT"; exit 1; }
  state=$(pg -At -c "select ($(probe_for "$f"))::text")
  [ "$state" = true ] || { echo "$f ran but its completion probe is $state; stopping"; exit 1; }
  echo "$f applied and probed $(date -u +%FT%TZ)" >> "$OUT/journal.txt"
done
say "Counts after"; token; counts | tee "$OUT/counts-after.txt"
say "Checks (rolled back)"; token
# psql's own status counts: a connection drop after the success notice must still fail the run.
# check_target=rehearsal lets the checks tolerate identity proofs that aged past 7 days on this
# unrefreshed snapshot, and nothing else. production-migrate.sh never sets it.
set +e; pg -c "set openpulse.check_target = 'rehearsal'; set openpulse.check_m45 = 'on'" -f /repo/scripts/entities/rehearsal-checks.sql > "$OUT/checks.log" 2>&1; checks_status=$?; set -e

[ "$checks_status" = 0 ] || { echo "rehearsal checks FAILED (psql exit $checks_status); evidence in $OUT"; (cd "$OUT" && sha256sum ./* > SHA256SUMS); exit 1; }
(cd "$OUT" && sha256sum ./* > SHA256SUMS)
if grep -q 'M45 rehearsal checks passed' "$OUT/checks.log" && grep -q 'all rehearsal checks passed' "$OUT/checks.log"; then
  echo "rehearsal migrations ok: evidence in $OUT"
else
  echo "checks did not pass: see $OUT/checks.log"
  exit 1
fi
