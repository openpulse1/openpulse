# OpenPulse Spatial Intelligence Readiness Audit

Date: 2026-05-13

## Executive Summary

OpenPulse already has the right raw ingredients for a spatial political intelligence system: articles, entities, entity mentions, sentiment, narratives, alerts, watchlists, YouTube/RSS/Bluesky ingestion, source metadata, knowledge base context, Signal Inbox, and PULSE. The current product is still primarily entity-time-source intelligence. Geography is visible in keywords and the IEC page, but it is not yet normalized into first-class province, municipality, ward, voting district, voting station, or event-location records.

The most important readiness finding is that PostGIS is already enabled in the initial migration, but no spatial tables, geometry/geography columns, or spatial indexes are currently present. That means the database is technically ready for a spatial layer, but OpenPulse has not yet built the geographic intelligence model.

The IEC surface is not API-backed yet. The current IEC page is mostly hardcoded and article-derived: it has static party/province/election facts, party sentiment from existing entity sentiment tables, and IEC-related articles from the articles table. There is an IEC scraper config for IEC news pages, but no IEC API client, no IEC GIS adapter, no raw cache, no rate limiter, no sync log, and no normalized IEC storage.

The next strategic phase should not be a frontend map. The next phase should be the spatial foundation: source authority metadata, IEC adapter skeleton, safe IEC cache/sync logs, geographic reference tables, deterministic geographic normalization, and political event normalization. The map should come only after OpenPulse can answer what happened, where it happened, who it affects, how confident the system is, and which evidence supports the answer.

## Files Inspected

- `supabase/migrations`
- `app/dashboard/iec/page.tsx`
- `app/api/dashboard/iec/route.ts`
- `app/api/dashboard/iec-articles/route.ts`
- `app/api/ingest/rss/route.ts`
- `app/api/ingest/youtube/route.ts`
- `app/api/ingest/bluesky/route.ts`
- `app/api/ingest/scrapers/route.ts`
- `lib/ingestion/rss.ts`
- `lib/ingestion/bluesky.ts`
- `lib/youtube/process-channel.ts`
- `lib/youtube/channels.ts`
- `lib/scrapers/base-scraper.ts`
- `lib/ai/narrative-shift.ts`
- `lib/ai/cooccurrence.ts`
- `lib/ai/agent-context.ts`
- `lib/ai/keyword-classifier.ts`
- `lib/supabase/server.ts`
- `lib/auth/get-client.ts`
- `types/index.ts`
- `app/dashboard/page.tsx`
- `app/dashboard/signals/page.tsx`
- `app/api/dashboard/signals/route.ts`
- `app/api/dashboard/emerging-signals/route.ts`
- `app/api/dashboard/narratives/route.ts`
- `app/api/dashboard/narrative-articles/route.ts`
- `app/api/dashboard/articles/route.ts`
- `app/api/dashboard/status/route.ts`
- `components/dashboard/Sidebar.tsx`
- `components/dashboard/TopBar.tsx`

## Current State

OpenPulse currently works as a political signal system built around these flows:

1. Signal ingestion: RSS, YouTube, Bluesky, and scraper routes populate `articles` and `social_posts`.
2. Entity matching: keyword classification writes `entity_mentions` into records.
3. Sentiment: deterministic sentiment scores feed `sentiment_scores`, entity snapshots, and alert/narrative logic.
4. Watchlists: `client_watchlist` scopes monitored entities per authenticated client.
5. Narratives: deterministic shifts are stored in `narrative_shifts`, with evidence via `sample_article_ids` and entity-linked article fallback.
6. Alerts and signals: `alerts`, `alert_events`, Signal Inbox, and dashboard signals combine alerts, narratives, high-signal evidence, emerging entities, and YouTube signals.
7. PULSE: agent context loads current articles, watchlist, entity registry matches, historical fallback, alerts, narratives, knowledge base, and pinned article/YouTube context.

This is a credible foundation for political intelligence, but not yet spatial intelligence. Geography is present as unstructured text in titles, content, keywords, source names, and hardcoded IEC page data.

## Current Schema Audit

### Tables That Can Support Spatial Intelligence

`articles`

- Exists with `url`, `title`, `content`, `summary`, `published_at`, `created_at`, `source_name`, `source_tier`, `platform`, `entity_mentions`, `dominant_themes`, `issue_categories`, `metadata`, and classifier fields.
- Useful for spatial intelligence as the raw evidence layer.
- Missing normalized location references, event references, source authority level, source attribution policy, jurisdiction, and spatial confidence.
- Later support should be added through join tables or metadata first, not by turning `articles` into a geography table.

`entities`

- Exists with `name`, `slug`, `type`, `keywords`, `metadata`, and `active`.
- Useful for linking parties, people, institutions, and possibly geography-adjacent actors.
- Missing explicit geographic operating areas, home province, municipality links, and IEC identifiers.
- Should not be modified yet except by future metadata additions or join tables once the geographic reference model is stable.

`client_watchlist`

- Exists with `client_id`, `entity_id`, uniqueness, and RLS.
- Supports client-specific monitoring.
- Missing location watchlists. Future spatial watchlists should be separate, for example `client_geo_watchlist`, rather than overloading entity watchlists.

`sentiment_scores`

- Exists per entity, source, and time bucket.
- Useful for temporal intelligence.
- Missing geographic granularity. Future spatial sentiment should probably be separate, for example `geo_sentiment_scores`, keyed by `geo_type`, `geo_id`, entity, source, and time window.

`narrative_shifts`

- Exists with `entity_id`, `detected_at`, `shift_type`, `magnitude`, `baseline_score`, `current_score`, `narrative_tag`, `source_count`, `sample_article_ids`, `is_active`, `resolved_at`, and `metadata`.
- Useful as an entity-time narrative layer.
- Missing geographic scope, propagation history, location confidence, and source cluster detail.
- Should remain untouched during the initial spatial schema work. Add location joins later.

`narrative_history`

- Exists with `entity_id`, `narrative_tag`, first/last seen, total mentions, peak magnitude, and metadata.
- Useful as long-term narrative memory.
- Missing geography, propagation path, and source geography.

`alerts` and `alert_events`

- Existing alert rules are client/entity/time based.
- Alert events include alert, entity, condition, threshold, actual value, article count, triggered time, and delivery status.
- Missing event/location references and spatial alert scopes.
- Should not be modified in the first spatial phase except to optionally link future `political_events` or `geo_*` signals later.

`entity_cooccurrences` and `entity_relationship_summary`

- Exist for relationship intelligence.
- Useful for later location-aware co-occurrence if linked to articles/events.
- Missing geographic co-occurrence by ward/municipality/province.

`knowledge_base`

- Exists with document name/type/chunks, source fields, metadata, embedding, and vector search.
- Useful for legal, IEC, manifesto, and policy context.
- Missing source authority, license, geography scope, and document jurisdiction fields.

`rss_feeds`

- Exists with feed source tier and later `credibility_tier`, `political_lean`, and `source_weight`.
- This is the strongest existing source authority seed.
- Missing normalized source authority levels, source type, licensing terms, attribution text, official/non-official distinction, and jurisdiction.

`social_posts`

- Exists with author fields, engagement metrics, entity mentions, and `posted_at`.
- Useful for social signal capture.
- Missing reliable geographic origin and spatial confidence. The Bluesky ingestion code contains SA geographic/language filters but does not normalize location.

`youtube_videos`

- Exists in the initial schema, but current YouTube ingestion stores videos into `articles` with `platform = 'youtube'`.
- The table should not be expanded now unless the product decides to restore separate YouTube video storage.

`entity_daily_snapshots`

- Exists with entity, date, sentiment, article count, and active narrative count.
- Useful temporal memory.
- Missing location dimension.

### Tables Missing For Spatial Intelligence

- Geographic reference tables for provinces, districts, municipalities, wards, voting districts, voting stations, and boundaries.
- Raw IEC cache tables.
- IEC sync logs.
- Source authority profile table.
- Political event normalization tables.
- Event-entity and event-location join tables.
- Article-location or evidence-location join tables.
- Spatial narrative propagation tables.
- Geographic sentiment/volume aggregates.

### Tables To Avoid Modifying Initially

- `articles`: keep it as evidence/source records. Add joins around it.
- `entities`: keep it as the actor registry. Add geo/entity join tables later.
- `client_watchlist`: keep it as entity watchlist. Add separate geographic watchlist later.
- `narrative_shifts`: keep current narrative UI/API stable. Add narrative-location joins later.
- `alerts` and `alert_events`: keep alert behavior stable. Add event/location linkage later.

## PostGIS Readiness

### Findings

- `CREATE EXTENSION IF NOT EXISTS "postgis";` exists in `supabase/migrations/20260306150813_initial_schema.sql`.
- No migration currently creates a `geometry` or `geography` column.
- No migration currently creates a GiST/SP-GiST spatial index.
- No spatial SRID convention is established.
- No geographic reference table exists.

### Readiness Verdict

PostGIS is technically enabled, but unused. The database can support spatial intelligence later, but OpenPulse still needs a disciplined geographic schema and versioning model.

### Future Migration Pattern

Do not enable or alter PostGIS in this audit. Later, a safe migration should:

- Confirm `CREATE EXTENSION IF NOT EXISTS postgis`.
- Use SRID 4326 as the standard for IEC and South African administrative geography.
- Store polygon boundaries as `geometry(MultiPolygon, 4326)` where polygon precision matters.
- Store voting station points as `geography(Point, 4326)` or `geometry(Point, 4326)` depending on query patterns.
- Create GiST indexes on geometry/geography columns.
- Include source, source_url, source_version, boundary_year, valid_from, valid_to, imported_at, and checksum/hash fields.

## IEC Readiness Audit

### Current IEC Page

`app/dashboard/iec/page.tsx`:

- Client component.
- Fetches `/api/dashboard/iec`.
- Shows party sentiment matrix, seven-day sentiment chart, and regional sentiment.
- Imports `SAProvinceMap`.
- Uses hardcoded `provinceData` for regional sentiment. The map is visual/static and not backed by normalized geography.

### Current IEC API

`app/api/dashboard/iec/route.ts`:

- Uses hardcoded `PARTY_CONFIG`, `ELECTION_DATES`, and `PROVINCES`.
- Computes party sentiment and article count from `entities`, `sentiment_scores`, `entity_daily_snapshots`, and `articles`.
- Fetches IEC/election articles from `articles`.
- Does not call an IEC API.
- Does not use IEC GIS endpoints.
- Does not cache IEC responses.
- Does not store IEC sync logs.

`app/api/dashboard/iec-articles/route.ts`:

- Filters recent `articles` for IEC/election keywords, party terms, and province terms.
- Article-derived only.
- No normalized IEC data.

`app/api/ingest/scrapers/route.ts`:

- Includes an IEC scraper config for `https://www.elections.org.za/content/About-Us/News/`.
- Scrapes public IEC news pages as article-like content.
- This is not the same as IEC API/GIS integration.

### IEC Data Status

- IEC page: mostly hardcoded and article-derived.
- IEC API client: missing.
- IEC GIS client: missing.
- IEC cache: missing.
- IEC normalized schema: missing.
- IEC rate limit/sync log: missing.
- IEC attribution/compliance model: missing.

### Recommended IEC Adapter Files

Do not create these yet. Recommended future files:

- `lib/iec/client.ts`: request wrapper for IEC API/GIS endpoints, auth if required, headers, retries, and response validation.
- `lib/iec/types.ts`: typed responses for provinces, municipalities, wards, voting districts, voting stations, boundaries, and results.
- `lib/iec/cache.ts`: short-lived raw response cache and permanent normalized write helpers.
- `lib/iec/rate-limit.ts`: endpoint-level rate limit and backoff policy.
- `lib/iec/sync-log.ts`: sync attempt tracking, hashes, endpoint, status, duration, item counts, and error summaries.

## IEC Compliance Architecture

Recommended future flow:

IEC API
-> adapter layer
-> temporary raw cache
-> normalization layer
-> analytical storage
-> frontend/API consumers

### Temporary Raw IEC Cache

Purpose:

- Debug failed syncs.
- Avoid repeated API calls.
- Support short-term auditability.

Recommended behavior:

- Store endpoint, parameters, response hash, fetched_at, expires_at, status, and minimal response body only if permitted.
- TTL should be explicit and short.
- Do not permanently mirror raw IEC API/GIS payloads unless IEC terms explicitly permit it.
- Store attribution and source URL with every cached response.

### Permanent Analytical Storage

Store transformed fields, not full raw mirrors:

- Normalized geography identifiers.
- Boundary versions.
- Voting station metadata.
- Derived metrics.
- Aggregated analytics.
- Sync provenance and source attribution.

### Sync Logs

Every IEC sync should record:

- endpoint
- params hash
- started_at
- completed_at
- status
- HTTP status
- rows fetched
- rows transformed
- rows inserted/updated
- response hash
- error summary
- rate limit status

### Rate Limits And Cache Expiry

- Centralize IEC rate limits in `lib/iec/rate-limit.ts`.
- Prefer scheduled syncs over user-triggered API calls.
- Frontend should read from normalized/cache tables, not call IEC directly.
- Cache expiry should vary by data type: boundaries and station metadata can be long-lived and versioned; live results or status endpoints need shorter TTLs.

## Narrative Systems Audit

### Current Narrative Flow

Narrative detection is currently handled by:

- `app/api/narrative/detect/route.ts`
- `lib/ai/narrative-shift.ts`
- `narrative_shifts`
- `narrative_history`
- `app/api/dashboard/narratives/route.ts`
- `app/api/dashboard/narrative-articles/route.ts`
- `app/api/dashboard/signals/route.ts`
- `lib/ai/agent-context.ts`

The detection route is cron-protected with `verifyCronSecret`. It loads active entities, updates baselines, and calls `detectShifts`.

`lib/ai/narrative-shift.ts` is currently deterministic. It compares a current seven-day article window against the previous seven days, uses entity mentions and sentiment scores, and detects:

- sentiment delta
- volume spike
- source count increase
- sustained high attention

It stores shifts in `narrative_shifts`, including `entity_id`, `shift_type`, `magnitude`, `baseline_score`, `current_score`, `narrative_tag`, `source_count`, and `sample_article_ids`.

Dashboard narratives are watchlist-first. The route derives client identity server-side, prioritizes watchlist entities, loads evidence from `sample_article_ids`, falls back to structured `entity_mentions`, and finally uses bounded server-side text filtering.

Signal Inbox consumes active watchlist narratives and converts them into signal cards.

PULSE consumes recent narratives through `agent-context.ts`, including selected time windows and proxy risk candidate logic.

### Narrative Gaps For Spatial Intelligence

Narratives currently have no:

- province/district/municipality/ward/voting district reference
- location confidence
- evidence-location join
- propagation path
- source cluster geography
- origin location vs affected location distinction
- spatial lookback windows
- geographic narrative severity

Lookback windows are currently hardcoded in pipeline code and agent context. That is acceptable now, but spatial intelligence will need configurable windows by geography and signal type.

### Future Spatial Narrative Attachment

Recommended future joins:

- `narrative_locations`: narrative shift to geo object(s), with confidence and evidence count.
- `narrative_propagation_edges`: from geo object/time bucket to another geo object/time bucket.
- `narrative_evidence`: narrative to article/event/evidence records with source authority and location confidence.

### No-Touch Boundary

Keep current `narrative_shifts` behavior stable during initial spatial schema work. Add spatial joins around it rather than modifying dashboard narrative UI/API behavior first.

## Recommended Geographic Schema

Do not create these tables yet.

### `geo_provinces`

Purpose:

- Canonical South African province registry.

Likely fields:

- `id uuid`
- `name`
- `slug`
- `province_code`
- `iso_code`
- `centroid geometry(Point, 4326)` or numeric lat/lon
- `boundary_id`
- `source`
- `version_year`
- `valid_from`
- `valid_to`

Needs geometry:

- Optional in table if `geo_boundaries` is used for actual polygons.

Needs IEC identifiers:

- Yes, if IEC exposes province codes. Keep separate from ISO where needed.

### `geo_districts`

Purpose:

- District municipality layer for regional aggregation.

Likely fields:

- `id uuid`
- `province_id`
- `name`
- `district_code`
- `category`
- `centroid`
- `boundary_id`
- `version_year`

Needs geometry:

- Use boundary via `geo_boundaries`.

Needs IEC identifiers:

- Yes if IEC/MDB codes are available.

### `geo_municipalities`

Purpose:

- Core municipal intelligence layer.

Likely fields:

- `id uuid`
- `province_id`
- `district_id`
- `name`
- `municipality_code`
- `category` such as metro/local/district
- `centroid`
- `boundary_id`
- `version_year`
- `valid_from`
- `valid_to`

Needs geometry:

- Yes, usually via `geo_boundaries`.

Needs IEC identifiers:

- Yes. Also support MDB/Stats SA codes if available.

### `geo_wards`

Purpose:

- Ward-level political monitoring and LGE intelligence.

Likely fields:

- `id uuid`
- `municipality_id`
- `ward_number`
- `ward_code`
- `boundary_id`
- `version_year`
- `valid_from`
- `valid_to`

Needs geometry:

- Yes.

Needs IEC identifiers:

- Yes, with year/version support because wards change.

### `geo_voting_districts`

Purpose:

- Voting district intelligence, voting station grouping, and IEC result joins.

Likely fields:

- `id uuid`
- `vd_number`
- `ward_id`
- `municipality_id`
- `province_id`
- `boundary_id`
- `version_year`
- `valid_from`
- `valid_to`

Needs geometry:

- Yes if IEC GIS provides voting district boundaries.

Needs IEC identifiers:

- Yes. `vd_number` should be stable and indexed.

### `geo_voting_stations`

Purpose:

- Physical polling place layer.

Likely fields:

- `id uuid`
- `station_id`
- `vd_id`
- `name`
- `address`
- `latitude`
- `longitude`
- `point geography(Point, 4326)`
- `status`
- `version_year`
- `source`

Needs geometry:

- Point geography.

Needs IEC identifiers:

- Yes.

### `geo_boundaries`

Purpose:

- Versioned spatial boundary storage.

Likely fields:

- `id uuid`
- `geo_type` such as province, district, municipality, ward, voting_district
- `geo_id`
- `source`
- `source_url`
- `source_version`
- `boundary_year`
- `geom geometry(MultiPolygon, 4326)`
- `simplified_geom geometry(MultiPolygon, 4326)` optional
- `checksum`
- `imported_at`
- `valid_from`
- `valid_to`
- `license`
- `attribution`

Needs geometry:

- Yes. This is the primary geometry table.

Needs IEC identifiers:

- Via linked geo tables and metadata.

## Political Event Normalization Audit

OpenPulse currently stores raw political evidence as articles/social posts/videos and derives entity/sentiment/narrative/alert signals. It does not yet normalize political events.

Recommended future tables:

- `political_events`
- `political_event_entities`
- `political_event_locations`

Initial event types:

- protest
- unrest
- service_delivery
- corruption
- xenophobia
- governance_failure
- election_event
- coalition_event
- court_case
- political_violence

### Event Normalization Path

Recommended deterministic-first flow:

1. Ingestion stores raw evidence in `articles` or `social_posts`.
2. Entity classifier writes `entity_mentions`.
3. Deterministic event classifier checks title/content/categories/source against event dictionaries.
4. Location normalizer checks explicit province/municipality/ward/place names against a gazetteer.
5. Event candidate is created with confidence scores.
6. Human or later automated threshold promotes candidate to `political_events`.
7. Joins link event to entities, locations, and evidence articles.

### Deterministic First

Do not start with LLM event extraction. Initial event detection can use:

- keyword dictionaries
- source authority
- structured datasets
- category fields
- entity mentions
- date/source recency
- location gazetteer matches

LLMs can later assist with low-confidence disambiguation, not primary event creation.

### Confidence Fields

`political_events` should include:

- `event_type`
- `event_date`
- `event_status`
- `title`
- `summary`
- `source_authority_level`
- `evidence_count`
- `event_confidence`
- `location_confidence`
- `entity_confidence`
- `created_from` such as article, ACLED, IEC, scraper

`political_event_entities` should include:

- `event_id`
- `entity_id`
- `role` such as actor, target, affected, mentioned
- `confidence`
- `evidence_article_id`

`political_event_locations` should include:

- `event_id`
- `geo_type`
- `geo_id`
- `location_text`
- `confidence`
- `is_primary`
- `evidence_article_id`

## Protest And Unrest Source Readiness

### ACLED

- Treat as structured dataset.
- Store raw imports only in temporary/source cache if licensing permits.
- Normalize permanent records into `political_events`.
- Preserve ACLED event id, source, date, location, actor fields, and attribution.

### Xenowatch

- Treat as structured xenophobia/unrest dataset.
- Normalize into `political_events` with type `xenophobia` or `unrest`.
- Preserve original dataset identifiers and source attribution.

### SAPS Crime Statistics

- Treat as official/structured statistics, not event records unless incident-level data exists.
- Store as aggregate tables keyed by geography and period.
- Useful for baseline risk and authority weighting.

### Stats SA

- Treat as official contextual baseline.
- Store as geography-period indicators, not raw mirrored files unless permitted.

### OpenAfrica

- Treat as dataset registry/source layer.
- Normalize only legally safe datasets and keep dataset metadata.

### RSS-Derived Protest Events

- Use deterministic event classification from articles.
- Store article evidence and entity/location confidence.
- Do not infer exact coordinates unless location confidence is strong.

### Future X/Twitter Protest Signals

- Treat as lower-authority social signal.
- Require geolocation/location confidence and source reliability scoring.
- Avoid permanent storage of full text beyond what platform terms allow.

## Firecrawl And Source Enrichment Readiness

Do not build Firecrawl integration yet.

Recommended future flow:

Firecrawl crawl result
-> temporary source cache
-> source authority classification
-> article/context extraction
-> political relevance classification
-> event normalization if applicable
-> knowledge/context storage only if legally safe

Rules:

- Do not scrape paywalled, login-only, or access-controlled content.
- Do not permanently mirror copyrighted full text unless permitted.
- Prefer storing source URL, title, author, date, short excerpt/summary, derived entities, derived events, and attribution.
- Distinguish official primary sources from commentary.
- Store crawl metadata: URL, fetched_at, content_hash, robots/compliance status if available, source authority level, and expiry.
- Temporary caches should expire; permanent storage should be normalized intelligence, not full copied pages.

## Source Authority Model

Recommended hierarchy:

Level 1: official primary sources

- IEC, courts, Parliament, government departments, Chapter 9 institutions, official statistics.

Level 2: structured datasets

- ACLED, Xenowatch, Stats SA, SAPS, OpenAfrica.

Level 3: reputable news

- Daily Maverick, News24, SABC, EWN, TimesLive, Mail & Guardian, GroundUp, Business Day, and similar sources.

Level 4: political analysis/commentary

- Think pieces, newsletters, blogs, political analysts, opinion platforms.

Level 5: social media

- X/Twitter, Bluesky, YouTube comments, Reddit, TikTok.

Recommended representation:

- Add a future `source_authority_profiles` table or extend `rss_feeds`/source metadata consistently.
- Fields should include `authority_level`, `source_type`, `official_source`, `structured_dataset`, `jurisdiction`, `licence`, `attribution`, `political_lean`, `credibility_tier`, `source_weight`, `update_frequency`, and `notes`.
- `articles.metadata` can carry denormalized source authority at ingest time, but canonical authority should live in a source table.

## Signal Correlation Readiness

Current join keys:

- article id
- entity id
- client id
- platform
- source_name
- timestamps
- sample_article_ids
- entity_mentions JSONB

Missing join keys:

- normalized source id across RSS, scrapers, YouTube, social, and datasets
- geographic ids
- IEC ids
- event ids
- source authority profile id
- evidence id / event-evidence join
- location confidence
- entity confidence beyond mention confidence
- stable dataset sync ids

Future correlation should connect:

- articles -> entity_mentions -> entities
- articles -> political_events -> political_event_locations -> geo tables
- narrative_shifts -> narrative_locations -> geo tables
- alert_events -> political_events or geo signals where applicable
- YouTube signals -> articles -> entities/events/locations
- social signals -> social_posts/articles -> entities/events/locations
- IEC results -> geo_voting_districts/wards/municipalities
- knowledge_base -> geography/event/entity metadata where legally safe

The key normalization point is `political_events`. It should become the bridge between raw evidence and geographic intelligence.

## Frontend No-Touch Boundary Audit

### No-Touch During Spatial Infrastructure Phase

These pages and shell components are live and should not be changed while building the spatial backend:

- `app/dashboard/page.tsx`
- `app/dashboard/signals/page.tsx`
- `app/dashboard/entities/page.tsx`
- `app/dashboard/narratives/page.tsx`
- `app/dashboard/agent/page.tsx`
- `components/dashboard/Sidebar.tsx`
- `components/dashboard/TopBar.tsx`
- `app/page.tsx`
- `components/marketing/LandingPage.tsx`

### Live API Routes To Avoid Breaking

- `app/api/dashboard/articles/route.ts`
- `app/api/dashboard/watchlist/route.ts`
- `app/api/dashboard/watchlist/manage/route.ts`
- `app/api/dashboard/narratives/route.ts`
- `app/api/dashboard/narrative-articles/route.ts`
- `app/api/dashboard/signals/route.ts`
- `app/api/dashboard/emerging-signals/route.ts`
- `app/api/agent/*`

### Allowed For Future IEC-Specific Phase

- `app/dashboard/iec/page.tsx`
- `app/api/dashboard/iec/route.ts`
- `app/api/dashboard/iec-articles/route.ts`
- future `lib/iec/*`
- future IEC/geography migrations

IEC-specific frontend redesign should wait until the data model and IEC adapter are stable.

## What Not To Build Yet

Do not build yet:

- frontend heat maps
- map overlays
- SA SVG province map redesign
- IEC visual redesign
- election-night dashboard
- Twitter/X integration
- Firecrawl automation
- complex AI event extraction
- ward-level volatility UI
- live map drilldowns

Reason: infrastructure must come first. The product moat is not the map. The moat is normalized, evidence-backed spatial political intelligence behind the map.

## Recommended Future Build Order

### Phase 1: Spatial Foundation, No UI

- Add source authority metadata model.
- Add IEC adapter skeleton and compliance cache/sync log design.
- Add geographic reference schema migrations.
- Add safe import tooling for official geography files.
- Add deterministic location normalization utilities.
- Add tests/diagnostics for geometry imports and location matching.

### Phase 2: IEC Data Adapter And Cache

- Implement `lib/iec/client.ts`, `types.ts`, `cache.ts`, `rate-limit.ts`, and `sync-log.ts`.
- Add temporary raw IEC cache with expiry.
- Add normalized geography import/sync.
- Add attribution and audit logs.
- Keep frontend unchanged.

### Phase 3: Political Event Normalization

- Add `political_events`, `political_event_entities`, and `political_event_locations`.
- Build deterministic event classifier.
- Link articles and scraper records to events.
- Add event evidence APIs for internal use.

### Phase 4: Spatial Narrative Propagation

- Add `narrative_locations` and propagation history.
- Aggregate narrative shifts by municipality/ward/province.
- Keep existing narratives page stable until backend evidence is strong.

### Phase 5: IEC/Spatial UI

- Redesign IEC page around evidence-backed geography.
- Add map only after API can answer spatial questions.
- PULSE should be able to answer geographic queries before the map is added.

## Risks And Constraints

- IEC API/GIS terms may restrict caching and redistribution. Compliance must be designed before integration.
- Permanent raw mirroring of external datasets can create legal and cost risk.
- Spatial imports can be large. Geometry simplification and separate boundary tables are important.
- Location names are ambiguous. Example: municipalities, towns, wards, and provinces may share or overlap names.
- Articles often mention places without saying whether they are event location, affected location, or political jurisdiction.
- Social media location is weak and should not be treated as authoritative.
- LLM extraction should not be the primary event pipeline.
- Existing dashboard, Signal Inbox, Narratives, Entities, and PULSE pages are demo-critical and should not be destabilized.
- Cron and ingestion routes must remain protected by server-side secrets only.
- User-facing routes must continue deriving client identity server-side.

## Clear Next Implementation Phase

The next implementation phase should be:

Spatial foundation without frontend maps.

Recommended next task:

Build the first backend-only spatial foundation:

- Add documented migrations for `geo_provinces`, `geo_districts`, `geo_municipalities`, `geo_wards`, `geo_voting_districts`, `geo_voting_stations`, `geo_boundaries`, `source_authority_profiles`, and `iec_sync_logs`.
- Add no frontend changes.
- Add no IEC live API calls yet.
- Add deterministic utility files under `lib/geo/*` for normalization and canonical geography lookups.
- Add `lib/iec/types.ts` only if needed for typed planning.

The phase after that should build the IEC adapter/cache and import one small geography layer in a controlled, auditable way.
