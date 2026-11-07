#!/bin/sh
# Data API proxy launcher. Mode comes from DATAAPI_PROXY_MODE: bootstrap or full.
set -eu
umask 077
DIR=/home/site/dataapi
MODE="${DATAAPI_PROXY_MODE:-full}"
PG_HOST=pg-openpulse-primary-prod.postgres.database.azure.com
PG_PRIVATE_IP=10.83.0.68
echo "dataapi stage=start mode=$MODE"

# The CA bundle is pre-staged at deploy time; rewriting it here raced PostgREST's first connection.
CA_FILE=/home/dataapi-ca-certificates.crt
CA_SHA256=5961c0a3c65459931c023e0075c09733f09aea4ca439cb85bc4a08bb4f3f568b
if [ -f "$CA_FILE" ] && [ "$(sha256sum "$CA_FILE" | cut -d' ' -f1)" = "$CA_SHA256" ]; then CA_OK=1; else CA_OK=0; fi
echo "dataapi stage=ca-bundle verified=$CA_OK boot=$(date -u +%Y%m%dT%H%M%SZ)"

if nslookup "$PG_HOST" > /tmp/dataapi-postgres-dns.txt 2>&1 && grep -F "$PG_PRIVATE_IP" /tmp/dataapi-postgres-dns.txt >/dev/null; then
  DNS_OK=1
else
  DNS_OK=0
fi
echo "dataapi stage=dns private_endpoint=$DNS_OK"

if [ -n "${WEBSITE_AUTH_ENCRYPTION_KEY:-}" ]; then KEY_OK=1; else KEY_OK=0; fi
echo "dataapi stage=health-key present=$KEY_OK"

case "$MODE" in
  bootstrap)
    cp "$DIR/nginx-bootstrap.conf" /tmp/dataapi-nginx.conf
    ;;
  full)
    if [ "$DNS_OK" -ne 1 ]; then
      echo "dataapi stage=dns blocked: $PG_HOST does not resolve to $PG_PRIVATE_IP" >&2
      exit 1
    fi
    if [ "$CA_OK" -ne 1 ]; then
      echo "dataapi stage=ca-bundle blocked: $CA_FILE missing or hash mismatch" >&2
      exit 1
    fi
    if [ "$KEY_OK" -ne 1 ]; then
      echo "dataapi stage=health-key blocked: WEBSITE_AUTH_ENCRYPTION_KEY is absent" >&2
      exit 1
    fi
    HEALTH_PROBE_TOKEN=$(printf '%s' "$WEBSITE_AUTH_ENCRYPTION_KEY" | sha256sum | cut -d' ' -f1 | xxd -r -p | base64 | tr -d '\n')
    export HEALTH_PROBE_TOKEN
    envsubst '${HEALTH_PROBE_TOKEN}' < "$DIR/nginx-full.conf.template" > /tmp/dataapi-nginx.conf
    ;;
  *)
    echo "dataapi stage=mode blocked: unknown mode $MODE" >&2
    exit 1
    ;;
esac
echo "dataapi stage=config rendered"

nginx -t -c /tmp/dataapi-nginx.conf
echo "dataapi stage=nginx-test ok"
echo "dataapi stage=exec"
exec nginx -c /tmp/dataapi-nginx.conf -g 'daemon off;'
