---
name: openpulse-schema-and-geography
description: OpenPulse data contracts and real table/column names (articles, entities, sentiment, knowledge chunks, registers) plus geographic tagging (provinces, municipalities, wards). Use when writing queries, adding fields, reviewing migrations or touching province/municipality tags.
---

# Schema and geography

Production is Azure Postgres through the Data API; migrations follow openpulse-db-change.
Entity types (`public.entity_type`): political_party, company, person, industry,
institution, context (matter is added by Phase 3.7).
Knowledge chunks also carry provenance and enrichment: `canonical_source_id`,
`source_provenance`, `enrichment_provenance`, `ingestion_batch_id`, `ingestion_version`,
`content_hash`, `page_start`/`page_end` (see openpulse-document-release).
Entity registers, authority bindings, evidence connections and publication receipts belong
to Phase 3.7 (openpulse-entity-intelligence).

## Golden rules
1. `entity_mentions` is always a JSONB array of objects. Never a uuid array. Never a single score per article.
2. Entities are generic: `political_party | company | person | industry`. No party-specific logic anywhere.
3. Sentiment range −1.0 to 1.0; confidence 0 to 1, capped by content type (see openpulse-pulse-internals).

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
  "not yet tagged" sentinel (see Geography below).
- Adding a table without RLS + service-role policy (see openpulse-db-change).
- Storing sentiment on the article row instead of inside `entity_mentions`.

# Geography

### The tagger — `tagProvinces()` in `lib/geo/tagger.ts`
Pure, dependency-free gazetteer matcher:
- Input: article `title + ' ' + content` concatenated.
- Output: deduplicated **snake_case province codes**; `[]` on any error — it never throws.
- Matching: one precompiled word-boundary, case-insensitive regex per alias
  (`\b<escaped alias>\b`, `i` flag), longest aliases evaluated first.

The nine codes: `eastern_cape`, `free_state`, `gauteng`, `kwazulu_natal`, `limpopo`,
`mpumalanga`, `northern_cape`, `north_west`, `western_cape`.

`PROVINCE_ALIASES` maps each code to province names plus major cities/metros
(e.g. `gauteng` ← Joburg, Johannesburg, Pretoria, Ekurhuleni, Tshwane;
`kwazulu_natal` ← KZN, Durban, eThekwini).

### Storage
Migration `supabase/migrations/20260707000001_add_geo_tags_to_articles.sql`:
`articles.province_tags text[]` and `articles.municipality_tags text[]`, both
`DEFAULT '{}'`, both GIN-indexed. `municipality_tags` exists for Phase B compatibility
but nothing writes it yet.

### Backfill endpoint pattern
`POST /api/admin/backfill-geo-tags` (`app/api/admin/backfill-geo-tags/route.ts`):
- Protected by `verifyCronSecret` (Bearer `CRON_SECRET` or `x-cron-secret` header).
- Processes one batch of 100 (`BATCH_SIZE`) per call using `.eq('province_tags', '{}')`
  as the untagged sentinel; the caller re-invokes until done.
- Returns `{ processed, tagged, remaining }`.

**Known limitation:** `'{}'` means both "not yet tagged" and "tagged, zero matches" —
articles with no province mention are re-scanned every run, so `remaining` never
reaches 0. If this becomes costly, add a `geo_tagged_at` timestamp column rather than
overloading the sentinel.

### Retrieval integration
`buildAgentContext` in `lib/ai/agent-context.ts` calls `tagProvinces(userQuery)` and,
when non-empty, filters article retrieval with the PostgREST array-overlap operator:
`.filter('province_tags', 'ov', '{kwazulu_natal}')` — note the braces format. Thin
results (<5) are topped up with general articles, province matches kept on top.

### Phase B — municipality tagging (when you build it)
- Separate function (e.g. `tagMunicipalities()`), same pure/never-throw contract,
  writing `municipality_tags`. Do NOT overload `tagProvinces`.
- **An alias map is mandatory.** SA municipality names collide with everyday words and
  person names far more than provinces do (Midvaal vs "George", "Victor Khanye",
  "Blue Crane Route"). Each entry needs: canonical code, official name, common names,
  and a disambiguation rule (e.g. require a co-occurring province match before accepting
  an ambiguous alias).
- Source canonical names/codes from the MDB boundary data already in
  `geo_municipalities` (`supabase/migrations/20260515183931_geography_boundary_foundation.sql`).

### Common mistakes
- Adding an ambiguous alias without a word-boundary check or co-occurrence guard —
  "George" (Western Cape) is already the riskiest entry in the province map; treat it
  as the cautionary example.
- Regex-escaping forgotten on new aliases containing punctuation — use the existing
  `escapeRegExp` helper.
- Querying `province_tags` with `cs` (contains) when you mean `ov` (overlaps any).
- Writing display names ("KwaZulu-Natal") into the column instead of snake_case codes.
- Making the tagger async or throwy — ingestion depends on it being sync and safe.
