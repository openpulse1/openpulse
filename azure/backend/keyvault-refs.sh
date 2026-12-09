#!/usr/bin/env bash
# Move the backend's plain provider keys into Key Vault references, and remove the unused
# Qwen key. Run from a workstation signed in to az as the subscription owner, one stage at
# a time. No stage prints a secret value. Writes ask for a typed yes.
#
#   bash azure/backend/keyvault-refs.sh plan      reads only: what would move, what exists
#   bash azure/backend/keyvault-refs.sh apply     store values, grant read, switch settings
#   bash azure/backend/keyvault-refs.sh verify    reads only: references resolved, app up
#   bash azure/backend/keyvault-refs.sh rollback  put the plain values back from Key Vault
#
# apply, in order: (1) each value goes into Key Vault as backend-<name> unless an equal
# secret is already there; a different existing value stops the run. (2) the backend's
# managed identity gets Key Vault Secrets User on each of those secrets, as it already
# has on CRON-SECRET. (3) after a pause for role propagation, one settings update swaps
# all values for references (one restart), then a second update deletes QWEN_API_KEY.
# (4) it waits for every reference to resolve and the app to answer, and rolls the
# settings back to plain values by itself if they do not within ten minutes.
set -Eeuo pipefail
set +x
umask 077
stage=${1:?stage required: plan, apply, verify or rollback}

RG=rg-openpulse-scheduler-prod
KV=kv-openpulse-scheduler
BACKEND=app-openpulse-backend-prod
HOST=https://app-openpulse-backend-prod.azurewebsites.net
VAULT_URI=https://$KV.vault.azure.net
# Setting name and Key Vault secret name. The Upstash and YouTube names match
# azure/ingest/deploy.sh, so either script can run first.
MOVES="AZURE_OPENAI_API_KEY:backend-azure-openai-api-key
CLERK_SECRET_KEY:backend-clerk-secret-key
GEMINI_API_KEY:backend-gemini-api-key
GROQ_API_KEY:backend-groq-api-key
OPENAI_API_KEY:backend-openai-api-key
OPENPULSE_PROXY_SECRET:backend-openpulse-proxy-secret
RESEND_API_KEY:backend-resend-api-key
UPSTASH_REDIS_REST_TOKEN:backend-upstash-redis-rest-token
YOUTUBE_API_KEY:backend-youtube-api-key"
REMOVE=QWEN_API_KEY
mapfile -t MOVE_LIST <<< "$MOVES"

say() { printf '\n== %s\n' "$*"; }
confirm() { local answer; read -r -p "$1 Type yes to continue: " answer; [ "$answer" = yes ] || { echo "refused: nothing changed by this step"; exit 1; }; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
ref() { printf '@Microsoft.KeyVault(SecretUri=%s/secrets/%s/)' "$VAULT_URI" "$1"; }

load_settings() { az webapp config appsettings list -g "$RG" -n "$BACKEND" -o json > "$tmp/settings.json"; }
value_to() { # setting value into a file, never to the terminal
  python3 - "$tmp/settings.json" "$1" > "$2" <<'PY'
import json, sys
rows = {r['name']: r.get('value') or '' for r in json.load(open(sys.argv[1]))}
sys.stdout.write(rows.get(sys.argv[2], ''))
PY
}
secret_to() { # Key Vault value into a file, or fail if absent
  az keyvault secret show --vault-name "$KV" -n "$1" --query value -o tsv > "$2" 2>/dev/null || return 1
  # az adds a trailing newline to tsv output; the stored value has none.
  python3 - "$2" <<'PY'
import sys
p = sys.argv[1]; b = open(p, 'rb').read()
open(p, 'wb').write(b[:-1] if b.endswith(b'\n') else b)
PY
}
same() { cmp -s "$1" "$2"; }
principal() { az webapp show -g "$RG" -n "$BACKEND" --query identity.principalId -o tsv; }
secret_scope() { echo "$(az keyvault show -n "$KV" --query id -o tsv)/secrets/$1"; }
has_reader() { [ -n "$(az role assignment list --assignee "$1" --scope "$2" --role 'Key Vault Secrets User' --query '[].id' -o tsv)" ]; }

references_ok() { # all moved settings resolved; prints one line per setting
  local sub; sub=$(az account show --query id -o tsv)
  az rest --method get --url "https://management.azure.com/subscriptions/$sub/resourceGroups/$RG/providers/Microsoft.Web/sites/$BACKEND/config/configreferences/appsettings?api-version=2023-12-01" -o json > "$tmp/refs.json"
  python3 - "$tmp/refs.json" $(printf '%s\n' "$MOVES" | cut -d: -f1) <<'PY'
import json, sys
rows = {r['name']: r['properties'] for r in json.load(open(sys.argv[1]))['value']}
bad = 0
for name in sys.argv[2:]:
    p = rows.get(name) or {}
    status = p.get('status', 'not a reference')
    print(f"{status:<16} {name}" + (f"  ({p.get('details')})" if status != 'Resolved' and p.get('details') else ''))
    bad += status != 'Resolved'
sys.exit(1 if bad else 0)
PY
}
app_ok() {
  local home api
  home=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$HOST/") || home=000
  api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$HOST/api/ingest/rss") || api=000
  echo "home $home (want 200), unauthenticated cron route $api (want 401)"
  [ "$home" = 200 ] && [ "$api" = 401 ]
}
restore_plain() { # settings back to plain values read from Key Vault
  local name secret pairs=()
  for pair in "${MOVE_LIST[@]}"; do
    name=${pair%%:*}; secret=${pair#*:}
    secret_to "$secret" "$tmp/kv-$name" || { echo "MISSING Key Vault secret $secret; $name left as it is"; continue; }
    [ -s "$tmp/kv-$name" ] || { echo "EMPTY Key Vault secret $secret; $name left as it is"; continue; }
    pairs+=("$name")
  done
  [ ${#pairs[@]} -gt 0 ] || { echo "nothing to restore"; return 1; }
  # Values go through a private file, never the command line or the terminal.
  python3 - "$tmp" "${pairs[@]}" > "$tmp/restore.json" <<'PY'
import json, sys
d = sys.argv[1]
print(json.dumps({n: open(f"{d}/kv-{n}", encoding="utf-8").read() for n in sys.argv[2:]}))
PY
  az webapp config appsettings set -g "$RG" -n "$BACKEND" --settings "@$tmp/restore.json" -o none
  rm -f "$tmp/restore.json" "$tmp"/kv-*
  echo "restored ${#pairs[@]} settings to plain values: ${pairs[*]}"
}

case "$stage" in
plan)
  say "Account"; az account show --query "{subscription:name, user:user.name}" -o tsv
  load_settings; pid=$(principal); echo "backend identity $pid"
  say "Settings to move (names only)"
  for pair in "${MOVE_LIST[@]}"; do
    name=${pair%%:*}; secret=${pair#*:}
    value_to "$name" "$tmp/v"
    if [ ! -s "$tmp/v" ]; then state="absent"; elif grep -q '^@Microsoft.KeyVault' "$tmp/v"; then state="already a reference"; else state="plain, $(wc -c < "$tmp/v") chars"; fi
    if secret_to "$secret" "$tmp/k"; then
      if grep -q '^@Microsoft.KeyVault' "$tmp/v"; then kv="exists"; elif same "$tmp/v" "$tmp/k"; then kv="exists, equal"; else kv="EXISTS, DIFFERENT VALUE (apply stops)"; fi
    else kv="to create"; fi
    has_reader "$pid" "$(secret_scope "$secret")" 2>/dev/null && role="identity can read" || role="role to grant"
    printf '%-26s %-22s %-34s %-38s %s\n' "$name" "$state" "$secret" "$kv" "$role"
  done
  say "Setting to remove"
  value_to "$REMOVE" "$tmp/v"; [ -s "$tmp/v" ] && echo "$REMOVE present, will be deleted" || echo "$REMOVE already absent"
  say "Code that still reads $REMOVE (should list no production path)"
  root=$(cd "$(dirname "$0")/../.." && pwd)
  git -C "$root" grep -n "$REMOVE" -- lib app 2>/dev/null || echo "none in lib/ or app/"
  say "Current app health"; app_ok || echo "the app is not healthy now: fix that before apply"
  ;;
apply)
  load_settings; pid=$(principal); [ -n "$pid" ] || { echo "backend has no system identity"; exit 1; }
  app_ok || { echo "the app is not healthy before the change; stopping"; exit 1; }
  say "1. Values into Key Vault"
  todo=()
  for pair in "${MOVE_LIST[@]}"; do
    name=${pair%%:*}; secret=${pair#*:}
    value_to "$name" "$tmp/v-$name"
    if [ ! -s "$tmp/v-$name" ]; then echo "skip $name: absent"; continue; fi
    if grep -q '^@Microsoft.KeyVault' "$tmp/v-$name"; then echo "skip $name: already a reference"; continue; fi
    todo+=("$name:$secret")
    if secret_to "$secret" "$tmp/k"; then
      same "$tmp/v-$name" "$tmp/k" && { echo "exists, equal: $secret"; continue; }
      echo "STOP: $secret already holds a different value from $name. Nothing switched."; exit 1
    fi
    confirm "Store the backend's $name in Key Vault as $secret (value not shown)?"
    az keyvault secret set --vault-name "$KV" -n "$secret" --file "$tmp/v-$name" --encoding utf-8 --query name -o tsv
    secret_to "$secret" "$tmp/k" && same "$tmp/v-$name" "$tmp/k" || { echo "STOP: $secret did not read back equal"; exit 1; }
  done
  rm -f "$tmp"/v-* "$tmp/k"
  [ ${#todo[@]} -gt 0 ] || { echo "nothing left to move"; }
  say "2. Read access for the backend identity, per secret"
  granted=0
  for pair in "${todo[@]}"; do
    secret=${pair#*:}; scope=$(secret_scope "$secret")
    if has_reader "$pid" "$scope"; then echo "can read: $secret"; continue; fi
    confirm "Grant the backend identity Key Vault Secrets User on $secret?"
    az role assignment create --assignee-object-id "$pid" --assignee-principal-type ServicePrincipal \
      --role 'Key Vault Secrets User' --scope "$scope" --query id -o none
    granted=1
  done
  if [ "$granted" = 1 ]; then echo "waiting 180 s for role propagation"; sleep 180; fi
  say "3. Switch settings to references (one restart)"
  if [ ${#todo[@]} -gt 0 ]; then
    pairs=(); for pair in "${todo[@]}"; do pairs+=("${pair%%:*}=$(ref "${pair#*:}")"); done
    printf '%s\n' "${pairs[@]}"
    confirm "Replace these ${#pairs[@]} plain values with the references above? The backend restarts."
    az webapp config appsettings set -g "$RG" -n "$BACKEND" --settings "${pairs[@]}" -o none
  fi
  say "4. Wait for references and the app (up to 10 minutes)"
  ok=0
  for i in $(seq 1 20); do
    sleep 30
    if references_ok > "$tmp/status" && app_ok > "$tmp/app"; then ok=1; break; fi
    echo "check $i/20: $(grep -vc '^Resolved' "$tmp/status" || :) unresolved; $(cat "$tmp/app" 2>/dev/null)"
  done
  cat "$tmp/status"
  if [ "$ok" != 1 ]; then
    echo "References or app did not come good: restoring plain values"
    restore_plain; exit 1
  fi
  app_ok
  say "5. Remove $REMOVE"
  load_settings; value_to "$REMOVE" "$tmp/q"
  if [ -s "$tmp/q" ]; then
    confirm "Delete the unused $REMOVE setting? The backend restarts once more."
    az webapp config appsettings delete -g "$RG" -n "$BACKEND" --setting-names "$REMOVE" -o none
    for i in $(seq 1 10); do sleep 30; app_ok > "$tmp/app" && break; done; cat "$tmp/app"
  else echo "$REMOVE already absent"; fi
  echo; echo "done: run verify, then record the result"
  ;;
verify)
  say "References"; references_ok && echo "all resolved" || echo "NOT all resolved"
  say "Plain secret-like settings left (names only)"
  load_settings
  python3 - "$tmp/settings.json" <<'PY'
import json, re, sys
pat = re.compile(r'KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL', re.I)
left = [r['name'] for r in json.load(open(sys.argv[1]))
        if pat.search(r['name']) and not (r.get('value') or '').startswith('@Microsoft.KeyVault')]
public = {'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'}
print('\n'.join(n + ('  (public by design)' if n in public else '') for n in sorted(left)) or 'none')
PY
  say "App"; app_ok
  ;;
rollback)
  confirm "Put the plain values back into the backend settings from Key Vault? The backend restarts."
  restore_plain
  for i in $(seq 1 10); do sleep 30; app_ok > "$tmp/app" && break; done; cat "$tmp/app"
  echo "Key Vault secrets and role assignments are left in place; $REMOVE is not restored."
  ;;
*) echo "unknown stage: $stage"; exit 2 ;;
esac
