#!/usr/bin/env bash
# Runs the golden set through Decision-1. The key is read from the Azure resource at run time and is
# never printed or stored. Runnable by any authorised operator.
#   bash scripts/entities/evaluate-decision-1.sh plan    builds every question, no paid call
#   bash scripts/entities/evaluate-decision-1.sh apply   paid: one call per case, cap 500 (asks for "yes")
set -euo pipefail; set +x; umask 077
mode=${1:?plan or apply}
RES=openpulse1-api-resource; DEPLOYMENT=${DECISION_DEPLOYMENT:-Decision-1}
CASES=${CASES_DIR:-$HOME/openpulse-evidence/golden-draft-20261105}
RECORDS=${RECORDS_DIR:-$HOME/openpulse-evidence-private/golden-records-20261105}
OUT=$HOME/openpulse-evidence/decision-eval-$(date -u +%Y%m%dT%H%M%SZ)
cd "$(dirname "$0")/../.."
npx tsx scripts/entities/evaluate-decision-1.ts plan "$CASES" "$RECORDS" "$OUT"
RG=$(az cognitiveservices account list --query "[?name=='$RES'].resourceGroup | [0]" -o tsv)
[ -n "$RG" ] || { echo "resource $RES not found"; exit 1; }
az cognitiveservices account deployment show -g "$RG" -n "$RES" --deployment-name "$DEPLOYMENT" --query "{name:name,model:properties.model.name,state:properties.provisioningState}" -o tsv
[ "$mode" = plan ] && exit 0
[ "$mode" = apply ] || { echo "unknown mode"; exit 2; }
read -r -p "Run the paid Decision-1 evaluation (one call per case above)? type yes: " ok
[ "$ok" = yes ] || { echo "no calls made"; exit 1; }
DECISION_API_KEY=$(az cognitiveservices account keys list -g "$RG" -n "$RES" --query key1 -o tsv)
export DECISION_API_KEY DECISION_DEPLOYMENT=$DEPLOYMENT
trap 'unset DECISION_API_KEY' EXIT
npx tsx scripts/entities/evaluate-decision-1.ts apply "$CASES" "$RECORDS" "$OUT"
(cd "$OUT" && sha256sum ./* > SHA256SUMS)
echo "evaluation written to $OUT"
