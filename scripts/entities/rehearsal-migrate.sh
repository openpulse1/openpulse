#!/usr/bin/env bash
# Applies the milestone 1 migrations to openpulse_rehearsal ONLY, in order, skipping any
# already present, then runs scripts/entities/rehearsal-checks.sql (rolled back).
# Production (database openpulse) is never connected to. Runnable by any authorised operator.
#   bash scripts/entities/rehearsal-migrate.sh plan    read-only: what is applied, row counts
#   bash scripts/entities/rehearsal-migrate.sh apply   apply the missing ones (asks for "yes")
set -euo pipefail; set +x; umask 077
mode=${1:?plan or apply}
DB=openpulse_rehearsal
HOST=pg-openpulse-primary-prod.postgres.database.azure.com
ME=$(az account show --query user.name -o tsv)
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$HOME/openpulse-evidence/entity-m1-rehearsal-migrate-$(date -u +%Y%m%dT%H%M%SZ)
IMG=postgres:17-alpine
# file|probe that is true once the migration is present
MIGRATIONS=(
  "20261017010000_general_person_identity_evidence.sql|to_regprocedure('public.publish_person_identities(jsonb)') is not null"
  "20261105090000_entity_matters.sql|to_regclass('public.entity_matter_anchors') is not null"
  "20261105100000_entity_dependencies.sql|to_regclass('public.entity_dependencies') is not null"
  "20261105110000_entity_retraction_reads.sql|coalesce(position('entity_evidence_retractions' in pg_get_functiondef(to_regprocedure('public.lookup_person_entity_evidence(text[],integer,text)'))),0)>0"
  "20261106090000_entity_link_fixes.sql|to_regprocedure('public.entity_held_source_text(text,text)') is not null"
  "20261107100000_entity_retraction_guards.sql|to_regprocedure('public.entity_dependents_complete(text,text)') is not null"
  "20261107110000_entity_matter_guards.sql|to_regprocedure('public.guard_entity_matter_anchor()') is not null"
  "20261107120000_entity_identity_allocation.sql|to_regprocedure('public.person_mention_attachment_lexicon()') is not null"
  "20261107130000_entity_readiness_diagnostics.sql|to_regprocedure('public.person_read_failure_code(text)') is not null"
  "20261107140000_entity_held_source_lookup.sql|coalesce(position('::uuid' in pg_get_functiondef(to_regprocedure('public.entity_held_source_text(text,text)'))),0)>0"
  "20261107150000_entity_identity_cue_scope.sql|to_regprocedure('public.person_mention_tokens_at(text[],integer,text[])') is not null"
)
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
for m in "${MIGRATIONS[@]}"; do f=${m%%|*}; [ -f "$REPO/supabase/migrations/$f" ] || { echo "missing $f"; exit 1; }; done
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
  [ "$state" = true ] || pending+=("$f")
done
say "Counts before"; counts | tee "$OUT/counts-before.txt"
[ "$mode" = plan ] && { echo "pending: ${pending[*]:-none}"; exit 0; }
[ "$mode" = apply ] || { echo "unknown mode"; exit 2; }
[ ${#pending[@]} -gt 0 ] || echo "nothing to apply; running checks only"
read -r -p "Apply ${#pending[@]} migration(s) to $DB (not production) and run the checks? type yes: " ok
[ "$ok" = yes ] || { echo "nothing changed"; exit 1; }
for f in "${pending[@]}"; do
  say "Apply $f"; token
  pg -f "/repo/supabase/migrations/$f" 2>&1 | tee "$OUT/apply-$f.log" | tail -3
  echo "$f applied $(date -u +%FT%TZ)" >> "$OUT/journal.txt"
done
say "Counts after"; token; counts | tee "$OUT/counts-after.txt"
say "Checks (rolled back)"; token
# psql's own status counts: a connection drop after the success notice must still fail the run.
set +e; pg -f /repo/scripts/entities/rehearsal-checks.sql > "$OUT/checks.log" 2>&1; checks_status=$?; set -e
grep -E "NOTICE|ERROR|CHECK_FAIL" "$OUT/checks.log" || true
[ "$checks_status" = 0 ] || { echo "rehearsal checks FAILED (psql exit $checks_status); evidence in $OUT"; (cd "$OUT" && sha256sum ./* > SHA256SUMS); exit 1; }
(cd "$OUT" && sha256sum ./* > SHA256SUMS)
grep -q "all rehearsal checks passed" "$OUT/checks.log" && echo "rehearsal migrations ok: evidence in $OUT" \
  || { echo "checks did not pass: see $OUT/checks.log"; exit 1; }
