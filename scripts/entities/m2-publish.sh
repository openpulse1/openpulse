#!/usr/bin/env bash
# Phase 3.7 milestone 2: submit one built M2 request (scripts/m2-build-request.ts) to an Azure
# database. Runnable by any authorised operator.
#
#   bash scripts/entities/m2-publish.sh plan  <openpulse_rehearsal|openpulse> <request dir>
#   bash scripts/entities/m2-publish.sh apply <openpulse_rehearsal|openpulse> <request dir>
#
# plan (read-only): the M2 migration is present, the target census equals the request's
#   expected census, no receipt exists yet for this package, counts before.
# apply: the same checks, then ONE transaction: record the founder approval hashes, then as
#   service_role register the captured Parliament directory and call
#   publish_entity_publication. Any error rolls everything back. Then reads the receipt back.
#   Asks for "yes" (and the database name again for openpulse).
# Secrets: a short-lived Entra token from az, passed to psql through the environment only.
set -euo pipefail; set +x; umask 077
mode=${1:?plan or apply}; DB=${2:?database}; REQ=${3:?request dir}
case "$DB" in openpulse_rehearsal|openpulse) ;; *) echo "REFUSED: database must be openpulse_rehearsal or openpulse" >&2; exit 2;; esac
case "$mode" in plan|apply) ;; *) echo "REFUSED: mode must be plan or apply" >&2; exit 2;; esac
REQ=$(cd "$REQ" && pwd -P)
for f in request.json approval.json summary.json; do [ -s "$REQ/$f" ] || { echo "REFUSED: $REQ/$f missing" >&2; exit 2; }; done
HERE=$(cd "$(dirname "$0")/../.." && pwd -P)
HOST=pg-openpulse-primary-prod.postgres.database.azure.com
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv 2>/dev/null)
[ -n "$PGPASSWORD" ] || { echo "REFUSED: no Entra token (az login)" >&2; exit 2; }
export PGPASSWORD PGHOST=$HOST PGDATABASE=$DB PGUSER=$(az account show --query user.name -o tsv) PGSSLMODE=require PGCONNECT_TIMEOUT=15
q() { psql -X -v ON_ERROR_STOP=1 -qAt "$@"; }

python3 -I - "$REQ" "$TMP" <<'PY'
import json, sys, uuid, os
req, tmp = sys.argv[1], sys.argv[2]
def lit(text):
    d = '$m2_' + uuid.uuid4().hex + '$'
    assert d not in text
    return d + text + d
request = open(os.path.join(req, 'request.json')).read().strip()
approval = json.load(open(os.path.join(req, 'approval.json')))
register = json.load(open(os.path.join(req, 'register.json'))) if os.path.exists(os.path.join(req, 'register.json')) else None
expected = json.loads(request)['expected_canonical_json']
open(os.path.join(tmp, 'expected.json'), 'w').write(expected)
open(os.path.join(tmp, 'package.txt'), 'w').write(approval['packageSha256'])
with open(os.path.join(tmp, 'apply.sql'), 'w') as f:
    f.write("begin;\nset local statement_timeout='600s';\nset local lock_timeout='15s';\n")
    f.write("insert into public.entity_m2_publication_approvals values (%s,%s,%s);\n" % tuple(
        "'%s'" % approval[k] for k in ('packageSha256', 'parentPackageSha256', 'evidenceSha256')))
    f.write("set local role service_role;\n")
    if register is not None:
        f.write("select 'register:' || public.store_entity_register(%s::jsonb,%s::jsonb)::text;\n" % (
            lit(json.dumps(register['collection'])), lit(json.dumps(register['names']))))
    f.write("select 'receipt:' || public.publish_entity_publication(%s::jsonb)::text;\n" % lit(request))
    f.write("commit;\n")
PY
PKG=$(cat "$TMP/package.txt")

say() { printf '\n== %s\n' "$*"; }
checks() {
  say "Target $DB"
  [ "$(q -c "select to_regprocedure('public.publish_entity_publication(jsonb)') is not null and to_regclass('public.entity_m2_fact_heads') is not null")" = t ] \
    || { echo "REFUSED: M2 migration not applied on $DB" >&2; exit 3; }
  echo "M2 migration present"
  PGOPTIONS='-c default_transaction_read_only=on' q -f "$HERE/scripts/m2-canonical-snapshot.sql" | grep '^{' > "$TMP/census.json"
  python3 -I -c "import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); k=lambda o: json.dumps(o,sort_keys=True,separators=(',',':')); sys.exit(0 if k(a)==k(b) else 1)" "$TMP/census.json" "$TMP/expected.json" \
    || { echo "REFUSED: $DB census differs from the request's expected census" >&2; exit 3; }
  echo "census equals the expected census"
  n=$(q -c "select count(*) from public.entity_publication_receipts where manifest->>'packageSha256'='$PKG'")
  [ "$n" = 0 ] || { echo "REFUSED: a receipt for package $PKG already exists; use the read-back only" >&2; exit 3; }
  echo "no receipt yet for package $PKG"
  say "Counts"
  q -c "select 'entities='||(select count(*) from entities)||' receipts='||(select count(*) from entity_publication_receipts)||' fact_heads='||(select count(*) from entity_m2_fact_heads)||' approvals='||(select count(*) from entity_m2_publication_approvals)"
}
checks
say "Request"; cat "$REQ/summary.json"
[ "$mode" = plan ] && { echo; echo "plan only: nothing written"; exit 0; }

printf '\nType yes to publish this package to %s: ' "$DB"; read -r a; [ "$a" = yes ] || { echo "stopped, nothing written"; exit 4; }
if [ "$DB" = openpulse ]; then printf 'PRODUCTION. Type the database name to confirm: '; read -r b; [ "$b" = openpulse ] || { echo "stopped, nothing written"; exit 4; }; fi
say "Apply (one transaction)"
q -f "$TMP/apply.sql" > "$TMP/out.txt"
grep '^register:' "$TMP/out.txt" | cut -c1-300 || true
grep '^receipt:' "$TMP/out.txt" | cut -c1-2000
say "Read back"
q -c "select 'entities='||(select count(*) from entities)||' receipts='||(select count(*) from entity_publication_receipts)||' fact_heads='||(select count(*) from entity_m2_fact_heads)"
q -c "select kind, count(*) from entity_m2_fact_heads h join entity_m2_fact_versions v on v.version_sha256=h.version_sha256 group by 1 order by 1" 2>/dev/null || true
