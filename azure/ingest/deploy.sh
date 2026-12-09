#!/usr/bin/env bash
# Staged deployment of the ingestion workers (RSS, scrapers, YouTube) as Container Apps
# jobs. Run one stage at a time, in order, from a workstation signed in to az with Docker.
# Every stage stops on the first error, prints no secret value, and is safe to re-run.
# Each stage after plan needs its own founder approval; writes ask for a typed yes.
#
#   bash azure/ingest/deploy.sh plan       reads only: resources, secret names, network
#   bash azure/ingest/deploy.sh secrets    copy the Upstash token and YouTube key from the
#                                          backend settings into Key Vault (values unseen)
#   bash azure/ingest/deploy.sh image      stage, build and push the worker image; pin digest
#   bash azure/ingest/deploy.sh deploy     what-if, then deploy the three jobs as MANUAL
#   bash azure/ingest/deploy.sh run <job>  one manual execution (rss|scrapers|youtube)
#   bash azure/ingest/deploy.sh enable     redeploy with the schedules on
#   bash azure/ingest/deploy.sh cutover    turn off the scheduler timers for the same routes
#   bash azure/ingest/deploy.sh rollback   timers back on, jobs back to MANUAL
set -Eeuo pipefail
set +x
umask 077
stage=${1:?stage required}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
state="$here/.deploy-state.env"; touch "$state"; . "$state"
save() { grep -v "^$1=" "$state" > "$state.tmp" || :; echo "$1=$2" >> "$state.tmp"; mv "$state.tmp" "$state"; }

RG=rg-openpulse-scheduler-prod
ACR=acropenpulsebackupprod
KV=kv-openpulse-scheduler
ENVIRONMENT=cae-openpulse-backup-prod
BACKEND=app-openpulse-backend-prod
SCHEDULER=func-openpulse-scheduler-prod
TEMPLATE="$root/azure/infrastructure/ingest-jobs.json"
IMAGE_REPO=openpulse/ingest-worker
JOBS="job-openpulse-ingest-rss-prod job-openpulse-ingest-scrapers-prod job-openpulse-ingest-youtube-prod"
# Key Vault secrets the jobs reference (must match the template).
KV_SECRETS="CRON-SECRET openpulse-api-service-role-key AZURE-DATA-CACHE-PASSWORD backend-upstash-redis-rest-token backend-youtube-api-key"
say() { printf '\n== %s\n' "$*"; }
confirm() { local answer; read -r -p "$1 Type yes to continue: " answer; [ "$answer" = yes ] || { echo "refused: nothing changed by this step"; exit 1; }; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

setting() { # backend app setting value into a file, never to the terminal
  az webapp config appsettings list -g "$RG" -n "$BACKEND" -o json > "$tmp/settings.json"
  python3 - "$tmp/settings.json" "$1" > "$tmp/$1" <<'PY'
import json, sys
rows = {r['name']: r.get('value') or '' for r in json.load(open(sys.argv[1]))}
sys.stdout.write(rows.get(sys.argv[2], ''))
PY
}
params() { # non-secret parameters, read from the backend's settings
  for n in NEXT_PUBLIC_SUPABASE_URL UPSTASH_REDIS_REST_URL AZURE_REDIS_HOST DATA_CACHE_PROVIDER SOURCE_DATE_EVIDENCE_ENABLED; do setting "$n"; done
  [ -s "$tmp/NEXT_PUBLIC_SUPABASE_URL" ] || { echo "backend has no NEXT_PUBLIC_SUPABASE_URL"; exit 1; }
  : "${IMAGE:?run the image stage first}"
  printf '%s\n' keyVaultName="$KV" registryName="$ACR" environmentName="$ENVIRONMENT" image="$IMAGE" \
    dataApiUrl="$(cat "$tmp/NEXT_PUBLIC_SUPABASE_URL")" upstashUrl="$(cat "$tmp/UPSTASH_REDIS_REST_URL")" \
    azureRedisHost="$(cat "$tmp/AZURE_REDIS_HOST")" dataCacheProvider="$(cat "$tmp/DATA_CACHE_PROVIDER")" \
    sourceDateEvidenceEnabled="$(cat "$tmp/SOURCE_DATE_EVIDENCE_ENABLED")" > "$tmp/params"
  sed -i 's/^sourceDateEvidenceEnabled=$/sourceDateEvidenceEnabled=false/; s/^dataCacheProvider=$/dataCacheProvider=upstash/' "$tmp/params"
}
deploy_jobs() { # $1 = true|false for jobsEnabled
  params; mapfile -t p < "$tmp/params"
  say "What-if (read the changes, not only the symbols)"
  az deployment group what-if -g "$RG" -f "$TEMPLATE" -p "${p[@]}" jobsEnabled="$1" --result-format FullResourcePayloads
  confirm "Apply this template with jobsEnabled=$1?"
  az deployment group create -g "$RG" -n "ingest-jobs-$(date -u +%Y%m%d%H%M%S)" -f "$TEMPLATE" -p "${p[@]}" jobsEnabled="$1" --query properties.provisioningState -o tsv
  for j in $JOBS; do az containerapp job show -g "$RG" -n "$j" --query "{job:name, trigger:properties.configuration.triggerType}" -o tsv; done
}

case "$stage" in
plan)
  say "Account"; az account show --query "{subscription:name, user:user.name}" -o tsv
  say "Environment, registry, vault"
  az containerapp env show -g "$RG" -n "$ENVIRONMENT" --query "{name:name, state:properties.provisioningState}" -o tsv
  az acr show -g "$RG" -n "$ACR" --query loginServer -o tsv
  say "Key Vault secrets the jobs need (names only)"
  have=$(az keyvault secret list --vault-name "$KV" --query "[].name" -o tsv)
  for s in $KV_SECRETS; do grep -qx "$s" <<< "$have" && echo "present  $s" || echo "MISSING  $s (the secrets stage creates the backend-* ones)"; done
  say "Backend references must point at the same secrets"
  az webapp config appsettings list -g "$RG" -n "$BACKEND" --query "[?name=='CRON_SECRET' || name=='SUPABASE_SERVICE_ROLE_KEY' || name=='AZURE_REDIS_PASSWORD'].{n:name, v:value}" -o tsv \
    | sed -E 's/.*SecretName=([^;)]+).*/\1/;' | paste -sd' ' | sed 's/^/referenced: /'
  say "Network the jobs need: Data API access rules and Redis public access"
  az webapp config access-restriction show -g "$RG" -n app-openpulse-dataapi-prod --query "ipSecurityRestrictions[].{name:name, action:action, ip:ipAddress, subnet:vnetSubnetResourceId}" -o tsv | sed 's#/subscriptions/[^ ]*/virtualNetworks/#vnet:#'
  az resource list -g "$RG" --resource-type Microsoft.Cache/redisEnterprise --query "[].name" -o tsv
  say "Existing ingest jobs"; for j in $JOBS; do az containerapp job show -g "$RG" -n "$j" --query name -o tsv 2>/dev/null || echo "absent  $j"; done
  say "Scheduler timers for the same routes (names and flags only)"
  az functionapp config appsettings list -g "$RG" -n "$SCHEDULER" --query "[?name=='SCRAPERS_TIMER_ENABLED' || name=='YOUTUBE_TIMER_ENABLED' || name=='AzureWebJobs.rssCanary.Disabled' || name=='RSS_SCHEDULE'].{n:name, v:value}" -o tsv
  echo; echo "plan done: nothing changed"
  ;;
secrets)
  for pair in "UPSTASH_REDIS_REST_TOKEN backend-upstash-redis-rest-token" "YOUTUBE_API_KEY backend-youtube-api-key"; do
    set -- $pair; setting "$1"
    case "$(cat "$tmp/$1")" in ""|@Microsoft.KeyVault*) echo "skip $1: empty or already a Key Vault reference"; continue;; esac
    if az keyvault secret show --vault-name "$KV" -n "$2" --query name -o tsv >/dev/null 2>&1; then echo "exists $2"; continue; fi
    confirm "Store the backend's $1 value in Key Vault as $2 (value not shown)?"
    az keyvault secret set --vault-name "$KV" -n "$2" --file "$tmp/$1" --encoding utf-8 --query name -o tsv
  done
  ;;
image)
  ctx="$tmp/context"; mkdir "$ctx"; bash "$here/stage-context.sh" "$ctx"
  tag="$(git -C "$root" rev-parse --short HEAD)"
  export DOCKER_CONFIG="$tmp/docker"; mkdir "$DOCKER_CONFIG"; echo '{}' > "$DOCKER_CONFIG/config.json"
  DOCKER_BUILDKIT=0 docker build -f "$ctx/azure/ingest/Dockerfile" -t "$ACR.azurecr.io/$IMAGE_REPO:$tag" "$ctx"
  confirm "Push $IMAGE_REPO:$tag to $ACR?"
  az acr login -n "$ACR" --expose-token --query accessToken -o tsv \
    | docker login "$ACR.azurecr.io" -u 00000000-0000-0000-0000-000000000000 --password-stdin >/dev/null
  docker push -q "$ACR.azurecr.io/$IMAGE_REPO:$tag" >/dev/null
  digest=$(az acr repository show -n "$ACR" --image "$IMAGE_REPO:$tag" --query digest -o tsv)
  save IMAGE "$ACR.azurecr.io/$IMAGE_REPO@$digest"; echo "pinned $ACR.azurecr.io/$IMAGE_REPO@$digest"
  ;;
deploy) deploy_jobs false ;;
run)
  job=${2:?rss|scrapers|youtube}; name="job-openpulse-ingest-$job-prod"
  confirm "Start one execution of $name? It ingests for real; the route ledger skips a window another caller already served."
  az containerapp job start -g "$RG" -n "$name" --query name -o tsv
  echo "follow it: az containerapp job execution list -g $RG -n $name --query \"[0].properties.status\" -o tsv"
  ;;
enable) deploy_jobs true ;;
cutover)
  echo "Run only after each job has completed scheduled windows with the same outcomes as the timers."
  confirm "Turn off the scheduler's RSS, scraper and YouTube timers?"
  az functionapp config appsettings set -g "$RG" -n "$SCHEDULER" --settings AzureWebJobs.rssCanary.Disabled=true SCRAPERS_TIMER_ENABLED=false YOUTUBE_TIMER_ENABLED=false -o none
  az functionapp restart -g "$RG" -n "$SCHEDULER"
  az rest --method post --url "https://management.azure.com$(az functionapp show -g "$RG" -n "$SCHEDULER" --query id -o tsv)/syncfunctiontriggers?api-version=2023-12-01" -o none
  az functionapp function list -g "$RG" -n "$SCHEDULER" --query "[].name" -o tsv
  ;;
rollback)
  confirm "Turn the scheduler timers back on and set the jobs to MANUAL?"
  az functionapp config appsettings set -g "$RG" -n "$SCHEDULER" --settings AzureWebJobs.rssCanary.Disabled=false SCRAPERS_TIMER_ENABLED=true YOUTUBE_TIMER_ENABLED=true -o none
  az functionapp restart -g "$RG" -n "$SCHEDULER"
  az rest --method post --url "https://management.azure.com$(az functionapp show -g "$RG" -n "$SCHEDULER" --query id -o tsv)/syncfunctiontriggers?api-version=2023-12-01" -o none
  deploy_jobs false
  ;;
*) echo "unknown stage: $stage"; exit 2 ;;
esac
