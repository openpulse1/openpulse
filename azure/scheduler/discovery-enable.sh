#!/usr/bin/env bash
# Production only, after separate approval of M3, registry publication and scheduler deployment.
# bash azure/scheduler/discovery-enable.sh plan
# bash azure/scheduler/discovery-enable.sh apply
# For initial provisioning, DISCOVERY_ISSUED_SECRET_ID identifies an already issued
# worker JWT in Key Vault. Never supply a token or signing key as an argument.
set -euo pipefail
set +x
umask 077
[[ $# == 1 ]] || exit 2
mode=$1
[[ $mode == plan || $mode == apply ]] || exit 2
rg="rg-openpulse-scheduler-prod"
app=func-openpulse-scheduler-prod
vault=kv-openpulse-scheduler
secret=discovery-data-api-token
api="app-openpulse-dataapi-prod"
role=openpulse_discovery_worker
tmp=$(mktemp -d /tmp/discovery-enable.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
fail() { printf '%s\n' "$1" >&2; exit 1; }
confirm() {
  local answer
  [[ $mode == apply ]] || fail 'Apply required'
  printf '%s. Type yes to continue: ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || fail 'Confirmation required'
  [[ $answer == yes ]] || fail 'Step refused'
}
cloud() { az "$@" --only-show-errors 2>/dev/null; }
app_id=$(cloud functionapp show -g "$rg" -n "$app" --query id -o tsv)
principal=$(cloud functionapp identity show -g "$rg" -n "$app" --query principalId -o tsv)
vault_id=$(cloud keyvault show -n "$vault" -g "$rg" --query id -o tsv)
host=$(cloud webapp show -g "$rg" -n "$api" --query defaultHostName -o tsv)
[[ $host == "$api.azurewebsites.net" && -n $principal && -n $vault_id && -n $app_id ]] || fail 'Unexpected production targets or missing managed identity'
url="https://$host/rest/v1"
reference="@Microsoft.KeyVault(SecretUri=https://$vault.vault.azure.net/secrets/$secret/)"
scope="$vault_id/secrets/$secret"
arm="https://management.azure.com$app_id"
printf 'Target %s / %s / %s\n' "$rg" "$app" "$host"

# Compare settings privately. Never return a setting value or a CLI error body.
settings() {
  cloud functionapp config appsettings list -g "$rg" -n "$app" \
    --query "[?name=='DISCOVERY_DATA_API_URL'||name=='DISCOVERY_DATA_API_TOKEN'||name=='ENTITY_DISCOVERY_WORKER_ENABLED']" \
    -o json >"$tmp/settings"
}
matches() { jq -e --arg n "$1" --arg v "$2" 'any(.[]; .name==$n and .value==$v)' "$tmp/settings" >/dev/null; }
report_setting() {
  if matches "$1" "$2"; then echo "$1 ready"; else echo "$1 missing or incorrect"; fi
}
ensure_setting() {
  settings
  if ! matches "$1" "$2"; then
    confirm "Set $1 on $app"
    cloud functionapp config appsettings set -g "$rg" -n "$app" --settings "$1=$2" -o none
    settings
    matches "$1" "$2" || fail "Setting verification failed for $1"
  fi
}
listed() {
  cloud functionapp function list -g "$rg" -n "$app" -o json >"$tmp/functions" || return 2
  jq -e 'any(.[]; (.name | split("/") | last) == "entityDiscoveryWorker"
    and (.isDisabled != true) and any(.config.bindings[]?; .type == "timerTrigger"))' "$tmp/functions" >/dev/null
}
settings
report_setting DISCOVERY_DATA_API_URL "$url"
report_setting DISCOVERY_DATA_API_TOKEN "$reference"
report_setting ENTITY_DISCOVERY_WORKER_ENABLED true
if listed; then echo 'Timer registered'; else
  rc=$?
  [[ $rc == 1 ]] || fail 'Timer inventory failed'
  echo 'Timer missing or disabled'
fi
exists=$(cloud keyvault secret list --vault-name "$vault" --query "length([?name=='$secret'])" -o tsv)
case "$exists" in
  0) echo 'Key Vault worker secret missing' ;;
  1) echo 'Key Vault worker secret present' ;;
  *) fail 'Cannot verify secret inventory' ;;
esac
check_scope=$scope
if [[ $exists == 0 ]]; then check_scope=$vault_id; fi
access=$(cloud role assignment list --scope "$check_scope" --include-inherited \
  --query "length([?principalId=='$principal' && roleDefinitionName=='Key Vault Secrets User'])" -o tsv)
[[ $access =~ ^[0-9]+$ ]] || fail 'Cannot verify secret access'
if [[ $access == 0 ]]; then echo 'Managed identity secret reader grant missing'; fi

# The migration and a populated registry are prerequisites, never installed here.
# Authenticate with the operator's Entra session only for the database command.
db() {
  local password user
  password=$(cloud account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
  user=$(cloud account show --query user.name -o tsv)
  [[ -n $password && -n $user ]] || fail 'Missing database credentials'
  PGPASSWORD="$password" PGUSER="$user" PGSSLMODE=verify-full PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt \
    PGCONNECT_TIMEOUT=15 /usr/bin/psql -XqAtw -v ON_ERROR_STOP=1 \
    -h pg-openpulse-primary-prod.postgres.database.azure.com -d openpulse 2>/dev/null
}
inventory() {
  db <<'SQL'
begin read only;
with required(signature) as (values ('public.m3_discovery_registry()'),
  ('public.m3_discovery_claim(uuid,integer)'),('public.m3_discovery_finish(uuid,text,jsonb)'))
select signature || ' ' || case
  when to_regprocedure(signature) is null or to_regrole('openpulse_discovery_worker') is null then 'migration missing'
  when has_function_privilege('openpulse_discovery_worker',to_regprocedure(signature),'EXECUTE')
    and has_schema_privilege('openpulse_discovery_worker','public','USAGE')
    and pg_has_role('authenticator','openpulse_discovery_worker','MEMBER') then 'granted'
  else 'grant missing' end from required;
commit;
SQL
}
rpc_state=$(inventory)
printf '%s\n' "$rpc_state"

# Check the actual role and authenticated discovery surface without ever claiming
# work. The stable registry GET also proves the signature and a populated registry.
probe() {
  python3 - "$url" "$tmp/token" "$role" <<'PY'
import base64,json,pathlib,sys,time,urllib.request
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args): return None
base,path,role=sys.argv[1:]
try:
    token=pathlib.Path(path).read_text().strip()
    header,payload,signature=token.split('.')
    claims=json.loads(base64.urlsafe_b64decode(payload+'==='))
    if not signature or claims['role']!=role or claims['exp']<=time.time()+300:
        raise ValueError()
    client=urllib.request.build_opener(NoRedirect())
    def get(path):
        req=urllib.request.Request(base+path,headers={'Authorization':'Bearer '+token})
        with client.open(req,timeout=15) as response:
            return json.loads(response.read(8*1024*1024))
    paths=get('/')['paths']
    missing=False
    for suffix in ('registry','claim','finish'):
        name='/rpc/m3_discovery_'+suffix
        ok='post' in paths.get(name,{})
        print(name,'exposed' if ok else 'missing')
        missing |= not ok
    if missing: sys.exit(3)
    registry=get('/rpc/m3_discovery_registry')
    if not registry['canonicalIds'] or len(registry['revision'])!=64 or not registry['input']['police']:
        raise ValueError()
except Exception:
    print('Worker credential, API inventory or registry could not be verified',file=sys.stderr)
    sys.exit(2)
PY
}
load_secret() {
  cloud keyvault secret show --vault-name "$vault" --name "$secret" --query value -o tsv >"$tmp/token"
}
if [[ $mode == plan ]]; then
  if [[ $exists == 1 ]]; then
    load_secret
    probe
  else
    echo 'Authenticated RPC exposure unverified until the worker secret is provisioned'
  fi
  exit 0
fi
[[ $rpc_state != *'migration missing'* ]] || fail 'Apply the approved migration separately'
if matches ENTITY_DISCOVERY_WORKER_ENABLED true; then
  if ! matches DISCOVERY_DATA_API_URL "$url" || ! matches DISCOVERY_DATA_API_TOKEN "$reference"; then
    fail 'Worker already enabled with unexpected settings. Disable separately before repair'
  fi
fi
if [[ $rpc_state == *'grant missing'* ]]; then
  confirm 'Restore only the discovery role membership, public schema usage and three RPC grants'
  db <<'SQL'
begin;
grant openpulse_discovery_worker to authenticator;
grant usage on schema public to openpulse_discovery_worker;
grant execute on function public.m3_discovery_registry(), public.m3_discovery_claim(uuid,integer),
  public.m3_discovery_finish(uuid,text,jsonb) to openpulse_discovery_worker;
notify pgrst, 'reload schema';
commit;
SQL
  rpc_state=$(inventory)
  [[ $rpc_state != *missing* ]] || fail 'Discovery grants incomplete'
  sleep 5
fi
if [[ $exists == 0 ]]; then
  issued=${DISCOVERY_ISSUED_SECRET_ID:-}
  [[ $issued =~ ^https://[a-zA-Z0-9-]+\.vault\.azure\.net/secrets/[a-zA-Z0-9-]+(/[a-fA-F0-9]+)?$ ]] || fail 'Supply the approved issued worker secret ID'
  cloud keyvault secret show --id "$issued" --query value -o tsv >"$tmp/token"
else
  load_secret
fi
if probe; then :; else
  rc=$?
  [[ $rc == 3 ]] || fail 'Do not enable with an unverified credential or registry'
  confirm 'Reload the Data API schema cache'
  db <<<"notify pgrst, 'reload schema';"
  sleep 5
  probe
fi
if [[ $exists == 0 ]]; then
  confirm "Create the scoped worker secret in $vault"
  [[ $(cloud keyvault secret list --vault-name "$vault" --query "length([?name=='$secret'])" -o tsv) == 0 ]] || fail 'Secret inventory changed'
  tr -d '\r\n' <"$tmp/token" >"$tmp/issued"
  cloud keyvault secret set --vault-name "$vault" --name "$secret" --file "$tmp/issued" --encoding utf-8 -o none
  load_secret
  probe
fi
if [[ $access == 0 ]]; then
  confirm 'Grant the Function identity read access to only the discovery secret'
  cloud role assignment create --assignee-object-id "$principal" --assignee-principal-type ServicePrincipal \
    --scope "$scope" --role 'Key Vault Secrets User' -o none
fi
ensure_setting DISCOVERY_DATA_API_URL "$url"
ensure_setting DISCOVERY_DATA_API_TOKEN "$reference"
status=$(cloud rest --method get --url "$arm/config/configreferences/appsettings/DISCOVERY_DATA_API_TOKEN?api-version=2023-12-01" \
  --query properties.status -o tsv)
[[ $status == Resolved ]] || fail 'Key Vault reference unresolved. Check access propagation before retrying'
ensure_setting ENTITY_DISCOVERY_WORKER_ENABLED true
confirm "Restart $app"
cloud functionapp restart -g "$rg" -n "$app" -o none
confirm 'Synchronize Function triggers'
cloud rest --method post --url "$arm/syncfunctiontriggers?api-version=2023-12-01" -o none
for _ in {1..12}; do
  if listed; then echo 'entityDiscoveryWorker timer registered. Verify the next scheduled run separately.'; exit 0; fi
  sleep 5
done
fail 'Timer registration not confirmed'
