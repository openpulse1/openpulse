#!/usr/bin/env bash
# Founder-approved platform services (9 December 2026): private endpoints, Front Door for
# the backend, Function App memory and fuller telemetry. Run one stage at a time from a
# workstation signed in to az as the subscription owner. Every write asks for a typed yes,
# every stage is safe to re-run, and no stage prints a secret.
#
#   bash azure/infrastructure/platform-services.sh plan               reads only
#   bash azure/infrastructure/platform-services.sh private-endpoints  Key Vault, blob, Redis, Search
#   bash azure/infrastructure/platform-services.sh functions          instance memory 512 -> 2048 MB
#   bash azure/infrastructure/platform-services.sh telemetry          backend Application Insights,
#                                                                     Data API logs, 2 GB daily cap
#   bash azure/infrastructure/platform-services.sh frontdoor          Front Door profile and route
#   bash azure/infrastructure/platform-services.sh verify             reads only
#
# Private endpoints: clients inside vnet-openpulse-dataapi-prod (the Data API and the
# Container Apps jobs) resolve these services to private addresses once each zone is
# linked. Public access stays as it is, so clients outside the network are unaffected.
# Front Door: the stage builds and tests the route only. Pointing the frontend at it
# (OPENPULSE_BACKEND_URL on Vercel, then a frontend deploy) is a separate approved step.
set -Eeuo pipefail
set +x
umask 077
stage=${1:?stage required}

RG=rg-openpulse-scheduler-prod
LOC=southafricanorth
VNET=vnet-openpulse-dataapi-prod
PE_SUBNET=private-endpoints
KV=kv-openpulse-scheduler
BLOB=stopenpulseschedprod
REDIS=redis-openpulse-cache-san
SEARCH=srch-openpulse-prod
BACKEND=app-openpulse-backend-prod
DATAAPI=app-openpulse-dataapi-prod
FUNC=func-openpulse-scheduler-prod
WORKSPACE=log-openpulse-scheduler-prod
APPI=appi-openpulse-scheduler-prod
AFD=afd-openpulse-prod
AFD_ENDPOINT=openpulse-api
# name | resource type | group id | private DNS zone
ENDPOINTS="pe-openpulse-keyvault-prod|Microsoft.KeyVault/vaults/$KV|vault|privatelink.vaultcore.azure.net
pe-openpulse-blob-prod|Microsoft.Storage/storageAccounts/$BLOB|blob|privatelink.blob.core.windows.net
pe-openpulse-redis-prod|Microsoft.Cache/redisEnterprise/$REDIS|redisEnterprise|privatelink.redisenterprise.cache.azure.net
pe-openpulse-search-prod|Microsoft.Search/searchServices/$SEARCH|searchService|privatelink.search.windows.net"
mapfile -t ENDPOINT_LIST <<< "$ENDPOINTS"

say() { printf '\n== %s\n' "$*"; }
confirm() { local answer; read -r -p "$1 Type yes to continue: " answer; [ "$answer" = yes ] || { echo "refused: nothing changed by this step"; exit 1; }; }
SUB=$(az account show --query id -o tsv)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
rid() { echo "/subscriptions/$SUB/resourceGroups/$RG/providers/$1"; }
exists() { az resource show --ids "$1" --query id -o tsv >/dev/null 2>&1; }
http() { curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$1" || echo 000; }
app_ok() {
  local home api; home=$(http "https://$1/"); api=$(http "https://$1/api/ingest/rss")
  echo "$1: home $home (want 200), unauthenticated cron route $api (want 401)"; [ "$home" = 200 ] && [ "$api" = 401 ]
}
dataapi_ok() { # PostgREST answers 401/404 without a key; 5xx or 000 means it is down
  local code; code=$(http "https://$DATAAPI.azurewebsites.net/rest/v1/"); echo "Data API: $code (want 401 or 404)"
  [ "$code" = 401 ] || [ "$code" = 404 ]
}
endpoint_state() { az network private-endpoint show -g "$RG" -n "$1" --query "privateLinkServiceConnections[0].privateLinkServiceConnectionState.status" -o tsv 2>/dev/null || echo absent; }

case "$stage" in
plan)
  say "Account"; az account show --query "{subscription:name, user:user.name}" -o tsv
  say "Private endpoints (subnet $PE_SUBNET in $VNET)"
  az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n "$PE_SUBNET" --query "{prefix:addressPrefix, endpoints:length(privateEndpoints || \`[]\`)}" -o tsv
  for row in "${ENDPOINT_LIST[@]}"; do
    IFS='|' read -r pe target group zone <<< "$row"
    exists "$(rid "$target")" && t=present || t="TARGET MISSING"
    printf '%-28s target %-15s endpoint %-10s zone %s\n' "$pe" "$t" "$(endpoint_state "$pe")" \
      "$(az network private-dns zone show -g "$RG" -n "$zone" --query name -o tsv 2>/dev/null || echo "$zone (to create)")"
  done
  say "Function App"
  az functionapp show -g "$RG" -n "$FUNC" --query "{memoryMB:properties.functionAppConfig.scaleAndConcurrency.instanceMemoryMB, alwaysReady:properties.functionAppConfig.scaleAndConcurrency.alwaysReady[].name}" -o json
  say "Telemetry"
  az monitor log-analytics workspace show -g "$RG" -n "$WORKSPACE" --query "{dailyCapGb:workspaceCapping.dailyQuotaGb}" -o tsv | sed 's/^/workspace daily cap GB: /'
  az webapp config appsettings list -g "$RG" -n "$BACKEND" --query "[?name=='APPLICATIONINSIGHTS_CONNECTION_STRING' || name=='ApplicationInsightsAgent_EXTENSION_VERSION'].name" -o tsv | sed 's/^/backend has: /'
  az monitor diagnostic-settings list --resource "$(rid "Microsoft.Web/sites/$DATAAPI")" --query "[].name" -o tsv | sed 's/^/Data API diagnostic setting: /'
  say "Front Door"
  az afd profile show -g "$RG" --profile-name "$AFD" --query "{sku:sku.name, state:provisioningState}" -o tsv 2>/dev/null || echo "$AFD to create (Standard)"
  say "Health now"; app_ok "$BACKEND.azurewebsites.net" || :; dataapi_ok || :
  ;;
private-endpoints)
  dataapi_ok || { echo "Data API is not healthy before the change; stopping"; exit 1; }
  vnet_id=$(az network vnet show -g "$RG" -n "$VNET" --query id -o tsv)
  for row in "${ENDPOINT_LIST[@]}"; do
    IFS='|' read -r pe target group zone <<< "$row"
    exists "$(rid "$target")" || { echo "skip $pe: $target does not exist yet"; continue; }
    if [ "$(endpoint_state "$pe")" = Approved ]; then echo "present and approved: $pe"; continue; fi
    confirm "Create private endpoint $pe for $group, with zone $zone linked to $VNET?"
    az network private-dns zone show -g "$RG" -n "$zone" -o none 2>/dev/null || az network private-dns zone create -g "$RG" -n "$zone" -o none
    az network private-dns link vnet show -g "$RG" -z "$zone" -n "link-$VNET" -o none 2>/dev/null \
      || az network private-dns link vnet create -g "$RG" -z "$zone" -n "link-$VNET" -v "$vnet_id" -e false -o none
    az network private-endpoint create -g "$RG" -n "$pe" -l "$LOC" --vnet-name "$VNET" --subnet "$PE_SUBNET" \
      --private-connection-resource-id "$(rid "$target")" --group-id "$group" --connection-name "$pe-conn" -o none
    az network private-endpoint dns-zone-group create -g "$RG" --endpoint-name "$pe" -n default \
      --private-dns-zone "$zone" --zone-name "${zone//./-}" -o none
    echo "$pe: $(endpoint_state "$pe")"
    dataapi_ok || { echo "Data API unhealthy after $pe: remove it with"; echo "  az network private-endpoint delete -g $RG -n $pe"; exit 1; }
  done
  ;;
functions)
  confirm "Set $FUNC instance memory to 2048 MB? Its always-ready PDF extraction instance and every timer run use the larger size."
  az functionapp scale config set -g "$RG" -n "$FUNC" --instance-memory 2048 -o none
  az functionapp show -g "$RG" -n "$FUNC" --query "properties.functionAppConfig.scaleAndConcurrency.instanceMemoryMB" -o tsv | sed 's/^/instance memory MB: /'
  echo "check the timers are still listed: az functionapp function list -g $RG -n $FUNC --query \"[].name\" -o tsv"
  ;;
telemetry)
  app_ok "$BACKEND.azurewebsites.net" || { echo "backend not healthy before the change; stopping"; exit 1; }
  confirm "Raise $WORKSPACE's daily ingestion cap from 0.5 GB to 2 GB?"
  az monitor log-analytics workspace update -g "$RG" -n "$WORKSPACE" --quota 2 -o none
  if ! az monitor diagnostic-settings list --resource "$(rid "Microsoft.Web/sites/$DATAAPI")" --query "[].name" -o tsv | grep -q .; then
    confirm "Send the Data API's HTTP, console and platform logs to $WORKSPACE?"
    az monitor diagnostic-settings create -n dataapi-logs --resource "$(rid "Microsoft.Web/sites/$DATAAPI")" \
      --workspace "$(rid "Microsoft.OperationalInsights/workspaces/$WORKSPACE")" \
      --logs '[{"category":"AppServiceHTTPLogs","enabled":true},{"category":"AppServiceConsoleLogs","enabled":true},{"category":"AppServicePlatformLogs","enabled":true}]' -o none
  fi
  confirm "Turn on Application Insights request, dependency and exception tracking for the backend? The backend restarts."
  conn=$(az resource show --ids "$(rid "Microsoft.Insights/components/$APPI")" --query properties.ConnectionString -o tsv)
  [ -n "$conn" ] || { echo "no connection string on $APPI"; exit 1; }
  python3 -c 'import json,sys; print(json.dumps({"APPLICATIONINSIGHTS_CONNECTION_STRING": sys.stdin.read().strip(), "ApplicationInsightsAgent_EXTENSION_VERSION": "~3"}))' <<< "$conn" > "$tmp/ai.json"
  unset conn
  az webapp config appsettings set -g "$RG" -n "$BACKEND" --settings "@$tmp/ai.json" -o none; rm -f "$tmp/ai.json"
  for i in $(seq 1 10); do sleep 30; app_ok "$BACKEND.azurewebsites.net" > "$tmp/app" 2>&1 && break; done; cat "$tmp/app"
  echo "if the backend is unhealthy: az webapp config appsettings delete -g $RG -n $BACKEND --setting-names ApplicationInsightsAgent_EXTENSION_VERSION"
  ;;
frontdoor)
  app_ok "$BACKEND.azurewebsites.net" || { echo "backend not healthy; stopping"; exit 1; }
  if ! az afd profile show -g "$RG" --profile-name "$AFD" -o none 2>/dev/null; then
    confirm "Create Front Door Standard profile $AFD (about USD 35 a month)?"
    az afd profile create -g "$RG" --profile-name "$AFD" --sku Standard_AzureFrontDoor --origin-response-timeout-seconds 240 -o none
  fi
  az afd endpoint show -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" -o none 2>/dev/null \
    || az afd endpoint create -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" --enabled-state Enabled -o none
  az afd origin-group show -g "$RG" --profile-name "$AFD" --origin-group-name backend -o none 2>/dev/null \
    || az afd origin-group create -g "$RG" --profile-name "$AFD" --origin-group-name backend \
      --probe-request-type HEAD --probe-protocol Https --probe-path / --probe-interval-in-seconds 240 \
      --sample-size 4 --successful-samples-required 3 --additional-latency-in-milliseconds 50 -o none
  az afd origin show -g "$RG" --profile-name "$AFD" --origin-group-name backend --origin-name app-backend -o none 2>/dev/null \
    || az afd origin create -g "$RG" --profile-name "$AFD" --origin-group-name backend --origin-name app-backend \
      --host-name "$BACKEND.azurewebsites.net" --origin-host-header "$BACKEND.azurewebsites.net" \
      --http-port 80 --https-port 443 --priority 1 --weight 1000 --enabled-state Enabled --enforce-certificate-name-check true -o none
  az afd route show -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" --route-name all -o none 2>/dev/null \
    || az afd route create -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" --route-name all \
      --origin-group backend --supported-protocols Https --https-redirect Disabled --forwarding-protocol HttpsOnly \
      --patterns-to-match '/*' --link-to-default-domain Enabled --enable-caching false -o none
  host=$(az afd endpoint show -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" --query hostName -o tsv)
  echo "Front Door host: $host (a new route can take up to 20 minutes to answer)"
  for i in $(seq 1 40); do app_ok "$host" > "$tmp/afd" 2>&1 && break; sleep 30; done; cat "$tmp/afd"
  echo "Next, separately approved: set OPENPULSE_BACKEND_URL=https://$host on Vercel and deploy the frontend."
  ;;
verify)
  for row in "${ENDPOINT_LIST[@]}"; do IFS='|' read -r pe _ _ zone <<< "$row"; printf '%-28s %s\n' "$pe" "$(endpoint_state "$pe")"; done
  az functionapp show -g "$RG" -n "$FUNC" --query "properties.functionAppConfig.scaleAndConcurrency.instanceMemoryMB" -o tsv | sed 's/^/function memory MB: /'
  az monitor log-analytics workspace show -g "$RG" -n "$WORKSPACE" --query "workspaceCapping.dailyQuotaGb" -o tsv | sed 's/^/workspace cap GB: /'
  host=$(az afd endpoint show -g "$RG" --profile-name "$AFD" --endpoint-name "$AFD_ENDPOINT" --query hostName -o tsv 2>/dev/null || :)
  app_ok "$BACKEND.azurewebsites.net" || :; dataapi_ok || :; [ -n "$host" ] && { app_ok "$host" || :; }
  ;;
*) echo "unknown stage: $stage"; exit 2 ;;
esac
