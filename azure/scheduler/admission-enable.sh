#!/usr/bin/env bash
# Enable only after approved migration, login provisioning and disabled deployment.
set -euo pipefail
set +x
umask 077
[[ $# == 1 && ( $1 == plan || $1 == apply ) ]] || exit 2
mode=$1
rg=rg-openpulse-scheduler-prod
app=func-openpulse-scheduler-prod
flag=ENTITY_REVIEW_ADMISSION_ENABLED
cloud() { az "$@" --only-show-errors 2>/dev/null; }
confirm() {
  local answer
  printf '%s. Type yes to continue: ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty
  [[ $answer == yes ]] || exit 1
}
id=$(cloud functionapp show -g "$rg" -n "$app" --query id -o tsv)
[[ $id == /subscriptions/*/resourceGroups/"$rg"/providers/Microsoft.Web/sites/"$app" ]] || exit 1
arm="https://management.azure.com$id"
settings_ready() {
  cloud functionapp config appsettings list -g "$rg" -n "$app" -o json |
    jq -e 'any(.[]; .name=="ENTITY_DISCOVERY_WORKER_ENABLED" and .value=="true")
      and any(.[]; .name=="M4_ADMISSION_HOST" and .value=="pg-openpulse-primary-prod.postgres.database.azure.com")
      and any(.[]; .name=="M4_ADMISSION_PASSWORD" and
        .value=="@Microsoft.KeyVault(SecretUri=https://kv-openpulse-scheduler.vault.azure.net/secrets/m4-admission-password/)")' >/dev/null
}
listed() {
  cloud functionapp function list -g "$rg" -n "$app" -o json |
    jq -e --arg timer "$1" 'any(.[]; (.name | split("/") | last) == $timer
      and .isDisabled != true and any(.config.bindings[]?; .type=="timerTrigger"))' >/dev/null
}
echo "Target $app. Enable review admission, restart and sync triggers."
settings_ready || { echo 'Check prerequisite settings and private vault reference.'; exit 1; }
listed entityDiscoveryWorker || { echo 'Discovery timer not registered.'; exit 1; }
status=$(cloud rest --method get --url "$arm/config/configreferences/appsettings/M4_ADMISSION_PASSWORD?api-version=2023-12-01" --query properties.status -o tsv)
[[ $status == Resolved ]] || { echo 'Vault reference unresolved.'; exit 1; }
[[ $mode == apply ]] || exit 0
confirm "Enable $flag"
cloud functionapp config appsettings set -g "$rg" -n "$app" --settings "$flag=true" -o none
confirm "Restart $app"
cloud functionapp restart -g "$rg" -n "$app" -o none
confirm 'Synchronize Function triggers'
cloud rest --method post --url "$arm/syncfunctiontriggers?api-version=2023-12-01" -o none
for _ in {1..12}; do
  if listed entityReviewAdmission && listed entityDiscoveryWorker; then
    echo 'Both timers registered. Verify their next scheduled runs separately.'
    exit 0
  fi
  sleep 5
done
echo 'Timer registration not confirmed.'
exit 1
