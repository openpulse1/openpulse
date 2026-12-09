# Ingestion workers as Container Apps jobs

Status: built, not deployed. Deployment runs only through `azure/ingest/deploy.sh`, one
approved stage at a time.

## Why
RSS, scraper and YouTube ingestion run inside the App Service backend today: the
scheduler calls a route and the backend does the fetching, parsing, keyword matching and
writes. Moving that work into its own Container Apps jobs gives it a separate failure
domain (a slow feed run can no longer starve PULSE requests), its own CPU and memory, and
its own logs and cost line.

## What runs
`workers/ingest/run.ts <rss|scrapers|youtube>` imports the route handler for that job and
calls it **in process**. It reuses the scheduler's `invokeRoute` with an in-process fetch,
so the cron-secret check, the execution ledger, health classification and the
`scheduler_run` telemetry are exactly what the timers produce today, plus
`runtime: "container"`. No ingestion logic is copied.

| Job | Routes | Schedule (UTC) | Timeout |
|---|---|---|---|
| `job-openpulse-ingest-rss-prod` | `/api/ingest/rss` | `15,45 * * * *` | 600 s |
| `job-openpulse-ingest-scrapers-prod` | `/api/ingest/scrapers` | `20 */6 * * *` | 600 s |
| `job-openpulse-ingest-youtube-prod` | four YouTube shards in sequence | `0 13 * * *` | 1800 s |

Schedules match the scheduler timers they replace. Exit code 1 when any route returns an
outcome outside success, warning or a ledger skip, so a failed execution shows in the
Container Apps execution history and in `ContainerAppConsoleLogs`.

Retries: the job sets `replicaRetryLimit: 0` and the worker makes one attempt per route.
The route's execution ledger owns retries; the next scheduled window is the retry. A
replica retry would advance source failure streaks twice for one window.

## Data path and identity
The job reaches data the same way the backend does: the Data API URL with the service role
key, Upstash and the Azure data cache. Identity `id-openpulse-ingest-prod` holds AcrPull on
the registry and Key Vault Secrets User on exactly five secrets: `CRON-SECRET`,
`openpulse-api-service-role-key`, `AZURE-DATA-CACHE-PASSWORD`,
`backend-upstash-redis-rest-token` and `backend-youtube-api-key`. The last two are plain
backend settings today; the `secrets` stage copies them into Key Vault without showing them.
Non-secret settings are read from the backend at deploy time.

The jobs share `cae-openpulse-backup-prod`, which sits in the database VNet. `plan` prints
the Data API access rules and the Redis resource so a blocked path is seen before deploy.

## Image
`azure/ingest/Dockerfile` on `node:22.16.0-bookworm-slim`, non-root, built from a staged
context (`stage-context.sh` copies only tracked worker, route, lib and type files, never
`.env*`, tests or docs). The build fails if the worker or any of the three routes cannot be
imported. The runner pins the pushed image by digest.

## Rollout
1. `plan` (reads only), `secrets`, `image`, `deploy` (jobs MANUAL).
2. `run rss`, `run scrapers`, `run youtube`: one real execution each. If a timer already
   served the window, the ledger answers `skipped_completed`; run again in a fresh window.
3. `enable`: schedules on. Timers and jobs now race per window; the ledger lets exactly
   one do the work, so nothing is ingested twice.
4. Parity: compare a day of `scheduler_run` outcomes and article counts from both callers.
5. `cutover`: timers off, restart, trigger sync, confirm the function list.
6. `rollback` at any point: timers on, jobs MANUAL.

## Cost
Consumption pricing, 1 vCPU and 2 GiB per replica. RSS dominates: 48 runs a day at up to
about 300 s is at most 14,400 vCPU-seconds a day. Using public pay-as-you-go rates of about
USD 0.000024 per vCPU-second and USD 0.000003 per GiB-second, that is at most about USD 0.43
a day before the monthly free grant; scrapers and YouTube add a few cents. Real run lengths
are shorter, so the jobs will cost well under USD 1 a day. Container Apps on its own will
not reach the Milestone 3 threshold at today's ingestion volume; the value here is
isolation, and the measured cost decides any later sizing change.

The App Service plan bills a fixed hourly price, so moving work off it does not lower its
cost.
