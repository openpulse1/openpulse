# Native backend hosting

The frontend remains on Vercel. A standalone Next.js server on the Linux B2
App Service plan executes API routes. Azure Functions calls that origin directly
for scheduled work. The database and existing authentication remain unchanged.

## Build and deploy

Use the reviewed, isolated release checkout. Supply the existing public build
settings in a private, ignored environment file. Runtime credentials belong in
App Service settings, never in the archive.

```bash
CIRCLE_NODE_TOTAL=2 OPENPULSE_AZURE_BACKEND=true npm run build -- --webpack
python3 azure/backend/package.py "$PWD" /tmp/openpulse-backend-release.zip
az webapp deploy --resource-group rg-openpulse-scheduler-prod \
  --name app-openpulse-backend-prod --src-path /tmp/openpulse-backend-release.zip \
  --type zip --output none
```

The archive must be new and outside the checkout. It contains the traced server,
runtime dependencies, static files and public assets. It refuses environment
files. Startup is `node server.js`; Node 22, HTTPS, TLS 1.2 and Always On are
required. The plan is paid B2, with one instance and no automatic scale increase.

`native-backend.json` records the plan, app and server-error alert. Apply it
incrementally. It intentionally contains no secret app settings. Keep existing
runtime settings when updating infrastructure. Console/platform diagnostics go
to the existing Log Analytics workspace, which retains its daily ingestion cap.

## Activation sequence

1. Verify the deployed native origin, runtime header, public status data and
   protected-route denials. Compare production data freshness with the existing
   app. A running App Service resource alone is insufficient.
2. Compare the scheduler and native backend cron-secret fingerprints privately.
   Keep the scheduler's Key Vault reference. Never log either credential.
3. Test native workload responses and inspect completion rows. A 202 from the
   Functions admin endpoint is only an acknowledgement. A held lease is not a
   completed workload. Partial-source failures remain visible in telemetry.
4. Deploy the reviewed scheduler revision with new timer flags false. Enable
   monitoring, then each timer after its native route passes. Weekly briefs keep
   per-client progress; YouTube partitions the channel set into four daily jobs.
5. Set the same private `OPENPULSE_PROXY_SECRET` on both hosts. Configure
   `OPENPULSE_BACKEND_URL` on the frontend only, then rebuild/deploy the frontend.
   The URL is build-time rewrite configuration. All `/api/*` requests are
   forwarded before local route resolution; frontend rendering stays local.
6. Verify signed-in API behavior, tenant restrictions and streaming through the
   actual frontend. Verify the private proxy secret is absent from responses.
   Remove Vercel cron entries only after replacement schedules are verified.

## Authentication and execution bounds

The native server preserves the original request URL through middleware so TLS
termination does not turn a same-route authentication rewrite into an external
request to the internal listener. The frontend keeps its default URL handling.

Machine routes retain the cron-secret check before all effects. Clerk protection
remains fail closed on both hosts. The frontend replaces caller-supplied private
proxy headers while preserving cookies and authorization. The backend accepts a
forwarded rate-limit IP only with the private proxy credential; direct requests
cannot choose a rate-limit identity using forwarding headers.

Scheduled routes stop admitting work before 200 seconds and reserve time for
completion below the Azure HTTP front-end limit. Database requests have a
15-second ceiling and share the remaining job budget. Durable guards reject
completed or held windows before expensive work. Degraded serviced ingestion
is recorded without replay; unfinished resumable work remains retryable.

## Rollback

Preserve the former deployment and environment values before cutover. Remove
`OPENPULSE_BACKEND_URL` and deploy the prior frontend configuration to restore
local API execution, or promote the retained former deployment. Disable only
an affected Azure timer if its workload fails; restore its previous scheduler
coverage when appropriate. Keep execution ledgers and production data intact.
The backend can be redeployed from a retained, verified prior archive. Never
re-ingest documents or remove ledger rows as a hosting recovery step.

AWS model authentication is a separate integration. No copied, expiring AWS
session is used to operate this Azure hosting package.

## Disposable data cache

`DATA_CACHE_PROVIDER=azure` selects Azure Managed Redis for scraper deduplication
and YouTube handle resolution. Configure `AZURE_REDIS_HOST` with the managed
Redis hostname and `AZURE_REDIS_PASSWORD` with a Key Vault reference to
`AZURE-DATA-CACHE-PASSWORD`. Grant the backend identity Secrets User on that
secret only. The client uses TLS on port 10000 and a three-second command bound.
Credentials are runtime settings and must never enter the release archive.

These settings describe the client contract, not the current deployment's
resource name, region, SKU or availability configuration. Verify those deployment
facts separately before an infrastructure change. Admission limits, execution
guards and comment deduplication retain their existing store;
this cache contains disposable data with explicit expiry. Restore
`DATA_CACHE_PROVIDER=upstash` to revert these two cache consumers without changing
the primary database. Retain the prior backend archive for code rollback.
