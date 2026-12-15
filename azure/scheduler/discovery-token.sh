#!/usr/bin/env bash
# plan shows only the stored worker JWT expiry. apply creates one new version.
# Run before discovery-enable.sh and again when the 14-day warning fires.
set -euo pipefail
set +x
umask 077
[[ $# == 1 && ( $1 == plan || $1 == apply ) ]] || exit 2
vault=kv-openpulse-scheduler
key_name=openpulse-pgrst-jwt-secret
worker=discovery-data-api-token
tmp=$(mktemp -d /tmp/discovery-token.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
fail() { printf '%s\n' "$1" >&2; exit 1; }
cloud() { az "$@" --only-show-errors 2>/dev/null; }

if [[ $1 == plan ]]; then
  count=$(cloud keyvault secret list --vault-name "$vault" --query "length([?name=='$worker'])" -o tsv)
  if [[ $count == 0 ]]; then echo 'Expiry unavailable (not issued)'; exit 0; fi
  [[ $count == 1 ]] || fail 'Expiry unavailable'
  cloud keyvault secret show --vault-name "$vault" --name "$worker" --query value -o json >"$tmp/current"
  python3 -I - "$tmp/current" <<'PY'
import base64, datetime, json, pathlib, sys
try:
    token = json.loads(pathlib.Path(sys.argv[1]).read_bytes())
    _, payload, _ = token.split('.')
    expiry = json.loads(base64.urlsafe_b64decode(payload + '==='))['exp']
    if type(expiry) is not int:
        raise ValueError()
    print(datetime.datetime.fromtimestamp(expiry, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))
except Exception:
    sys.exit('Expiry unavailable')
PY
  exit 0
fi

printf 'Issue a new 90-day discovery worker token in %s? Type yes: ' "$vault" >/dev/tty
IFS= read -r answer </dev/tty || fail 'Confirmation required'
[[ $answer == yes ]] || fail 'Refused'

# Refuse a different verifier before retrieving signing material. A raw symmetric
# PostgREST secret accepts HS256. Omit aud unless the verifier specifies it.
cloud webapp config appsettings list -g rg-openpulse-scheduler-prod -n app-openpulse-dataapi-prod \
  --query "[?name=='PGRST_JWT_SECRET'||name=='PGRST_JWT_SECRET_IS_BASE64'||name=='PGRST_JWT_AUD'||name=='PGRST_JWT_ROLE_CLAIM_KEY']" \
  -o json >"$tmp/verifier"
jq -e --arg uri "https://$vault.vault.azure.net/secrets/$key_name" '
  (map(.name) | unique | length) == length and
  (map({key:.name,value:.value}) | from_entries |
    (.PGRST_JWT_SECRET == ("@Microsoft.KeyVault(SecretUri=" + $uri + ")") or
     .PGRST_JWT_SECRET == ("@Microsoft.KeyVault(SecretUri=" + $uri + "/)")) and
    ((.PGRST_JWT_SECRET_IS_BASE64 // "false") | ascii_downcase) == "false" and
    (.PGRST_JWT_ROLE_CLAIM_KEY // ".role") == ".role" and
    ((.PGRST_JWT_AUD // "") | type == "string" and (startswith("@") | not)))
' "$tmp/verifier" >/dev/null 2>&1 || fail 'Unsupported PostgREST verifier settings'

# JSON preserves the exact secret bytes without the output newline from TSV.
cloud keyvault secret show --vault-name "$vault" --name "$key_name" --query value -o json >"$tmp/key"
python3 -I - "$tmp" <<'PY'
import base64, hashlib, hmac, json, pathlib, sys, time
root = pathlib.Path(sys.argv[1])
def encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=')
def segment(value):
    return encode(json.dumps(value, separators=(',', ':')).encode())
try:
    config = {v['name']: v['value'] for v in json.loads((root / 'verifier').read_bytes())}
    key = json.loads((root / 'key').read_bytes()).encode()
    if len(key) < 32 or key.lstrip().startswith((b'{', b'[', b'@', b'-----BEGIN')) or key != key.strip():
        raise ValueError()
    now = int(time.time())
    claims = {'role': 'openpulse_discovery_worker', 'iat': now, 'exp': now + 90 * 86400}
    if config.get('PGRST_JWT_AUD'):
        claims['aud'] = config['PGRST_JWT_AUD']
    body = segment({'alg': 'HS256', 'typ': 'JWT'}) + b'.' + segment(claims)
    signature = hmac.digest(key, body, hashlib.sha256)
    (root / 'token').write_bytes(body + b'.' + encode(signature))
except Exception:
    sys.exit('Worker signing failed')
PY
rm -f -- "$tmp/key"
cloud keyvault secret set --vault-name "$vault" --name "$worker" --file "$tmp/token" --encoding utf-8 -o none \
  || fail 'Secret write unconfirmed. Check plan before retrying'
cloud keyvault secret show --vault-name "$vault" --name "$worker" --query value -o json >"$tmp/readback"
jq -ejr 'select(type == "string")' "$tmp/readback" 2>/dev/null | cmp -s - "$tmp/token" \
  || fail 'Secret write could not be verified'
echo 'Discovery worker secret version verified'
