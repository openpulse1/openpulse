# OpenPulse Pipeline — GitHub Actions

GitHub Actions is now the frequent scheduler for OpenPulse after the Vercel Hobby downgrade. Vercel cron remains backup/daily only.

## Required GitHub Secrets

Go to: Settings → Secrets and variables → Actions → New repository secret

| Secret | Value |
|---|---|
| CRON_SECRET | Your CRON_SECRET from .env.local |
| APP_BASE_URL | Your deployed app URL, for example https://app.openpulse.co.za |

## Schedule

| Workflow | Schedule |
|---|---|
| RSS Ingest | Every 30 minutes |
| YouTube Ingest | Every 6 hours |
| Government Scrapers | Every 6 hours, offset from YouTube |
| Narrative Detection | Every 2 hours |
| Alert Evaluation | Every 2 hours, offset after narrative detection |
| Weekly PDF Briefs | Sunday at 23:00 SAST |
| Daily Snapshots | Daily at 23:55 SAST |
| Bluesky Ingest | Manual-only for now |

## Manual Trigger

Every workflow has workflow_dispatch enabled.
Go to Actions tab → select workflow → Run workflow.
