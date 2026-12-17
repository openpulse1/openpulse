# OpenPulse scheduler (Azure)

Scheduled jobs call existing OpenPulse HTTP routes. An independently opt-in
document worker consumes reviewed extraction jobs from Service Bus and retains
OCR results in private Blob Storage. It does not ingest knowledge chunks or
produce embeddings. See [the service rollout](../README.md) for activation gates.

## Function

`rssCanary` — timer trigger. The name is load-bearing: the app setting
`AzureWebJobs.rssCanary.Disabled=true` is keyed to it and is what keeps this
harmless until deliberately enabled.

Schedule: NCRONTAB, six fields, seconds first. Production default
`0 15,45 * * * *` — every 30 minutes at :15 and :45, offset from the GitHub RSS
schedule at :00/:30 so the two interleave rather than collide during the
transition. Override with the `RSS_SCHEDULE` app setting; no code change needed.

## Configuration

| Setting | Purpose |
| --- | --- |
| `APP_BASE_URL` | OpenPulse origin, e.g. `https://app.openpulse.co.za` |
| `CRON_SECRET` | Resolved by the host from a Key Vault reference. Never a literal. |
| `RSS_SCHEDULE` | Optional NCRONTAB override |
| `AzureWebJobs.rssCanary.Disabled` | `true` keeps the timer inert |
| `AzureWebJobsStorage__blobServiceUri` | Identity-based host storage; no account key |

`local.settings.json` is git-ignored and `.funcignore`-excluded. Only
`local.settings.json.example` is tracked, and it carries a placeholder.

## Manually invoking while the timer is disabled

A disabled function can still be run through the **admin endpoint** with the
app's **master key** — this is the documented mechanism, not a workaround:

```
POST https://<app>.azurewebsites.net/admin/functions/rssCanary
x-functions-key: <master key>
Content-Type: application/json

{}
```

The body must be a JSON object; send `{}` when passing no trigger input. A
successful call returns **HTTP 202 Accepted** — the response is an
acknowledgement, so the outcome is read from Application Insights, not the
reply.

The master key grants elevated permissions over the whole function app. Do not
share it, do not put it in a repository or a command line, and only ever send it
to an HTTPS endpoint.

Source: [Manually run a non HTTP-triggered function](https://learn.microsoft.com/en-us/azure/azure-functions/functions-manually-run-non-http),
[How to disable functions](https://learn.microsoft.com/en-us/azure/azure-functions/disable-function).

## Telemetry

One structured `scheduler_run` event per invocation:
`invocationId`, `callerTag`, `route`, `outcome`, `attempt`, `attempts`,
`durationMs`, `httpStatus`, and `skipReason` when the route reported a duplicate.

Outcomes: `success`, `skipped_lease`, `skipped_completed`, `throttled`,
`auth_failed`, `transport_failed`, `upstream_failed`.

No article content, no headers, no secret, no personal data, and no per-article
URLs — `route` is a constant.

## Retry policy

Two retries, 2s then 8s. Retried: transport faults and 5xx. Never retried:
401/403 (a rejected secret does not become accepted), non-auth 4xx (a client
defect is not fixed by repeating it), and `skipped_lease` / `skipped_completed`
(a duplicate is a correct terminal answer). On 429 the server's `Retry-After`
wins over local backoff; both delta-seconds and HTTP-date forms are handled.

Per-attempt timeout is 310s, deliberately above the route's `maxDuration = 300`
so a healthy slow run is not aborted as a failure.

## Local commands

From the repository root, on Node 22:

```bash
npm ci
cd azure/scheduler
npm ci
npm run typecheck
npm test          # compiles, then node --test
npm run build     # emits dist/ — the deployment artifact
```

The discovery bundle uses shared source and dependencies from the repository
root. For its default-off timer and activation prerequisites, see the
[M3 discovery worker design](../../docs/phase-3/entity-intelligence/m3-function-worker.md).

## Retry budget vs host timeout

These two numbers must be reconciled explicitly. The obvious arithmetic is wrong,
and getting it wrong makes failures invisible rather than loud.

Bounding the run by attempts alone gives

```
3 attempts x 310s per-attempt timeout  = 930s
+ backoff 2s + 8s                      =  10s
                                         940s worst case
```

against a `functionTimeout` that was `00:06:00` (360s). The host would have killed
the invocation 580s into a bad run, mid-retry, before any telemetry was emitted.

Raising `functionTimeout` to cover 940s is the wrong fix. Flex Consumption permits
it — the default is 30 minutes and there is no maximum — but Azure grants a
running invocation only a **10-minute grace period when the platform updates
underneath it**, so any run longer than that can be killed regardless of the
configured timeout. (The 230s Azure Load Balancer limit does *not* apply here: it
constrains HTTP-triggered functions responding to a request. `rssCanary` is a
timer trigger.)

So the budget is enforced in code and sized to fit inside that grace period:

| bound | value | where |
| --- | --- | --- |
| overall deadline | 480s | `DEFAULT_DEADLINE_MS`, enforced in `invoke-route.ts` |
| host timeout | 540s | `host.json` `functionTimeout: "00:09:00"` |
| platform-update grace | 600s | Azure, not configurable |

60s (12.5%) of headroom between the code deadline and the host timeout, and the
host timeout sits inside the platform grace period.

The deadline is enforced two ways, so the bound holds for any combination of
timeout, backoff and attempt count: an attempt is not started when the remaining
budget is below a useful minimum, and each attempt's timeout is capped at the
remaining budget. Both are covered by tests that measure real elapsed time
against a hanging fetch, not a fake clock — a fake clock cannot abort a request
and therefore cannot prove the cap.

**Accepted trade-off.** After one full 310s timeout, a retry gets only the
remainder rather than a fresh 310s. That is the right priority: if the first
attempt hung, the route is still executing server-side holding its 6-minute
lease, so the retry is answered `lease_held` almost immediately. It does not need
300s to find that out.

## Outcomes

`success`, `skipped_lease` and `skipped_completed` are benign — the window is
covered and nobody needs to act. The handler logs them and returns normally.

Everything else marks the invocation **Failed**, so it appears in Application
Insights failure metrics and can raise an alert: `config_missing`, `auth_failed`,
`throttled`, `transport_failed`, `upstream_failed`, and `retry_exhausted`. The
handler structured-logs the full telemetry first, then throws a sanitized error
carrying only the outcome, HTTP status and attempt count — never a response body,
header or secret.

`retry_exhausted` is deliberately **not** a skip. A skip means "another worker has
this window covered". `retry_exhausted` means the window consumed its whole
attempt budget and nobody ran it. Reporting that as benign would turn a permanent
ingestion gap into a silent success.

## Telemetry schema

Every run emits exactly one structured line, `event: "scheduler_run"`, with this
stable schema. Consumers (KQL alerts, dashboards) may rely on these names.

| field | type | meaning |
| --- | --- | --- |
| `event` | string | always `scheduler_run` |
| `invocationId` | string | Functions host invocation id; correlates with Application Insights |
| `callerTag` | string | always `azure`; lets the route's ledger attribute an execution |
| `route` | string | the constant route path — never a per-article URL |
| `outcome` | enum | one of the nine values under **Outcomes** |
| `attempts` | number | requests **actually sent** (not the ceiling) |
| `maxAttempts` | number | the configured ceiling, so `attempts: 3` reads as exhausted or coincidental |
| `durationMs` | number | wall-clock across all attempts including backoff |
| `httpStatus` | number \| null | last HTTP status; `null` if no response was ever received |
| `skipReason` | string | present **only** on a duplicate: `lease_held` or `already_succeeded` |
| `deadlineExceeded` | `true` | present **only** when the overall deadline, not the attempt ceiling, stopped retries |

Deliberately absent, and asserted absent by test: the cron secret, the
`Authorization` header, any response body, and any article content.

## Deployment

Deploy only from a committed, pushed revision. The timer must already be
disabled before the first deploy.

```bash
npm ci                           # from the repository root
cd azure/scheduler
npm ci
npm run build                    # emits dist/
func azure functionapp publish func-openpulse-scheduler-prod --javascript
```

Basic-auth publishing (SCM and FTP) is disabled on this app and on the backend
(security audit, 6 November 2026). `az webapp deploy`, `az functionapp deploy` and
`az functionapp deployment source config-zip` use Microsoft Entra instead. If
`func ... publish` is refused with 401, deploy the same build as a zip:

```bash
npm ci                           # from the repository root
cd azure/scheduler && npm ci && npm run build && npm prune --omit=dev
zip -qr /tmp/openpulse-scheduler.zip host.json package.json dist node_modules
az functionapp deployment source config-zip -g rg-openpulse-scheduler-prod \
  -n func-openpulse-scheduler-prod --src /tmp/openpulse-scheduler.zip
```

Do not re-enable basic auth to deploy unless both Entra routes fail; if it is
re-enabled for a recovery, disable it again straight afterwards.

After deploying, confirm the timer is still disabled and the function registered:

```bash
az functionapp config appsettings list -g rg-openpulse-scheduler-prod \
  -n func-openpulse-scheduler-prod --query "[?name=='AzureWebJobs.rssCanary.Disabled'].value" -o tsv
az functionapp function list -g rg-openpulse-scheduler-prod \
  -n func-openpulse-scheduler-prod --query "[].name" -o tsv
```

`dist/`, `dist-test/`, `node_modules/` and `local.settings.json` are gitignored
and must never be committed.

## Operation

**Enable the timer** (this is what starts real scheduled runs):

```bash
az functionapp config appsettings set -g rg-openpulse-scheduler-prod \
  -n func-openpulse-scheduler-prod --settings AzureWebJobs.rssCanary.Disabled=false
```

**Disable it again** — the first move in any incident:

```bash
az functionapp config appsettings set -g rg-openpulse-scheduler-prod \
  -n func-openpulse-scheduler-prod --settings AzureWebJobs.rssCanary.Disabled=true
```

Disabling the timer is always safe. The ledger makes the route idempotent per
window, and Vercel's daily cron remains as a ledger-protected fallback.

## Alerting

Two alerts, both routed to `ag-openpulse-cost-alerts`.

**Repeated failure within 90 minutes** — fires when the scheduler is running but
not succeeding:

```kql
traces
| where timestamp > ago(90m)
| extend d = parse_json(tostring(customDimensions.prop__event))
| where message has "scheduler_run" or tostring(customDimensions) has "scheduler_run"
| extend outcome = tostring(parse_json(message).outcome)
| where outcome !in ("success", "skipped_lease", "skipped_completed", "warning")
| summarize failures = count()
```

**No successful heartbeat within 90 minutes** — fires when the scheduler has
stopped running at all, which no failure alert can detect:

```kql
traces
| where timestamp > ago(90m)
| extend outcome = tostring(parse_json(message).outcome)
| where outcome in ("success", "skipped_lease", "skipped_completed")
| summarize heartbeats = count()
```

Both alerts are needed. A failure alert alone stays silent when the timer is
accidentally disabled or the host stops firing, which is the failure mode that
loses a whole day of ingestion without anyone noticing.

## Troubleshooting

| symptom | meaning | action |
| --- | --- | --- |
| `outcome: auth_failed` | the route rejected `CRON_SECRET` | compare the Key Vault secret with Vercel's `CRON_SECRET`; never paste either into a log |
| `outcome: retry_exhausted` | the window used its whole attempt budget and **nobody ran the job** | look at the `cron_job_executions` row for that window; this is a real ingestion gap, not a duplicate |
| `outcome: skipped_lease` / `skipped_completed` | another scheduler already served this window | benign — the expected steady state while more than one scheduler is enabled |
| `EXECUTION_COMPLETION_UNCERTAIN` (HTTP 500) | the pass ran but its completion was not recorded | the window may be re-run and articles ingested twice; check the ledger row's `state` and `owner` |
| `outcome: transport_failed` with `deadlineExceeded` | the run hit the 480s budget | the route is slow or hanging; check Vercel function logs |
| `config_missing` | `APP_BASE_URL` or `CRON_SECRET` is unset | the handler throws deliberately so the invocation is marked Failed |
| No telemetry at all | timer disabled, or host not firing | check `AzureWebJobs.rssCanary.Disabled`; this is what the heartbeat alert catches |

Inspect the ledger directly for any window in question:

```sql
select job_key, scheduled_window, state, attempt, owner, error_code,
       started_at, completed_at, lease_expires_at
  from public.cron_job_executions
 where job_key = 'ingest-rss'
 order by scheduled_window desc
 limit 20;
```

## Rollback

Ordered least to most disruptive. Stop at the first that resolves the problem.

1. **Disable the timer** (above). Vercel's daily cron continues as fallback.
2. **Re-enable the GitHub schedule** — restore the `schedule:` block in
   `.github/workflows/pipeline-rss.yml` and push. The ledger prevents duplicate
   passes even with GitHub, Vercel and Azure all enabled at once.
3. **Redeploy a previous package** from an earlier committed revision.
4. **Roll back the database migration** — last resort, and only after the route
   integration is no longer deployed. `20260829011657`'s rollback refuses while
   `origin/main`'s RSS route still imports `lib/cron/execution`, and refuses if
   the ledger holds any row. Dropping the functions under a live caller makes
   that route fail closed.

Rolling back the migration while the guarded route is deployed is the one
sequence that turns a duplicate-execution problem into an outage. Roll the route
integration back first.

## Native backend migration

The application origin becomes the verified native App Service URL during
cutover; timers then bypass the frontend proxy. See
[backend release and recovery](../backend/README.md). New timers default off:
SCRAPERS_TIMER_ENABLED, KEYWORD_TIMER_ENABLED, SENTIMENT_TIMER_ENABLED,
PMG_TIMER_ENABLED, BRIEFS_TIMER_ENABLED and
YOUTUBE_TIMER_ENABLED. Each flag must equal `true` to register its functions.

Schedules remain UTC NCRONTAB. In SAST, keyword runs hourly at :05 and sentiment
at :25; scrapers run every six hours at :20; PMG runs at 16:00,
weekly briefs on Sunday at 23:00. YouTube processes four disjoint shards at
15:00, 15:12, 15:24 and 15:36 instead of repeating the whole channel set hourly.
The shared quota counter remains daily. Every additional route requires explicit
health telemetry and its durable guard; a successful acknowledgement is not
workload acceptance.

The monitoring template has separate failure and missing-completion rules for
each workload. YouTube completion requires all four distinct shard routes.
Weekly-brief absence is checked on Monday after the scheduled Sunday run.
Enable each rule pair alongside the verified timer and retain the former
schedule until replacement coverage passes.

Bluesky collection is retired under the approved source plan. Its timer is not
registered even if the obsolete BLUESKY_TIMER_ENABLED flag is set. Keep the
legacy host-disable setting true and both Bluesky monitoring rules disabled;
historical records are preserved. The planned Social surface is curated Twitter/X.

## Official document collection

`OFFICIAL_DOCUMENTS_TIMER_ENABLED=true` independently registers
`officialDocumentsTimer`, at `0 35 */6 * * *` UTC (02:35, 08:35, 14:35 and
20:35 SAST). It calls the guarded `/api/ingest/official-documents` route.
Deploy the native route before registering the timer. Keep the flag false until
the route passes acquisition and durable-receipt checks, then activate the
existing scraper failure and missing-completion rules in
`../infrastructure/job-monitoring.json` with `officialDocumentsEnabled=true`
and its actual activation timestamp. These two rules cover both routes without
adding monitoring resources. Preserve every unrelated monitoring flag on updates.

The collector checks three recent Government notices index pages and the
commission's public media catalogue, with a bounded queue of pending downloads.
It stores original PDFs and complete physical-page text in a private review
archive. It retains publication dates from the publisher separately from
collection time, versions changed sources without overwriting previous receipts,
and marks unreadable or scanned documents for review. Signed download tokens
remain transient. No collected document is automatically published to the
knowledge corpus, reporting feed or sentiment pipeline.

The source indexes bound coverage: recent notices are not a complete gazette
archive, and a successful commission catalogue fetch does not prove that its
publisher has uploaded every recent announcement. Route details expose queued,
saved, unchanged, failed and extraction-review counts. A manual invocation
verifies the deployed path; it does not establish an unforced timer cadence.

## Private review admission

`entityReviewAdmission` registers only when `ENTITY_REVIEW_ADMISSION_ENABLED`
is exactly `true`. The monitored UTC timer runs at minutes 10, 25, 40 and 55,
three minutes after each scheduled discovery start. It reads only committed
terminal jobs. A late worker finish is picked up on the next tick. No startup
run, manual confirmation or M3 callback is needed for each batch.

The function uses a dedicated TLS connection with certificate verification.
The Data API requires an additional guard privilege, so this job uses direct
PostgreSQL. Allow private connectivity from the scheduler only after approval.
The connection uses database `openpulse` and a dedicated NOINHERIT login
`openpulse_m4_runner`. Grant that login only database connection and permission
to assume `openpulse_m4_admission`. The migration creates the NOLOGIN role
with public schema usage and execute on `public.m4_admit(jsonb,boolean)`
alone. Check effective privileges including PUBLIC grants before activation.
No M3 token, service role or direct table privileges are required.

1. Rehearse and approve the M4 migration, then separately approve its application.
   Provision the dedicated login and its membership separately. Store the credential
   in the scheduler vault as `m4-admission-password`. Grant the app identity
   access to that secret alone. Never put the password in a command or log.
2. Build with `npm ci`, `npm test`, `npm run typecheck` and `npm run build`.
   Deploy the package with registration off after separate approval.
3. Set `M4_ADMISSION_HOST` to the approved PostgreSQL server FQDN and
   `M4_ADMISSION_PASSWORD` to the versionless Key Vault reference for that
   secret. Verify resolution, connectivity, the discovery timer and storage room.
4. From the repository root run `bash azure/scheduler/admission-enable.sh plan`.
   With separate approvals use `apply` for the flag, restart and trigger sync.
   Verify both timers. Disable by setting the flag false and repeating restart
   and trigger sync under approval. Leave discovery enabled.
5. Verify the next `scheduler_run` for route `entityReviewAdmission`.
   Inspect outcome, jobs, groupsAdded, overflow occurrences and durationMs.
   Failures log no payloads or driver messages. A failed transaction rolls back.
   The next tick retries unseen jobs. After an uncertain commit the admission
   ledger prevents double counting. For manual recovery use the
   [M4 commands](../../docs/phase-3/entity-intelligence/m4-review.md).

The scheduler processes up to 100 saved or parked jobs per run and compacts
expired lookup pairs even when idle. Registry rechecks remain manual.
