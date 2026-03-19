# OpenPulse Pipeline — GitHub Actions

These workflows run the OpenPulse intelligence pipeline automatically.

## Required GitHub Secrets

Go to: Settings → Secrets and variables → Actions → New repository secret

| Secret | Value |
|---|---|
| CRON_SECRET | Your CRON_SECRET from .env.local |
| VERCEL_URL | https://openpulse-liart.vercel.app |

## Schedule

| Workflow | Schedule |
|---|---|
| RSS Ingest | Every 30 minutes |
| Bluesky Ingest | Every 15 minutes |
| Government Scrapers | Daily at 08:00 SAST |
| Narrative Detection | Every 2 hours |
| Alert Evaluation | Every 2 hours |
| Weekly PDF Briefs | Sunday at 23:00 SAST |
| Keep Alive | 1st of every month |

## Manual Trigger

Every workflow has workflow_dispatch enabled.
Go to Actions tab → select workflow → Run workflow.
