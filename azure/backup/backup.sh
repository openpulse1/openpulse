#!/usr/bin/env bash
# Nightly logical backup of the Azure database to the offsite S3 bucket (af-south-1).
#
# Runs inside the Container Apps job (images/backup, digest-pinned) in the private network.
# - Authenticates to Postgres with the job's user-assigned managed identity (no password).
# - Takes one exported snapshot so the dump and the row-count manifest describe exactly
#   the same database state; the monthly restore test compares counts exactly.
# - Uploads the dump, manifest and SHA256SUMS. The bucket's Object Lock (GOVERNANCE,
#   30 days) and lifecycle rules apply; this script never deletes anything.
# - Prints one JSON line per run (event=backup_run) for the failure and heartbeat alerts.
# Secrets arrive as environment variables from Key Vault references and are never echoed.
set -Eeuo pipefail
set +x
umask 077

: "${PGHOST:?}" "${PGDATABASE:?}" "${PG_ENTRA_USER:?}" "${AZURE_CLIENT_ID:?}"
: "${S3_BUCKET:?}" "${S3_PREFIX:=azure-nightly}" "${AWS_DEFAULT_REGION:=af-south-1}"
: "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
EXCLUDE_SCHEMAS='rescue_*' # Fixed contract; counts use the same exclusion.

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
day=$(date -u +%Y/%m/%d)
work=$(mktemp -d)
exec 2>"$work/diagnostics.log"
cleanup() {
  if [ -n "${holder:-}" ] && kill -0 "$holder" 2>/dev/null; then
    kill "$holder" 2>/dev/null || :
    wait "$holder" 2>/dev/null || :
  fi
  rm -rf "$work"
}
trap cleanup EXIT

emit() { printf '{"event":"backup_run","outcome":"%s","started_at":"%s","detail":%s}\n' "$1" "$started" "$2"; }
fail() {
  if command -v jq >/dev/null 2>&1; then
    diag=$(grep -E '^(pg_dump|psql|aws|curl|jq): ' "$work/diagnostics.log" 2>/dev/null | tail -3 | cut -c1-300 || :)
    emit failure "$(printf '%s%s' "$1" "${diag:+ | $diag}" | jq -Rs .)"
  else
    emit failure '"required JSON tool unavailable"'
  fi
  exit 1
}
trap 'fail "line $LINENO exited with status $?"' ERR

# These tools and CA certificates must be baked into the reviewed image.
for tool in aws curl jq psql pg_dump sha256sum; do
  command -v "$tool" >/dev/null || fail "required backup tool unavailable"
done

refresh_pg_token() {
  token=$(curl -sf "${IDENTITY_ENDPOINT}?resource=https://ossrdbms-aad.database.windows.net&api-version=2019-08-01&client_id=${AZURE_CLIENT_ID}" \
    -H "X-IDENTITY-HEADER: ${IDENTITY_HEADER}" | jq -er .access_token)
  [ -n "$token" ] && [ "$token" != null ] || fail "managed identity token unavailable"
  export PGPASSWORD="$token"
}
export PGUSER="$PG_ENTRA_USER" PGSSLMODE=verify-full PGSSLROOTCERT=system
export PGOPTIONS="${PGOPTIONS:+$PGOPTIONS }-c default_transaction_read_only=on"
# Security catalog (F4). The object query is stored in the manifest and the restore test
# runs the same text against the restored database, so both sides are compared like for like.
# Grantors are stripped from ACL items: a restore re-grants as the object owner.
# Missing ACLs are expanded with acldefault(): pg_dump omits an ACL equal to the default,
# so effective privileges are compared, not how they happen to be stored.
read -r -d '' OBJECTS_SQL <<'SQL' || :
with ext as (select classid, objid from pg_depend where deptype = 'e'),
ns as (select oid, nspname from pg_namespace
       where nspname not in ('pg_catalog','information_schema') and nspname !~ '^pg_(toast|temp)'
         and nspname not like 'rescue\_%'
         and not exists (select 1 from ext where classid = 'pg_namespace'::regclass and objid = pg_namespace.oid)),
acl as (select a.oid, a.kind, coalesce(jsonb_agg(regexp_replace(x::text, '/.*$', '') order by regexp_replace(x::text, '/.*$', '')), '[]'::jsonb) items
        from (select oid, 'n' kind, coalesce(nspacl, acldefault('n', nspowner)) acl from pg_namespace union all
              select oid, 'c', coalesce(relacl, acldefault((case when relkind = 'S' then 's' else 'r' end)::"char", relowner)) from pg_class union all
              select oid, 'f', coalesce(proacl, acldefault('f', proowner)) from pg_proc) a
        left join lateral unnest(a.acl) x on true group by a.oid, a.kind)
select jsonb_build_object(
 'schemas', (select coalesce(jsonb_agg(jsonb_build_object('name', n.nspname, 'owner', pg_get_userbyid(s.nspowner),
             'acl', (select items from acl where acl.oid = s.oid and kind = 'n')) order by n.nspname), '[]')
             from ns n join pg_namespace s on s.oid = n.oid),
 'relations', (select coalesce(jsonb_agg(jsonb_build_object('name', n.nspname || '.' || c.relname, 'kind', c.relkind,
             'owner', pg_get_userbyid(c.relowner), 'acl', (select items from acl where acl.oid = c.oid and kind = 'c'),
             'rls', c.relrowsecurity, 'force_rls', c.relforcerowsecurity) order by n.nspname, c.relname), '[]')
             from pg_class c join ns n on n.oid = c.relnamespace
             where c.relkind in ('r','p','v','m','S','f')
               and not exists (select 1 from ext where classid = 'pg_class'::regclass and objid = c.oid)),
 'column_acls', (select coalesce(jsonb_agg(jsonb_build_object('name', n.nspname || '.' || c.relname || '.' || a.attname,
             'acl', (select jsonb_agg(regexp_replace(x::text, '/.*$', '') order by regexp_replace(x::text, '/.*$', '')) from unnest(a.attacl) x))
             order by n.nspname, c.relname, a.attname), '[]')
             from pg_attribute a join pg_class c on c.oid = a.attrelid join ns n on n.oid = c.relnamespace
             where a.attacl is not null and not a.attisdropped and a.attnum > 0),
 'policies', (select coalesce(jsonb_agg(jsonb_build_object('table', p.schemaname || '.' || p.tablename, 'name', p.policyname,
             'permissive', p.permissive, 'roles', to_jsonb(p.roles), 'cmd', p.cmd, 'qual', p.qual, 'with_check', p.with_check)
             order by p.schemaname, p.tablename, p.policyname), '[]')
             from pg_policies p where p.schemaname in (select nspname from ns)),
 'functions', (select coalesce(jsonb_agg(jsonb_build_object('name', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
             'owner', pg_get_userbyid(p.proowner), 'security_definer', p.prosecdef, 'config', to_jsonb(p.proconfig),
             'acl', (select items from acl where acl.oid = p.oid and kind = 'f'))
             order by n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), '[]')
             from pg_proc p join ns n on n.oid = p.pronamespace
             where not exists (select 1 from ext where classid = 'pg_proc'::regclass and objid = p.oid)),
 'default_acls', (select coalesce(jsonb_agg(jsonb_build_object('role', pg_get_userbyid(d.defaclrole), 'schema', coalesce(n.nspname, ''),
             'type', d.defaclobjtype, 'acl', (select jsonb_agg(regexp_replace(x::text, '/.*$', '') order by regexp_replace(x::text, '/.*$', '')) from unnest(d.defaclacl) x))
             order by pg_get_userbyid(d.defaclrole), n.nspname, d.defaclobjtype), '[]')
             from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
             where n.nspname is null or n.nspname not like 'rescue\_%'),
 'extensions', (select jsonb_agg(jsonb_build_object('name', extname, 'version', extversion, 'schema', extnamespace::regnamespace::text) order by extname) from pg_extension)
)
SQL
# Cluster-level security (not inside a database dump): role attributes (never passwords),
# memberships with ADMIN/INHERIT/SET, per-role settings and Entra identity mappings.
read -r -d '' CLUSTER_SQL <<'SQL' || :
select jsonb_build_object(
 'roles', (select jsonb_agg(jsonb_build_object('name', rolname, 'super', rolsuper, 'inherit', rolinherit, 'createrole', rolcreaterole,
           'createdb', rolcreatedb, 'login', rolcanlogin, 'replication', rolreplication, 'bypassrls', rolbypassrls,
           'connlimit', rolconnlimit) order by rolname) from pg_roles where rolname !~ '^pg_'),
 'memberships', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', m.rolname, 'admin', a.admin_option,
           'inherit', a.inherit_option, 'set', a.set_option) order by r.rolname, m.rolname), '[]')
           from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member),
 'role_settings', (select coalesce(jsonb_agg(jsonb_build_object('role', coalesce(pg_get_userbyid(s.setrole), ''),
           'database', coalesce(d.datname, ''), 'config', to_jsonb(s.setconfig)) order by s.setrole, s.setdatabase), '[]')
           from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase),
 'entra_labels', (select coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'provider', l.provider, 'label', l.label)
           order by r.rolname), '[]') from pg_shseclabel l join pg_roles r on r.oid = l.objoid
           where l.classoid = 'pg_authid'::regclass),
 'settings', (select jsonb_object_agg(name, setting) from pg_settings
           where name in ('server_version_num', 'shared_preload_libraries', 'TimeZone')))
SQL

refresh_pg_token

# Hold a repeatable-read transaction open and export its snapshot.
mkfifo "$work/in"
psql -X -qAt -v ON_ERROR_STOP=1 < "$work/in" > "$work/snap.out" 2>&1 &
holder=$!
exec 3> "$work/in"
echo "begin isolation level repeatable read; select pg_export_snapshot();" >&3
for _ in $(seq 1 60); do grep -qE '^[0-9A-F]+-[0-9A-F]+-[0-9]+$' "$work/snap.out" && break; sleep 1; done
snapshot=$(grep -E '^[0-9A-F]+-[0-9A-F]+-[0-9]+$' "$work/snap.out" | head -1)
[ -n "$snapshot" ] || fail "snapshot export failed"

refresh_pg_token
pg_dump --snapshot="$snapshot" -Fc -Z 6 -N "$EXCLUDE_SCHEMAS" -f "$work/openpulse.dump"

# Row counts in the same snapshot, for every table in the dump.
refresh_pg_token
tables=$(psql -X -qAt -v ON_ERROR_STOP=1 -c "begin isolation level repeatable read; set transaction snapshot '$snapshot'; select quote_ident(n.nspname)||'.'||quote_ident(c.relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg\_%'
  and n.nspname not like 'rescue\_%' order by 1; commit;")
{
  echo "begin isolation level repeatable read; set transaction snapshot '$snapshot';"
  while IFS= read -r t; do
    [[ "$t" =~ ^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$ ]] || fail "unsupported table identifier in count manifest"
    printf "select '%s', count(*) from %s;\n" "$t" "$t"
  done <<< "$tables"
  echo "commit;"
} | psql -X -qAtF '|' -v ON_ERROR_STOP=1 > "$work/counts.txt"
# Role names referenced by grants and policies (names only), needed before a restore.
refresh_pg_token
psql -X -qAt -v ON_ERROR_STOP=1 -c "begin isolation level repeatable read; set transaction snapshot '$snapshot'; select distinct r from (select unnest(roles)::text r from pg_policies union select grantee from information_schema.role_table_grants) x
  where r not in ('PUBLIC','public') order by 1; commit;" > "$work/roles.txt"
refresh_pg_token
printf "begin isolation level repeatable read; set transaction snapshot '%s';\n%s;\ncommit;\n" "$snapshot" "$OBJECTS_SQL" \
  | psql -X -qAt -v ON_ERROR_STOP=1 > "$work/objects.json"
printf "begin isolation level repeatable read; set transaction snapshot '%s';\n%s;\ncommit;\n" "$snapshot" "$CLUSTER_SQL" \
  | psql -X -qAt -v ON_ERROR_STOP=1 > "$work/cluster.json"
jq -e 'type == "object" and (.relations | length > 0) and (.extensions | length > 0)' "$work/objects.json" >/dev/null || fail "object security catalog empty"
jq -e 'type == "object" and (.roles | length > 0)' "$work/cluster.json" >/dev/null || fail "cluster security catalog empty"
echo "commit;" >&3; exec 3>&-; wait "$holder"; holder=

jq -n --arg started "$started" --arg snapshot "$snapshot" --arg host "$PGHOST" --arg db "$PGDATABASE" \
  --rawfile counts "$work/counts.txt" --rawfile roles "$work/roles.txt" \
  --slurpfile objects "$work/objects.json" --slurpfile cluster "$work/cluster.json" --arg objects_sql "$OBJECTS_SQL" \
  '{schema:"openpulse_backup_manifest_v2", started_at:$started, snapshot:$snapshot, host:$host, database:$db,
    excluded_schemas:["rescue_*"],
    security:{objects:$objects[0], cluster:$cluster[0], objects_query:$objects_sql},
    counts:($counts|split("\n")|map(select(length>0)|split("|"))|map({key:.[0],value:(.[1]|tonumber)})|from_entries),
    roles:($roles|split("\n")|map(select(length>0)))}' > "$work/manifest.json"
(cd "$work" && sha256sum openpulse.dump manifest.json > SHA256SUMS)

dest="s3://${S3_BUCKET}/${S3_PREFIX}/${day}/${stamp}"
for f in openpulse.dump manifest.json SHA256SUMS; do aws s3 cp --only-show-errors "$work/$f" "$dest/$f"; done

bytes=$(stat -c %s "$work/openpulse.dump")
tables_n=$(wc -l < "$work/counts.txt")
emit success "$(jq -nc --arg dest "$dest" --argjson bytes "$bytes" --argjson tables "$tables_n" '{destination:$dest,bytes:$bytes,tables:$tables}')"
