#!/usr/bin/env bash
# Staged deployment of the nightly Azure -> S3 backup. Run one stage at a time, in order,
# from the founder's workstation (az + aws + docker signed in). Every stage stops on the
# first error, prints no secret, and is safe to re-run.
#
#   bash deploy.sh preflight     read-only checks
#   bash deploy.sh registry      create the container registry, build + push both images
#   bash deploy.sh aws           IAM writer/reader users, keys -> Key Vault, S3 lifecycle
#   bash deploy.sh deploy        what-if, then deploy with jobs MANUAL and alerts absent
#   bash deploy.sh dbgrant       Postgres principal for the backup identity (BYPASSRLS, read-all)
#   bash deploy.sh run-backup    one manual backup execution, then check S3
#   bash deploy.sh run-restore   one manual restore test against that backup
#   bash deploy.sh enable        redeploy with the nightly/monthly schedules and both alerts
set -Eeuo pipefail
set +x
umask 077
stage=${1:?stage required}
here=$(cd "$(dirname "$0")" && pwd)
state="$here/.deploy-state.env"; touch "$state"; . "$state"
save() { grep -v "^$1=" "$state" > "$state.tmp" || :; echo "$1=$2" >> "$state.tmp"; mv "$state.tmp" "$state"; }

RG=rg-openpulse-scheduler-prod
LOC=southafricanorth
ACR=acropenpulsebackupprod
KV=kv-openpulse-scheduler
BUCKET=openpulse-backups-927120871028-afs1
PREFIX=azure-nightly
PGHOST=pg-openpulse-primary-prod.postgres.database.azure.com
TEMPLATE="$here/../infrastructure/backup-jobs.json"
BACKUP_ID=id-openpulse-backup-prod
WRITER=openpulse-backup-writer
READER=openpulse-backup-reader
say() { printf '\n== %s\n' "$*"; }

psql_as() { # $1 = user, rest = psql args; password from the exported PGPASSWORD
  # PGDB selects the database (default openpulse). Entra principals are created in the
  # built-in postgres database, where Azure installs the pgaadauth functions; roles are
  # server-wide, so the login applies to openpulse as well.
  local user=$1; shift
  docker run --rm -i -e PGPASSWORD postgres:17-alpine psql \
    "host=$PGHOST dbname=${PGDB:-openpulse} user=$user sslmode=require" -X -v ON_ERROR_STOP=1 "$@"
}

case "$stage" in
preflight)
  say "Azure account"; az account show --query "{subscription:name, user:user.name}" -o table
  say "AWS account"; aws sts get-caller-identity --query Account --output text
  say "Target resources in $RG"
  for r in "Microsoft.Network/virtualNetworks vnet-openpulse-dataapi-prod" \
           "Microsoft.OperationalInsights/workspaces log-openpulse-scheduler-prod" \
           "Microsoft.Insights/actionGroups ag-openpulse-cost-alerts" \
           "Microsoft.KeyVault/vaults $KV"; do
    set -- $r; az resource show -g "$RG" --resource-type "$1" -n "$2" --query name -o tsv
  done
  say "Subnet 10.83.0.96/27 must be free"
  az network vnet subnet list -g "$RG" --vnet-name vnet-openpulse-dataapi-prod --query "[].addressPrefix" -o tsv
  say "Registry name"; az acr show -n "$ACR" -g "$RG" --query loginServer -o tsv 2>/dev/null \
    || az acr check-name -n "$ACR" --query nameAvailable -o tsv
  say "Docker"; docker version --format '{{.Server.Version}}'
  echo; echo "preflight ok"
  ;;

registry)
  for ns in Microsoft.ContainerRegistry Microsoft.App Microsoft.ManagedIdentity; do
    if [ "$(az provider show -n "$ns" --query registrationState -o tsv)" != Registered ]; then
      say "Registering resource provider $ns (one-time, free)"
      az provider register -n "$ns" --wait
      az provider show -n "$ns" --query registrationState -o tsv
    fi
  done
  say "Container registry $ACR (Basic, no admin user)"
  az acr show -n "$ACR" -g "$RG" >/dev/null 2>&1 \
    || az acr create -n "$ACR" -g "$RG" -l "$LOC" --sku Basic --admin-enabled false --query loginServer -o tsv
  # The workstation's Docker config uses Docker Desktop's Windows credential helper, which
  # WSL cannot run. Use a private, temporary config for this login and push only.
  DOCKER_CONFIG=$(mktemp -d); export DOCKER_CONFIG; echo '{}' > "$DOCKER_CONFIG/config.json"
  trap 'rm -rf "$DOCKER_CONFIG"' EXIT
  az acr login -n "$ACR" >/dev/null
  say "Build and push (bases pinned by digest)"
  out=$(bash "$here/images/build.sh" "$ACR.azurecr.io/openpulse" --push)
  echo "$out"
  b=$(echo "$out" | awk '/^backup image:/{print $3}'); r=$(echo "$out" | awk '/^restore-test image:/{print $3}')
  [[ $b == *@sha256:* && $r == *@sha256:* ]] || { echo "image digests not found"; exit 1; }
  save BACKUP_IMAGE "$b"; save RESTORE_IMAGE "$r"
  echo "registry ok"
  ;;

aws)
  writer_policy=$(cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:PutObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":"arn:aws:s3:::$BUCKET/$PREFIX/*"},
 {"Effect":"Allow","Action":"s3:ListBucket","Resource":"arn:aws:s3:::$BUCKET","Condition":{"StringLike":{"s3:prefix":["$PREFIX/*"]}}}]}
EOF
)
  reader_policy=$(cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:GetObjectVersion"],"Resource":"arn:aws:s3:::$BUCKET/$PREFIX/*"},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:ListBucketVersions"],"Resource":"arn:aws:s3:::$BUCKET","Condition":{"StringLike":{"s3:prefix":["$PREFIX/*"]}}}]}
EOF
)
  mkkey() { # $1 iam user, $2 policy json, $3 kv id-secret name, $4 kv secret name
    say "IAM user $1 (no delete, no governance bypass)"
    aws iam get-user --user-name "$1" >/dev/null 2>&1 || aws iam create-user --user-name "$1" --query User.UserName --output text
    aws iam put-user-policy --user-name "$1" --policy-name s3-backup-access --policy-document "$2"
    # Only the scoped policy may remain (an earlier bucket-wide upload policy existed).
    for old in $(aws iam list-user-policies --user-name "$1" --query PolicyNames --output text); do
      [ "$old" = s3-backup-access ] || { aws iam delete-user-policy --user-name "$1" --policy-name "$old"; echo "removed policy $old"; }
    done
    [ -z "$(aws iam list-attached-user-policies --user-name "$1" --query 'AttachedPolicies[].PolicyArn' --output text)" ] \
      || { echo "$1 has attached managed policies; review before continuing"; exit 1; }
    if az keyvault secret show --vault-name "$KV" -n "$4" --query id -o tsv >/dev/null 2>&1; then
      echo "Key Vault already holds $4; key not rotated"; return; fi
    local tmp; tmp=$(mktemp -d)
    aws iam create-access-key --user-name "$1" --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text \
      | { read -r kid ksec; printf '%s' "$kid" > "$tmp/id"; printf '%s' "$ksec" > "$tmp/secret"; }
    az keyvault secret set --vault-name "$KV" -n "$3" --file "$tmp/id" --query name -o tsv
    az keyvault secret set --vault-name "$KV" -n "$4" --file "$tmp/secret" --query name -o tsv
    shred -u "$tmp/id" "$tmp/secret"; rmdir "$tmp"
  }
  mkkey "$WRITER" "$writer_policy" openpulse-backup-aws-key-id openpulse-backup-aws-secret
  mkkey "$READER" "$reader_policy" openpulse-backup-aws-ro-key-id openpulse-backup-aws-ro-secret
  say "S3 lifecycle for $PREFIX/ (merged with existing rules)"
  existing=$(aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" --query Rules --output json 2>/dev/null || echo '[]')
  # Founder decision 4 Nov 2026: the bucket-wide 90-day rule is replaced by per-prefix rules
  # so the Supabase rescue archive stays visible until its lock ends (4 Nov 2027). S3 cannot
  # mix date- and day-based actions in one rule: written 31 Oct 2026 + 370 days = 5 Nov 2027.
  rules=$(jq -c --arg p "$PREFIX/" '
    def glacier: [{Days:0, StorageClass:"GLACIER_IR"}];
    def tidy: {NoncurrentVersionExpiration:{NoncurrentDays:30}, AbortIncompleteMultipartUpload:{DaysAfterInitiation:7}};
    [.[] | select(.ID | IN("azure-nightly-retention","glacier-ir-then-expire","azure-manual-retention","supabase-rescue-retention") | not)] + [
    ({ID:"azure-nightly-retention", Status:"Enabled", Filter:{Prefix:$p}, Transitions:glacier, Expiration:{Days:90}} + tidy),
    ({ID:"azure-manual-retention", Status:"Enabled", Filter:{Prefix:"azure-manual/"}, Transitions:glacier, Expiration:{Days:90}} + tidy),
    ({ID:"supabase-rescue-retention", Status:"Enabled", Filter:{Prefix:"supabase-rescue-20261031/"}, Transitions:glacier,
      Expiration:{Days:370}} + tidy)   ]' <<< "$existing")
  aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration "{\"Rules\":$rules}"
  aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" --query 'Rules[].ID' --output text
  echo "aws ok"
  ;;

deploy|enable)
  [ -n "${BACKUP_IMAGE:-}" ] && [ -n "${RESTORE_IMAGE:-}" ] || { echo "run the registry stage first"; exit 1; }
  enabled=false; [ "$stage" = enable ] && enabled=true
  params=(backupImage="$BACKUP_IMAGE" restoreImage="$RESTORE_IMAGE" registryName="$ACR" jobsEnabled=$enabled)
  say "What-if (jobsEnabled=$enabled)"
  az deployment group what-if -g "$RG" -n "backup-jobs-$stage" -f "$TEMPLATE" -p "${params[@]}" --result-format ResourceIdOnly
  read -r -p "Apply this deployment? type yes: " ok; [ "$ok" = yes ] || { echo "not applied"; exit 1; }
  az deployment group create -g "$RG" -n "backup-jobs-$stage" -f "$TEMPLATE" -p "${params[@]}" --query properties.provisioningState -o tsv
  for j in job-openpulse-backup-prod job-openpulse-restore-test-prod; do
    az containerapp job show -g "$RG" -n "$j" --query "{job:name, trigger:properties.configuration.triggerType}" -o tsv; done
  echo "$stage ok"
  ;;

dbgrant)
  oid=$(az identity show -g "$RG" -n "$BACKUP_ID" --query principalId -o tsv)
  me=$(az account show --query user.name -o tsv)
  say "Create the Entra principal $BACKUP_ID (as Entra admin $me)"
  PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv); export PGPASSWORD
  PGDB=postgres psql_as "$me" -v oid="$oid" <<'SQL'
select case when exists (select 1 from pg_roles where rolname = 'id-openpulse-backup-prod') then 'principal exists'
  else (select 'created: ' || pg_catalog.pgaadauth_create_principal_with_oid('id-openpulse-backup-prod', :'oid', 'service', false, false)) end;
-- Lets break-glass alter the new role if Azure requires ADMIN on it; harmless if not possible.
do $$ begin
  execute 'grant "id-openpulse-backup-prod" to openpulse_breakglass with admin true, inherit false, set false';
exception when others then raise notice 'admin membership not granted: %', sqlerrm; end $$;
SQL
  say "Grant BYPASSRLS and read-all (as break-glass, which holds BYPASSRLS)"
  PGPASSWORD=$(az keyvault secret show --vault-name "$KV" -n openpulse-pg-breakglass-password --query value -o tsv); export PGPASSWORD
  psql_as openpulse_breakglass <<'SQL'
alter role "id-openpulse-backup-prod" bypassrls;
grant pg_read_all_data to "id-openpulse-backup-prod";
SQL
  say "Remove the temporary admin membership and verify"
  PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv); export PGPASSWORD
  psql_as "$me" -At <<'SQL'
do $$ begin
  if pg_has_role('openpulse_breakglass', 'id-openpulse-backup-prod', 'member') then
    execute 'revoke "id-openpulse-backup-prod" from openpulse_breakglass'; end if; end $$;
select format('bypassrls=%s login=%s super=%s read_all_data=%s', rolbypassrls, rolcanlogin, rolsuper,
       pg_has_role(rolname, 'pg_read_all_data', 'member'))
from pg_roles where rolname = 'id-openpulse-backup-prod';
SQL
  unset PGPASSWORD
  echo "dbgrant ok (expect bypassrls=t login=t super=f read_all_data=t)"
  ;;

run-backup|run-restore)
  j=job-openpulse-backup-prod; c=backup
  [ "$stage" = run-restore ] && { j=job-openpulse-restore-test-prod; c=restore-test; }
  say "Start $j"
  ex=$(az containerapp job start -g "$RG" -n "$j" --query name -o tsv); echo "execution $ex"
  while :; do
    st=$(az containerapp job execution show -g "$RG" -n "$j" --job-execution-name "$ex" --query properties.status -o tsv)
    printf '%s %s\n' "$(date +%H:%M:%S)" "$st"
    case "$st" in Succeeded) break;; Failed|Stopped|Degraded) echo "$j did not succeed"; exit 1;; esac
    sleep 60
  done
  if [ "$stage" = run-backup ]; then
    say "Newest backup in S3"
    latest=$(aws s3 ls --recursive "s3://$BUCKET/$PREFIX/" | awk '{print $4}' | grep '/SHA256SUMS$' | sort | tail -1)
    aws s3 ls "s3://$BUCKET/${latest%/SHA256SUMS}/"
    aws s3 cp --only-show-errors "s3://$BUCKET/${latest%/SHA256SUMS}/manifest.json" - \
      | jq '{schema, tables: (.counts|length), rows: ([.counts[]]|add), roles: (.security.cluster.roles|length),
             policies: (.security.objects.policies|length), extensions: [.security.objects.extensions[]|"\(.name)=\(.version)"]}'
  fi
  say "Result line (may take a few minutes to reach Log Analytics)"
  az containerapp job logs show -g "$RG" -n "$j" --execution "$ex" --container "$c" 2>/dev/null \
    | grep -E '"event":"(backup_run|restore_test)"' || echo "log line not available yet; the execution status above is authoritative"
  echo "$stage ok"
  ;;

*) echo "unknown stage $stage"; exit 2 ;;
esac
