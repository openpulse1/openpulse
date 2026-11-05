#!/usr/bin/env bash
# Paid live check of Cohere Rerank on Bedrock, capped at 50 calls (about US$0.10). Credentials are read
# from Key Vault at run time and never printed. Runnable by any authorised operator.
#   bash scripts/entities/cohere-live-check.sh <input.json>
# Optional environment: COHERE_SKIP, COHERE_LIMIT, COHERE_PACE_MS (Bedrock failed most back-to-back calls).
set -euo pipefail; set +x; umask 077
input=${1:?input.json}; KV=kv-openpulse-scheduler
OUT=$HOME/openpulse-evidence/cohere-check-$(date -u +%Y%m%dT%H%M%SZ)
cd "$(dirname "$0")/../.."
echo "questions with passages: $(jq '[.[] | select(.passages | length > 0)] | length' "$input")"
read -r -p "Run the paid Cohere check (one call per question above, cap 50)? type yes: " ok
[ "$ok" = yes ] || { echo "no calls made"; exit 1; }
BEDROCK_RERANK_ACCESS_KEY_ID=$(az keyvault secret show --vault-name $KV -n openpulse-bedrock-rerank-key-id --query value -o tsv)
BEDROCK_RERANK_SECRET_ACCESS_KEY=$(az keyvault secret show --vault-name $KV -n openpulse-bedrock-rerank-secret --query value -o tsv)
export BEDROCK_RERANK_ACCESS_KEY_ID BEDROCK_RERANK_SECRET_ACCESS_KEY
trap 'unset BEDROCK_RERANK_ACCESS_KEY_ID BEDROCK_RERANK_SECRET_ACCESS_KEY' EXIT
npx tsx scripts/entities/cohere-live-check.ts "$input" "$OUT"
(cd "$OUT" && sha256sum ./* > SHA256SUMS)
echo "check written to $OUT"
