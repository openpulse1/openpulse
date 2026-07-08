# Schema Skill

**Purpose:** The database contracts every OpenPulse change must respect — entity-agnostic design, per-entity JSONB sentiment, and the real table/column names.

## When to apply
- Writing any query against `articles`, `entities`, `sentiment_scores`, or `knowledge_chunks`
- Creating or reviewing a migration
- Adding fields to ingestion or classification output

## Golden rules
1. `entity_mentions` is always a JSONB array of objects. Never a uuid array. Never a single score per article.
2. Entities are generic: `political_party | company | person | industry`. No party-specific logic anywhere.
3. Sentiment range −1.0 to 1.0; confidence 0 to 1, capped by content type (see ai-pipeline.md).

## Correct entity_mentions structure
```json
[
  {"entity_id": "uuid-here", "sentiment_score": 0.72, "confidence": 0.85},
  {"entity_id": "uuid-here", "sentiment_score": -0.45, "confidence": 0.91}
]
```
Query it with the JSONB containment filter used in `lib/ai/agent-context.ts`:
`.filter('entity_mentions', 'cs', JSON.stringify([{ entity_id }]))`.

## Key tables and the columns code actually reads
- **articles** — `entity_mentions` (jsonb), `classifier_stage`, `classifier_confidence`,
  `retry_count`, `last_retry_at`, `processing_error`, `dominant_themes`, `issue_categories`,
  `platform` (`'youtube'`, `'bluesky'` legacy), `metadata` (jsonb), `url_hash`,
  `province_tags text[]`, `municipality_tags text[]` (both default `'{}'`, GIN indexed),
  `source_feed_id → rss_feeds`.
- **entities** — `name`, `slug`, `type`, `keywords` (array — drives Stage 1 capture),
  `metadata.aliases`, `metadata.description`, `active`.
- **sentiment_scores** — daily aggregates per `entity_id` + `source` + `period_start`:
  `avg_sentiment`, `avg_confidence`, `min/max_sentiment`, `sample_count`, `weight`.
  Maintained by `updateSentimentScores()` in `lib/ai/llm-processor.ts` (running average).
- **knowledge_chunks** — RAG store (replaced legacy `knowledge_base`): `content`,
  `source_title`, `title`, `document_type`, `chunk_index`, `topic_tags text[]`,
  `province_tags text[]`, `fts tsvector`, `embedding vector(1536)`,
  `classification_status` (rows with `'rejected'` are excluded from retrieval).
- **narrative_shifts** — `entity_id`, `shift_type`, `magnitude`, `narrative_tag`,
  `source_count`, `detected_at`, `is_active`.
- **alerts** (rules, per client) and **alert_events** (`condition_type`, `actual_value`,
  `threshold_value`, `triggered_at`).
- **clients** — `clerk_user_id`, `status` (`pending`/`approved`/`active`), `is_active`
  (legacy fallback when `status` is absent), `plan`, `entity_limit`.
- **geo_provinces / geo_districts / geo_municipalities** — PostGIS boundary foundation
  (`supabase/migrations/20260515183931_geography_boundary_foundation.sql`).

## classifier_stage values (all four)
- `unprocessed` — just ingested
- `keyword` — Stage 1 done, awaiting sentiment
- `llm` — fully processed
- `failed` — terminal; `retry_count` reached 3 (`MAX_RETRIES` in `lib/ai/llm-processor.ts`)

## Entity keywords
Keywords determine capture coverage. Always include: full name, common abbreviation,
leader names, common nicknames. More keywords = more coverage.

## Common mistakes
- Using legacy `knowledge_base` column names on `knowledge_chunks`: `chunk_text`, `source`,
  `document_name`, `source_type`, `section` **do not exist** there. The mapping lives in the
  `row*` helpers in `lib/knowledge/search.ts` (`content`, `source_title`, `title`,
  `document_type`).
- Treating `province_tags = '{}'` as "no provinces mentioned" — it is also the
  "not yet tagged" sentinel (see geo-tagging.md).
- Adding a table without RLS + service-role policy (see supabase-migrations.md).
- Storing sentiment on the article row instead of inside `entity_mentions`.
