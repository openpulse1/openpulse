#!/usr/bin/env bash
# Assertion-based validation for the 2026-09-07 alias correction.
# Exits NONZERO on any failed assertion. Unique disposable container; the trap
# removes only that container and this run's temp directory.
#
# Run:      bash scripts/alias-correction-20260907/run_tests.sh
# Controls: SELFTEST_BREAK=1            deliberately wrong assertion
#           BREAK_MIGRATION=<name>      corrupt one replayed repo migration
#           BREAK_REPO_MISSING=1        point section D at a missing directory
#           REPO=/nonexistent-repo      break every repository-sourced input
#           SEED_SRC=/dev/null          break the seed extraction validator
#           BREAK_PERTURBATION=1        make every x() perturbation fail
#           BREAK_D_SETUP=1             make the section D schema setup fail
set -uo pipefail
# NOTE: `set -e` is intentionally NOT enabled. Several cases must run a command
# that is EXPECTED to fail and then inspect its exit status via SQL_RC. Under
# `set -e`, `SQL_OUT="$(cmd)"` aborts the script the moment cmd fails, which
# would destroy exactly those cases. Required setup is guarded explicitly by
# must()/must_sql() below, which exit nonzero and name what failed. Every
# database mutation in this file goes through one of those two guards or x(),
# which is itself defined in terms of must_sql.

PKG="$(cd "$(dirname "$0")" && pwd)"
REPO="${REPO:-$(cd "$PKG/../.." && pwd)}"
MIG_NAME="20260907030000_correct_ambiguous_entity_aliases.sql"
MIG_SRC="$REPO/supabase/migrations/$MIG_NAME"
WRAP_SRC="$PKG/apply_production.sql"
RB_SRC="$PKG/rollback_op_a0000000.sql"
SEED_SRC="${SEED_SRC:-$REPO/supabase/seed.sql}"

# The container reproduces the REPOSITORY layout, because apply_production.sql
# includes the migration with a wrapper-relative `\ir ../../supabase/...`.
# A flat staging directory would silently not exercise that path.
CMIG_DIR="/pkg/supabase/migrations"
CPKG_DIR="/pkg/scripts/alias-correction-20260907"
MIG_C="$CMIG_DIR/$MIG_NAME"
WRAP_C="$CPKG_DIR/apply_production.sql"
RB_C="$CPKG_DIR/rollback_op_a0000000.sql"

BREAK="${SELFTEST_BREAK:-0}"
C="opx-alias-$$-$(date +%s)-$RANDOM"
WORK="$(mktemp -d)"
cleanup() { docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

FAILS=0; CHECKS=0
ok()  { CHECKS=$((CHECKS+1)); printf '      ok   %s\n' "$1"; }
bad() { CHECKS=$((CHECKS+1)); FAILS=$((FAILS+1)); printf '      FAIL %s\n         expected: %s\n         actual:   %s\n' "$1" "$2" "$3"; }
aeq() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "$2" "$3"; }
ahas(){ case "$3" in *"$2"*) ok "$1";; *) bad "$1" "contains: $2" "$3";; esac; }
nz()  { [ "$1" -ne 0 ] && echo 1 || echo 0; }
note(){ printf '      NOTE %s\n' "$1"; }

# Required setup: fail immediately and visibly, naming the operation.
must() {
  local desc="$1"; shift
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  if [ $rc -ne 0 ]; then
    printf '\n  SETUP FAILED (%s) rc=%s\n%s\n' "$desc" "$rc" "$(printf '%s' "$out" | tail -5)"
    exit 1
  fi
}
# Required SQL setup, applied inside the container from stdin.
must_sql() {
  local desc="$1" sql="$2" out rc
  out="$(printf '%s' "$sql" | docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 2>&1)"; rc=$?
  if [ $rc -ne 0 ]; then
    printf '\n  SETUP FAILED (%s) rc=%s\n%s\n' "$desc" "$rc" "$(printf '%s' "$out" | tail -5)"
    exit 1
  fi
}

# --- seed extraction: bounded and validated, never line-number based ---------
# The previous version sliced seed.sql with `awk NR>=7 && NR<106`. That is
# silently wrong the moment the file shifts by a line. This locates the
# statement by its own boundaries and then proves what it extracted.
extract_seed_entities() {
  local src="$1" out="$2" n first last stmts
  if [ ! -r "$src" ]; then
    printf '\n  SETUP FAILED: seed file not readable: %s\n' "$src"; exit 1
  fi
  awk '
    /^INSERT INTO entities \(/   { inblk = 1 }
    inblk                        { print }
    inblk && /^\);[[:space:]]*$/ { closed = 1; exit }
    END                          { if (!closed) exit 3 }
  ' "$src" > "$out"
  if [ $? -ne 0 ]; then
    printf '\n  SETUP FAILED: no terminated `INSERT INTO entities (...)` statement in %s\n' "$src"; exit 1
  fi
  n=$(wc -l < "$out"); first=$(head -1 "$out"); last=$(tail -1 "$out")
  stmts=$(grep -c '^INSERT INTO' "$out")
  if [ "$n" -lt 10 ] || [ "$n" -gt 400 ] || [ "$stmts" -ne 1 ] \
     || ! printf '%s' "$first" | grep -q '^INSERT INTO entities (' \
     || ! printf '%s' "$last"  | grep -q '^);[[:space:]]*$' \
     || ! grep -q "'GOOD Party'" "$out"; then
    printf '\n  SETUP FAILED: seed entity extraction failed validation\n'
    printf '    lines=%s statements=%s first=[%s] last=[%s]\n' "$n" "$stmts" "$first" "$last"
    exit 1
  fi
  note "seed entities extracted from $(basename "$src"): $n lines, 1 terminated statement"
}

must "docker run" docker run -d --name "$C" -e POSTGRES_PASSWORD=disposable postgres:17-alpine
ready=0
for i in $(seq 1 90); do
  if docker exec "$C" psql -U postgres -tAqc 'select 1' >/dev/null 2>&1; then
    ready=$((ready+1)); [ "$ready" -ge 2 ] && break; else ready=0; fi
  sleep 1
done
[ "$ready" -ge 2 ] || { echo "      FAIL: database never became ready"; exit 1; }

must "create container package layout" docker exec "$C" mkdir -p "$CMIG_DIR" "$CPKG_DIR"
must "copy migration from repository" docker cp "$MIG_SRC" "$C":"$MIG_C"
must "copy wrapper"  docker cp "$WRAP_SRC" "$C":"$WRAP_C"
must "copy rollback" docker cp "$RB_SRC"   "$C":"$RB_C"

SQL_RC=0; SQL_OUT=""
# Default cwd is /tmp — deliberately NOT the wrapper's directory and not the
# repository root, so every production assertion below already proves the
# wrapper-relative include resolves independently of the working directory.
run_prod()   { local cwd="${1:-/tmp}"; SQL_OUT="$(docker exec -i -w "$cwd" "$C" psql -U postgres -v ON_ERROR_STOP=1 -f "$WRAP_C" 2>&1)"; SQL_RC=$?; }
run_replay() { SQL_OUT="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 --single-transaction -f "$MIG_C" 2>&1)"; SQL_RC=$?; }
run_rb()     { SQL_OUT="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 -f "$RB_C" 2>&1)"; SQL_RC=$?; }
# apply_production used as SETUP for a later assertion: fail fast, do not let a
# broken setup masquerade as a failed assertion further down.
must_prod() {
  run_prod "$@"
  if [ "$SQL_RC" -ne 0 ]; then
    printf '\n  SETUP FAILED (apply_production as setup) rc=%s\n%s\n' "$SQL_RC" "$(printf '%s' "$SQL_OUT" | tail -5)"
    exit 1
  fi
}
q()  { docker exec -i "$C" psql -U postgres -tAqc "$1" 2>/dev/null; }
# Test perturbations are REQUIRED setup: a silently failed perturbation would
# leave the following assertion testing the wrong state. Guarded, and the
# failing statement is named.
x() {
  local sql="$1"
  # Control: prove this guard is load-bearing rather than decorative.
  [ "${BREAK_PERTURBATION:-0}" = "1" ] && sql="$sql; select deliberately_broken_perturbation();"
  must_sql "perturbation: $(printf '%s' "$1" | tr '\n' ' ' | cut -c1-70)" "$sql"
}
arr(){ q "select coalesce(array_to_string(keywords,'|'),'<null>') from entities where name='$1'"; }
logn(){ q "select count(*) from openpulse_ops.entity_alias_correction"; }
defective(){ q "select count(*) from entities where (name='GOOD Party' and 'GOOD'=any(keywords)) or (name='Rise Mzansi' and ('RISE'=any(keywords) or 'Gana'=any(keywords))) or (name='ActionSA' and 'James'=any(keywords))"; }

base_env() { must_sql "base_env" "$(cat <<'EOS'
drop schema if exists openpulse_ops cascade;
drop schema if exists unrelated_ops cascade;
drop schema if exists supabase_migrations cascade;
drop table if exists entities cascade; drop table if exists public.control_tbl cascade;
create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, name text);
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
-- Mirror production: default privileges grant ALL on new PUBLIC tables to API roles.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
-- Control object proving the default-grant mechanism is live in this test.
create table public.control_tbl (id int);
-- An unrelated pre-existing schema that must be left alone.
create schema unrelated_ops;
create table unrelated_ops.keepme (id int);
grant usage on schema unrelated_ops to service_role;
grant select on unrelated_ops.keepme to service_role;
EOS
)"; }
prod_state() { base_env; must_sql "prod_state fixtures" "$(cat <<'EOS'
create table entities (id uuid primary key default gen_random_uuid(), name text not null,
 slug text not null unique, type text not null, keywords text[] not null default '{}',
 active boolean not null default true);
insert into entities (name,slug,type,keywords) values
 ('GOOD Party','good','p',ARRAY['GOOD Party','GOOD','Patricia de Lille','De Lille']),
 ('Rise Mzansi','rise-mzansi','p',ARRAY['Rise Mzansi','RISE','Zibi','Songezo Zibi','Makashule Gana','Gana','SCOPA','Standing Committee on Public Accounts','Unite for Change','Rebecca Oppenheimer donor']),
 ('ActionSA','actionsa','p',ARRAY['ActionSA','Action SA','Mashaba','Herman Mashaba','Beaumont','Michael Beaumont','James','Dereleen James','Moya','Nasiphi Moya','Khumalo','Xolani Khumalo','Sizok''thola','Sizokthola','Ngobeni','Funzi Ngobeni','Lerato Ngobeni','Siti','Gavin Siti','Radebe','Duma Radebe','ActionSA Tshwane','ActionSA Ekurhuleni','ActionSA Joburg','ActionSA KZN','Moja Love drug bust','Windsor East shooting']),
 ('Patriotic Alliance','pa','p',ARRAY['Patriotic Alliance','PA','Gayton McKenzie']),
 ('uMkhonto weSizwe Party','mk','p',ARRAY['MK Party','MK']);
EOS
)"; }
GOOD_BEFORE="GOOD Party|GOOD|Patricia de Lille|De Lille"
GOOD_AFTER="GOOD Party|Patricia de Lille|De Lille"

echo "=== A. PRODUCTION contract — success ==="
prod_state; ASA_B="$(arr ActionSA)"; RM_B="$(arr 'Rise Mzansi')"
run_prod
aeq "A1 apply_production exits 0" "0" "$SQL_RC"
aeq "A2 GOOD Party exact" "$GOOD_AFTER" "$(arr 'GOOD Party')"
aeq "A3 Rise Mzansi exact" "Rise Mzansi|Zibi|Songezo Zibi|Makashule Gana|SCOPA|Standing Committee on Public Accounts|Unite for Change|Rebecca Oppenheimer donor" "$(arr 'Rise Mzansi')"
aeq "A4 ActionSA drops James only" "$(printf '%s' "$ASA_B" | sed 's/|James|/|/')" "$(arr ActionSA)"
aeq "A5 log 3" "3" "$(logn)"
aeq "A6 migration history recorded" "1" "$(q "select count(*) from supabase_migrations.schema_migrations where version='20260907030000'")"
aeq "A7 unrelated PA unchanged" "Patriotic Alliance|PA|Gayton McKenzie" "$(arr 'Patriotic Alliance')"
if [ "$BREAK" = "1" ]; then aeq "SELFTEST deliberately wrong" "NO-MATCH" "$(arr 'GOOD Party')"; fi

echo "=== B. PRODUCTION contract — fail closed, zero partial change ==="
prod_state; x "delete from entities where name='ActionSA'"; run_prod
aeq "B1 missing -> nonzero" "1" "$(nz $SQL_RC)"; ahas "B1 msg" "ABORT[production]: reviewed identity ActionSA is missing" "$SQL_OUT"
aeq "B1 zero change" "2" "$(defective)"
aeq "B1 no history row" "0" "$(q "select count(*) from supabase_migrations.schema_migrations")"
prod_state; x "update entities set active=false where name='Rise Mzansi'"; run_prod
aeq "B2 inactive -> nonzero" "1" "$(nz $SQL_RC)"; ahas "B2 msg" "is not active" "$SQL_OUT"; aeq "B2 zero change" "3" "$(defective)"
prod_state; x "update entities set keywords=array_append(keywords,'New Spokesperson') where name='GOOD Party'"; run_prod
aeq "B3 changed array -> nonzero" "1" "$(nz $SQL_RC)"; ahas "B3 msg" "neither the reviewed nor the corrected" "$SQL_OUT"; aeq "B3 zero change" "3" "$(defective)"
prod_state; x "update entities set keywords=array_remove(keywords,'GOOD') where name='GOOD Party'"; run_prod
aeq "B4 already-corrected -> nonzero" "1" "$(nz $SQL_RC)"; ahas "B4 msg" "already corrected" "$SQL_OUT"
aeq "B4 zero change (Rise+ActionSA untouched)" "2" "$(defective)"
prod_state; must_prod; run_prod
aeq "B5 re-apply -> nonzero (already corrected)" "1" "$(nz $SQL_RC)"

echo "=== C. PORTABLE replay contract — documented accepted states ==="
prod_state; x "delete from entities where name='ActionSA'"; run_replay
aeq "C1 absent accepted -> exits 0" "0" "$SQL_RC"; aeq "C1 two corrected" "0" "$(defective)"; aeq "C1 log 2" "2" "$(logn)"
run_replay; aeq "C2 already-corrected accepted -> exits 0" "0" "$SQL_RC"; aeq "C2 log still 2" "2" "$(logn)"
prod_state; SQL_OUT="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 --single-transaction -c "set local openpulse.alias_correction_mode='typo'" -f "$MIG_C" 2>&1)"; SQL_RC=$?
aeq "C3 unrecognised mode -> nonzero" "1" "$(nz $SQL_RC)"; ahas "C3 msg" "not a recognised contract" "$SQL_OUT"

echo "=== D. REAL repository migration sequence replay ==="
base_env
D_SETUP_EXTRA=""
[ "${BREAK_D_SETUP:-0}" = "1" ] && D_SETUP_EXTRA="select deliberately_broken_d_setup();"
must_sql "D schema setup (enum + entities table)" "$D_SETUP_EXTRA$(cat <<'EOS'
drop type if exists entity_type cascade;
create type entity_type as enum ('political_party','company','person','industry');
create table entities (id uuid primary key default gen_random_uuid(), name text not null,
 slug text not null unique, type entity_type not null, keywords text[] not null default '{}',
 metadata jsonb default '{}', active boolean not null default true,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now());
EOS
)"
REPO_MIGRATIONS="$REPO/supabase/migrations"
[ "${BREAK_REPO_MISSING:-0}" = "1" ] && REPO_MIGRATIONS="/nonexistent-dir/supabase/migrations"
for m in 20260308100300_expand_entity_keywords 20260309100000_expand_entity_keywords_v2 \
         20260309110000_add_person_entities 20260309120000_add_person_entities_batch2 \
         20260406120000_seed_entities_batch2; do
  must "copy repository migration $m.sql" docker cp "$REPO_MIGRATIONS/$m.sql" "$C":/rm.sql
  # Test hook: corrupt one named migration to prove this loop is load-bearing.
  if [ "${BREAK_MIGRATION:-}" = "$m" ]; then
    must "corrupt $m.sql for BREAK_MIGRATION" docker exec -i "$C" sh -c 'printf "\nSELECT deliberately_broken_prerequisite();\n" >> /rm.sql'
  fi
  mout="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 -f /rm.sql 2>&1)"; mrc=$?
  if [ $mrc -ne 0 ]; then
    printf '\n  SETUP FAILED: repository migration %s.sql did not apply (rc=%s)\n%s\n' \
      "$m" "$mrc" "$(printf '%s' "$mout" | grep -m2 ERROR)"
    exit 1
  fi
  ok "D0 replayed $m.sql"
done
run_replay
aeq "D1 replay after real migrations exits 0" "0" "$SQL_RC"
aeq "D2 no target retains a removed alias" "0" "$(defective)"
aeq "D3 GOOD Party corrected by replay" "$GOOD_AFTER" "$(arr 'GOOD Party')"
aeq "D4 ActionSA absent in this chain (comes from seed)" "0" "$(q "select count(*) from entities where name='ActionSA'")"
# Pre-existing seed failure, reported separately — NOT an assertion on this package.
extract_seed_entities "$SEED_SRC" "$WORK/seed_ent.sql"
must "copy extracted seed entities" docker cp "$WORK/seed_ent.sql" "$C":/seed.sql
SEED_OUT="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 -f /seed.sql 2>&1)"; SEED_RC=$?
note "pre-existing seed defect (not this package): seed.sql after the migration chain rc=$SEED_RC $(printf '%s' "$SEED_OUT" | grep -o 'duplicate key value[^"]*' | head -1)"

echo "=== E. audit storage security ==="
prod_state; must_prod
aeq "E0 control table in public DID inherit default grants" "1" "$(q "select count(*) from information_schema.role_table_grants where table_schema='public' and table_name='control_tbl' and grantee='service_role' and privilege_type='SELECT'")"
for r in anon authenticated service_role; do
  out="$(docker exec -i "$C" psql -U postgres -tAc "set role $r; select count(*) from openpulse_ops.entity_alias_correction;" 2>&1)"; rc=$?
  aeq "E-$r denied" "1" "$(nz $rc)"; ahas "E-$r permission denied" "permission denied" "$out"
done
aeq "E1 service_role HAS bypassrls (so revokes, not RLS, are the control)" "t" "$(q "select rolbypassrls from pg_roles where rolname='service_role'")"
aeq "E2 no API-role grants on audit table" "0" "$(q "select count(*) from information_schema.role_table_grants where table_schema='openpulse_ops' and grantee in ('anon','authenticated','service_role','PUBLIC')")"
aeq "E3 RLS enabled" "t" "$(q "select relrowsecurity from pg_class where oid='openpulse_ops.entity_alias_correction'::regclass")"
aeq "E4 zero policies" "0" "$(q "select count(*) from pg_policies where schemaname='openpulse_ops'")"
aeq "E5 unrelated schema grant intact" "1" "$(q "select count(*) from information_schema.role_table_grants where table_schema='unrelated_ops' and grantee='service_role' and privilege_type='SELECT'")"
aeq "E6 unrelated schema usage intact" "t" "$(q "select has_schema_privilege('service_role','unrelated_ops','USAGE')")"
x "do \$\$ begin if not exists (select 1 from pg_roles where rolname='otherowner') then create role otherowner nologin; end if; end \$\$;"
x "drop schema if exists openpulse_ops cascade"
x "create schema openpulse_ops authorization otherowner"
run_replay
aeq "E7 foreign-owned schema -> nonzero" "1" "$(nz $SQL_RC)"
ahas "E7 msg" "refusing to change its privileges" "$SQL_OUT"
aeq "E7 foreign schema owner untouched" "otherowner" "$(q "select pg_get_userbyid(nspowner) from pg_namespace where nspname='openpulse_ops'")"

echo "=== F. rollback ==="
prod_state; ASA_B="$(arr ActionSA)"; RM_B="$(arr 'Rise Mzansi')"; must_prod
run_rb
aeq "F1 clean rollback exits 0" "0" "$SQL_RC"
aeq "F1 GOOD Party byte-identical" "$GOOD_BEFORE" "$(arr 'GOOD Party')"
aeq "F1 ActionSA byte-identical" "$ASA_B" "$(arr ActionSA)"
aeq "F1 Rise Mzansi byte-identical" "$RM_B" "$(arr 'Rise Mzansi')"
aeq "F1 log cleared" "0" "$(logn)"
# Documented rollback semantics: history row is RETAINED on purpose.
aeq "F1 migration history RETAINED after rollback" "1" "$(q "select count(*) from supabase_migrations.schema_migrations where version='20260907030000'")"
aeq "F1 audit schema RETAINED after rollback" "1" "$(q "select count(*) from pg_namespace where nspname='openpulse_ops'")"
run_prod
aeq "F1 reapplication BLOCKED by retained history -> nonzero" "1" "$(nz $SQL_RC)"
ahas "F1 reapplication blocked on the history row" "duplicate key value" "$SQL_OUT"
prod_state; must_prod; G_A="$(arr 'GOOD Party')"; A_A="$(arr ActionSA)"
x "update entities set keywords=array_append(keywords,'Hand Edit') where name='Rise Mzansi'"; RM_E="$(arr 'Rise Mzansi')"
run_rb
aeq "F2 conflict on LAST target -> nonzero" "1" "$(nz $SQL_RC)"; ahas "F2 msg" "refusing to overwrite" "$SQL_OUT"
aeq "F2 ActionSA unchanged" "$A_A" "$(arr ActionSA)"; aeq "F2 GOOD Party unchanged" "$G_A" "$(arr 'GOOD Party')"
aeq "F2 hand edit preserved" "$RM_E" "$(arr 'Rise Mzansi')"; aeq "F2 op record intact" "3" "$(logn)"
prod_state; must_prod; x "delete from openpulse_ops.entity_alias_correction where entity_name='ActionSA'"; G2="$(arr 'GOOD Party')"; run_rb
aeq "F3 missing log entry -> nonzero" "1" "$(nz $SQL_RC)"; ahas "F3 msg" "membership" "$SQL_OUT"; aeq "F3 no restoration" "$G2" "$(arr 'GOOD Party')"
prod_state; must_prod
x "insert into openpulse_ops.entity_alias_correction (op_id,entity_id,entity_name,before_kw,after_kw) select op_id,gen_random_uuid(),'Bogus',ARRAY['a'],ARRAY['b'] from openpulse_ops.entity_alias_correction limit 1"
G3="$(arr 'GOOD Party')"; run_rb
aeq "F4 unexpected log entry -> nonzero" "1" "$(nz $SQL_RC)"; aeq "F4 no restoration" "$G3" "$(arr 'GOOD Party')"

echo "=== G. LATE failure inside the production transaction ==="
# History row preinserted, so apply_production.sql fails at the INSERT AFTER
# the migration body has already changed rows and created the schema.
prod_state
must_sql "drop audit schema so absence is provable" "drop schema if exists openpulse_ops cascade;"
must_sql "preinsert history row" "insert into supabase_migrations.schema_migrations (version,name) values ('20260907030000','preexisting');"
G_ORIG="$(arr 'GOOD Party')"; R_ORIG="$(arr 'Rise Mzansi')"; A_ORIG="$(arr ActionSA)"
run_prod
aeq "G1 late failure -> nonzero" "1" "$(nz $SQL_RC)"
ahas "G1 duplicate key on history" "duplicate key value" "$SQL_OUT"
aeq "G2 GOOD Party original array" "$G_ORIG" "$(arr 'GOOD Party')"
aeq "G3 Rise Mzansi original array" "$R_ORIG" "$(arr 'Rise Mzansi')"
aeq "G4 ActionSA original array" "$A_ORIG" "$(arr ActionSA)"
aeq "G5 audit schema NOT created" "0" "$(q "select count(*) from pg_namespace where nspname='openpulse_ops'")"
aeq "G6 no correction records exist" "0" "$(q "select count(*) from information_schema.tables where table_schema='openpulse_ops'")"
aeq "G7 pre-existing history row unchanged" "preexisting" "$(q "select name from supabase_migrations.schema_migrations where version='20260907030000'")"
aeq "G8 exactly one history row" "1" "$(q "select count(*) from supabase_migrations.schema_migrations")"

echo "=== H. wrapper-relative include resolves from any working directory ==="
# Every assertion above already ran the wrapper from /tmp. These prove the same
# from two further, structurally different directories, and then prove the
# relative path is load-bearing rather than accidentally satisfied.
prod_state; run_prod /
aeq "H1 apply from / exits 0" "0" "$SQL_RC"
aeq "H1 GOOD Party corrected" "$GOOD_AFTER" "$(arr 'GOOD Party')"
prod_state; run_prod /var/lib/postgresql
aeq "H2 apply from /var/lib/postgresql exits 0" "0" "$SQL_RC"
aeq "H2 GOOD Party corrected" "$GOOD_AFTER" "$(arr 'GOOD Party')"
prod_state; run_prod "$CMIG_DIR"
aeq "H3 apply from the migration's own directory exits 0" "0" "$SQL_RC"
aeq "H3 GOOD Party corrected" "$GOOD_AFTER" "$(arr 'GOOD Party')"
# Negative control: same file at the wrong depth cannot resolve ../../ .
prod_state
must "stage wrong-depth wrapper" docker exec "$C" cp "$WRAP_C" /pkg/apply_production.sql
SQL_OUT="$(docker exec -i -w /tmp "$C" psql -U postgres -v ON_ERROR_STOP=1 -f /pkg/apply_production.sql 2>&1)"; SQL_RC=$?
aeq "H4 wrapper at wrong depth -> nonzero" "1" "$(nz $SQL_RC)"
ahas "H4 msg names the unresolved include" "$MIG_NAME" "$SQL_OUT"
aeq "H4 zero change" "3" "$(defective)"
aeq "H4 no history row" "0" "$(q "select count(*) from supabase_migrations.schema_migrations")"

echo "=== I. seed correction ==="
base_env
must_sql "I fresh entities table" "create table entities (id uuid primary key default gen_random_uuid(), name text not null, slug text not null unique, type text not null, keywords text[] not null default '{}', metadata jsonb default '{}', active boolean not null default true);"
must "copy extracted seed entities (fresh table)" docker cp "$WORK/seed_ent.sql" "$C":/seed2.sql
SEED_OUT="$(docker exec -i "$C" psql -U postgres -v ON_ERROR_STOP=1 -f /seed2.sql 2>&1)"; SEED_RC=$?
aeq "I1 seed entities block applies to a fresh table" "0" "$SEED_RC"
aeq "I2 seeded GOOD Party holds no bare GOOD" "0" "$(q "select count(*) from entities where name='GOOD Party' and 'GOOD'=any(keywords)")"
aeq "I3 seeded GOOD Party array exact" "GOOD Party|Patricia de Lille|de Lille|De Lille" "$(arr 'GOOD Party')"
# A seed-only database is NOT a replay target: seed.sql carries a lowercase
# 'de Lille' that the reviewed production array does not, so the array matches
# neither the reviewed nor the corrected value and the migration fails closed.
run_replay
aeq "I4 seed-only DB refused by replay (array differs from reviewed)" "1" "$(nz $SQL_RC)"
ahas "I4 msg" "neither the reviewed nor the corrected" "$SQL_OUT"
aeq "I5 seed-only DB left unchanged" "GOOD Party|Patricia de Lille|de Lille|De Lille" "$(arr 'GOOD Party')"

echo
printf '  checks=%s failures=%s\n' "$CHECKS" "$FAILS"
[ "$FAILS" -eq 0 ] || { echo "  RESULT: FAILED"; exit 1; }
echo "  RESULT: PASSED"; exit 0
