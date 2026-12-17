#!/usr/bin/env bash
# Founder review for M4. Usage: scripts/m4-founder.sh init | review | day | admit | recheck | weekly | reject-weekly | workload
# Connects to production Postgres as the signed-in Azure account (az login), never prints secrets.
set -euo pipefail; set +x; umask 077
mode=${1:-}; [[ $mode =~ ^(init|review|day|admit|recheck|weekly|reject-weekly|workload)$ ]] || { echo "usage: $0 init|review|day|admit|recheck|weekly|reject-weekly|workload"; exit 2; }
cd "$(dirname "$0")/.."
# shellcheck source=/dev/null
source ~/.nvm/nvm.sh >/dev/null; nvm use 22.16.0 >/dev/null
if [[ $mode != init ]]; then
  PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
  PGUSER=$(az account show --query user.name -o tsv)
  [[ -n $PGPASSWORD && -n $PGUSER ]] || { echo "Sign in with az login first."; exit 1; }
  export PGPASSWORD PGUSER PGHOST=pg-openpulse-primary-prod.postgres.database.azure.com PGDATABASE=openpulse PGSSLMODE=require
fi
exec node_modules/.bin/tsx scripts/m4-founder.ts "$@"
