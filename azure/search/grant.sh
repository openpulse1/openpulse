#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
mode=${1:-plan}
index=${2:-kc-v1}
[[ $# -le 2 && ($mode == plan || $mode == apply) && $index =~ ^kc-v[1-9][0-9]{0,5}$ ]] || exit 2
group=rg-openpulse-scheduler-prod
principal=$(az webapp identity show -g "$group" -n app-openpulse-backend-prod --query principalId -o tsv)
service=$(az search service show -g "$group" -n srch-openpulse-prod --query id -o tsv)
[[ $principal =~ ^[a-fA-F0-9-]{36}$ && $service == /subscriptions/*/resourceGroups/"$group"/providers/Microsoft.Search/searchServices/srch-openpulse-prod ]] || exit 1
scope="$service/indexes/$index"
role='Search Index Data Contributor'
present() {
  az role assignment list --scope "$scope" --role "$role" \
    --query "length([?principalId=='$principal' && scope=='$scope'])" -o tsv
}
count=$(present)
[[ $count =~ ^[0-9]+$ ]] || exit 1
echo "Backend identity, $role on $index only. Existing assignments $count"
if [[ $mode == apply && $count == 0 ]]; then
  read -r -p "Type yes to grant on $index only: " answer
  [[ $answer == yes ]] || exit 1
  az role assignment create --assignee-object-id "$principal" --assignee-principal-type ServicePrincipal \
    --role "$role" --scope "$scope" --output none
  count=$(present)
  [[ $count =~ ^[1-9][0-9]*$ ]] || { echo 'Grant verification pending. Recheck plan.'; exit 1; }
  echo 'Grant verified'
fi
