# OpenPulse Pipeline — GitHub Actions

All pipeline workflows are manual recovery tools. They have no automatic schedules.
This configuration takes effect when released to the default branch.

## Scheduler ownership

| Workload | Automatic scheduler | Schedule (SAST) |
|---|---|---|
| RSS | Azure; Vercel daily backup retained | Azure every 30 minutes |
| Narrative detection | Azure | Every two hours at :10 |
| Alert evaluation | Azure | Every two hours at :40 |
| Daily snapshots | Azure | Daily at 23:55 |
| Document extraction | Azure Service Bus trigger | Reviewed queued jobs only |
| Government scrapers | Vercel | Daily at 12:00 |
| YouTube ingest | Vercel | Daily at 15:00 |
| Keyword classification | Vercel | Daily at 09:00 |
| Sentiment processing | Vercel | Daily at 10:00 |
| Bluesky ingest | Vercel | Daily at 11:00 |
| Parliamentary ingest | Vercel | Daily at 16:00 |
| Weekly PDF briefs | Vercel | Sunday at 23:00 |

Retiring the GitHub scrapers and YouTube schedules reduces those workloads from
four runs per day to the existing daily Vercel schedules. Moving that frequency
to Azure remains follow-up work; those workloads are not yet Azure-owned.
The GitHub scrape/YouTube chains also ran classification and sentiment after
ingestion. Their independent daily Vercel schedules remain.

## Manual recovery

Every workflow retains workflow_dispatch. In the Actions tab, select the workflow
and choose Run workflow. Do not dispatch a duplicate production job without
checking its current execution state.

Required repository secrets: CRON_SECRET and APP_BASE_URL (the deployed app URL).
Never include secret values in workflow files or logs.
