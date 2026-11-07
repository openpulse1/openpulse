# Data API (`app-openpulse-dataapi-prod`)

The Data API serves the Supabase-style REST paths (`/rest/v1/...`) that the backend reaches
through the Supabase client library. It is not application code: it is PostgREST behind an
nginx proxy, two pinned containers on one App Service. Access control lives in the database
(role grants and RLS); the proxy only shapes requests.

The three files in this folder are byte copies of what the app runs from
`/home/site/dataapi/` (read through the Kudu VFS API with Entra on 7 November 2026). The repo
was the only place without them.

| File | sha256 (7 Nov 2026) | Role |
|---|---|---|
| `proxy-start.sh` | `f636dfdf…` | nginx container start command: verifies the CA bundle, private DNS and health key, renders the config, execs nginx |
| `nginx-full.conf.template` | `8188fd55…` | normal mode: `/rest/v1/` needs a Bearer token; `/rest/v1/_health` for the platform probe; everything else 404 |
| `nginx-bootstrap.conf` | `31fd865b…` | `DATAAPI_PROXY_MODE=bootstrap`, used only while standing the app up |

## Containers (sitecontainers)

| Name | Image | Port | Main | Start command |
|---|---|---|---|---|
| `proxy` | `docker.io/library/nginx@sha256:84ed8c0dd296c188bfc24ed506f46589e9285fb0b11cf3a04d91d524d3067e11` | 8080 | yes | `/bin/sh /home/site/dataapi/proxy-start.sh` |
| `postgrest` | `docker.io/postgrest/postgrest:v12.2.3@sha256:bd918a7d03c801d03802e27c19e589b53fd71ab181a5ec942705551c7dbc3d53` | 3000 | no | image default |

`startUpCommand` is split on whitespace (see the App Service sitecontainer notes in the
`openpulse-azure-ops` skill), so the command stays a plain path with no quoting.

## App settings (names only)

Plain values: `PGRST_DB_SCHEMAS`, `PGRST_DB_ANON_ROLE`, `PGRST_DB_PRE_REQUEST`, `PGRST_DB_POOL`,
`PGRST_SERVER_PORT`, `PGRST_SERVER_HOST`, `PGRST_DB_TX_END`, `PGRST_LOG_LEVEL`,
`WEBSITES_CONTAINER_START_TIME_LIMIT`, `WEBSITE_HTTPLOGGING_RETENTION_DAYS`, `DATAAPI_PROXY_MODE`,
`WEBSITES_ENABLE_APP_SERVICE_STORAGE` (must stay true: the start script lives in `/home`).

Key Vault references: `PGRST_DB_URI`, `PGRST_JWT_SECRET`.

The health token is derived at start from the platform's `WEBSITE_AUTH_ENCRYPTION_KEY`; no
token is stored. The CA bundle `/home/dataapi-ca-certificates.crt` is staged at deploy time
and must hash to `5961c0a3…f568b` or the proxy refuses to start.

## Platform

Plan `plan-openpulse-backend-prod` (shared with the backend), user-assigned identity, HTTPS
only, TLS 1.2 minimum, FTPS disabled, Always On, HTTP/2, one access restriction rule, and VNet
integration through `vnet-openpulse-dataapi-prod/dataapi-integration`. Postgres is reached on
its private endpoint (`pg-openpulse-primary-prod` → `10.83.0.68`); the start script refuses
full mode unless DNS resolves to that address.

## Changing it

Edit the file here first, then upload the same bytes to `/home/site/dataapi/` through the
Kudu VFS API with an Entra token (basic-auth publishing is off), restart the app, and check
`/rest/v1/_health` and a keyless request (expect 401). Record the new sha256 here.
