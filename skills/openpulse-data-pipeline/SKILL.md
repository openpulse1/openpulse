---
name: openpulse-data-pipeline
description: Investigate or implement OpenPulse ingestion (RSS, scrapers, official documents, PMG, YouTube metadata), classification, sentiment, narrative jobs and feed reliability. Use openpulse-party-statements for party-owned sources, openpulse-document-release for knowledge chunks and openpulse-cron-admin-security for job authorization.
---

# Data Pipeline

Read current code and schema first; roadmap direction is not deployed state.
Bluesky is retired (deprecated and its alerts deleted); Twitter/X arrives in Phase 3.5.

## Flow and what to verify
1. Trace fetch → parse → normalise → deduplicate → store → classify → consume.
   Reproduce with frozen payloads before any network call or backfill.
2. RSS and scraper articles: normalise the URL identity and deduplicate within the batch
   and against stored `url_hash` before classification; existing-hash lookups in batches
   of ≤200 (a scraper page once carried 1,000+). Other sources keep their own native
   identity and idempotency rules; a known URL does not mean a document refresh is skipped.
3. Feed health uses `rss_feeds.error_count` and `last_fetched_at`. The atomic
   `record_feed_fetch_failure` transition increments `error_count` only for failures the
   breaker policy selects; successful fetches update `last_fetched_at`. Internal/database
   faults and suppressed systemic failures never penalise a publisher; certificate-chain
   failures classify as `TLS_FAILURE`; quarantine is handled separately
   (`lib/ingestion/feed-health.ts`).
4. Preserve source URL, publication vs ingestion time, content hash, native IDs and
   provenance; inspect missing or truncated text explicitly.
5. Classification: trace the actual caller first. RSS persistence applies deterministic
   keyword fields at insert (`lib/ai/keyword-classifier.ts`, matched confidence 0.30) and
   records unmatched states. Sentiment is AFINN plus the SA lexicon (`lib/ai/sentiment.ts`
   via `lib/ai/llm-processor.ts`, no model call). The paid DeepSeek classifier
   (`classifyWithLLM`, `lib/ai/classifier.ts`) runs only in `app/api/backfill/classify` for
   articles with no keyword match but a context match. `entity_mentions` is the JSONB
   array-of-objects contract; validate it at boundaries, older rows may not conform.
6. Keep source classes distinct: party publicity never enters third-party sentiment or
   narrative-shift computation. Curated social interactions are observations, not
   alliances or public sentiment.
7. Test pagination, overlap, duplicates, malformed dates, empty feeds, timeouts, quotas
   and retry bounds; resumption must be idempotent.

## Running jobs
Jobs run from the Azure scheduler (`func-openpulse-scheduler-prod`), which calls
authenticated backend routes with the cron secret. Check the function's registration,
disable flag, trigger state and last scheduled outcome; only a newly enabled or redeployed
function that is missing needs the restart plus `syncfunctiontriggers` recovery. Entity discovery jobs stay paused until Phase 3.7
milestone 3. Every loop that writes must be bounded (the unbounded discovery scanner once
wrote 2.5 million rows and filled the old database).

Schedules, production backfills and paid calls need applicable authorization. Report
fetched, accepted, rejected, duplicated and unchanged counts with denominators; local
fixtures do not establish live feed health.
