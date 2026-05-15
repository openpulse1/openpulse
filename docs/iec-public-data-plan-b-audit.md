# OpenPulse IEC Public Data Plan B Audit

Date: 2026-05-15

## Executive Summary

IEC private API access is not the core blocker for OpenPulse spatial and electoral intelligence. The private API may remain useful for official live integrations, but most of the foundation can be built from public result downloads, Municipal Demarcation Board boundary data, secondary boundary references, and open-source election-data reference implementations.

Plan B should treat geography and election results as controlled public-data imports, not as blind scraping. The safe architecture is:

IEC public downloads
+ MDB open boundary data
+ HDX backup/reference boundary data
+ OpenUpSA/Wazimap/OpenAfrica reference knowledge
-> source file registry
-> controlled raw source archive
-> parsers
-> normalization
-> PostGIS spatial joins
-> transformed analytical tables
-> OpenPulse intelligence layer

The map is still not the product. The product is the normalized intelligence layer behind the map: ward, municipality, and province-level political movement; historical election comparison; turnout decline; party movement; narrative propagation; protest-to-geography correlation; source authority; and evidence-backed PULSE context.

No runtime application code was changed for this audit.

## Files Inspected

- `docs/spatial-intelligence-readiness-audit.md`
- `app/dashboard/iec/page.tsx`
- `app/api/dashboard/iec/route.ts`
- `app/api/dashboard/iec-articles/route.ts`
- `supabase/migrations`
- `supabase/migrations/20260306150813_initial_schema.sql`
- `lib/supabase/server.ts`
- `types/index.ts`

## Current OpenPulse IEC State

The current IEC dashboard is not IEC-data-backed yet.

- `app/dashboard/iec/page.tsx` renders an electoral intelligence page with a party sentiment matrix, a seven-day sentiment trajectory chart, and a regional sentiment map.
- The page calls `/api/dashboard/iec`.
- Regional `provinceData` is hardcoded in the page.
- `/api/dashboard/iec/route.ts` uses hardcoded party configuration, election dates, province facts, and election facts.
- `/api/dashboard/iec/route.ts` derives party sentiment from existing `entities`, `sentiment_scores`, `entity_daily_snapshots`, and `articles`.
- `/api/dashboard/iec-articles/route.ts` filters OpenPulse articles for election-related terms and trusted sources.
- There is no IEC public-download importer, no IEC API client, no IEC GIS client, no IEC cache, no IEC sync log, and no normalized IEC election results schema.
- PostGIS is enabled in `20260306150813_initial_schema.sql`, but no spatial tables, geometry/geography columns, or spatial indexes exist yet.

## Why IEC Private API Is No Longer The Core Blocker

Private IEC API access is constrained by usage/commercialization concerns. OpenPulse should still respect that constraint and avoid private endpoint integration unless permission is clear.

The public-data route is enough to build the first serious spatial intelligence foundation:

- IEC public result downloads can provide official historical election results.
- MDB boundary data can provide the authoritative administrative and ward geography foundation.
- HDX can serve as a secondary/reference boundary source where useful.
- OpenUpSA provides a working open-source reference for parsing and serving IEC-derived result data.
- Wazimap/OpenAfrica show how election, census, and geographic data can be combined for public civic intelligence.

The main tradeoff is freshness. Plan B is strong for historical analysis, ward/municipality intelligence, and by-election tracking after public files are available. It is weaker for official election-night live data unless public result downloads expose timely files or IEC grants explicit live access.

## Public Data Inventory

### 1. IEC Public Results Downloads

Known URLs:

- `https://results.elections.org.za/home/downloads/npe-results`
- `https://results.elections.org.za/home/Downloads/ME-Results`

Observed route:

- The municipal results page is an IEC election results portal page.
- Reports are exposed in PDF and Excel format.
- The municipal page supports election-year selection for local government election years including 2021, 2016, 2011, 2006, and 2000.
- Report levels are documented as `P = Province`, `M = Municipality`, `W = Ward`, `B = Ballot`, and `VD = Voting District`.
- The National/Provincial URL is a known IEC public download route, but the browser fetch failed during this audit. It should be manually verified in a browser and inventoried before automation.

Data type:

- Official election result reports and result downloads.
- National and provincial results.
- Municipal results.
- Municipal by-election results where exposed.
- PDF reports.
- Excel reports.
- CSV or bulk result files if exposed by the portal for specific report choices.

Likely formats:

- PDF.
- Excel.
- CSV where available.
- Portal-generated report links.

Likely update frequency:

- Historical result files are mostly static after publication, except corrections or reposted reports.
- Municipal by-election files may update after each by-election cycle.
- Live results dashboards may update frequently during active election periods, but Plan B should not assume live API-like access from public pages.

Stability:

- Official and primary, but portal paths and generated report URLs may change.
- Manual download is safer initially than automated scraping.

Automation suitability:

- Suitable for controlled manual download first.
- Later suitable for scheduled checks against known official file URLs if terms and URL stability are confirmed.
- Not suitable for aggressive dashboard scraping.

Attribution/compliance:

- Treat IEC as official primary source.
- Store source URL, report name, election event, file hash, downloaded_at, and attribution text.
- Do not imply IEC endorsement.
- Public download does not automatically mean unlimited commercial reuse.
- Stop and request permission before automating any endpoint that looks private, dynamic, authenticated, rate-limited, or commercially restricted.

### 2. Municipal Demarcation Board Boundary Data

Known URLs:

- `https://spatialhub-mdb-sa.opendata.arcgis.com/`
- `https://dataportal-mdb-sa.opendata.arcgis.com/`
- `https://dataportal-mdb-sa.opendata.arcgis.com/datasets/e0223a825ea2481fa72220ad3204276b`
- `https://services7.arcgis.com/oeoyTUJC8HEeYsRB/arcgis/rest/services/MDB_Wards_2020/FeatureServer`

Observed route:

- MDB provides public ArcGIS Hub/Open Data surfaces.
- The MDB Wards 2020 FeatureServer exists as a public ArcGIS REST service.
- The Wards 2020 FeatureServer supports query and conversion-style operations through ArcGIS REST.
- It uses Web Mercator in the service metadata and should be transformed to SRID 4326 for OpenPulse canonical storage.

Data type:

- Province boundaries.
- District boundaries.
- Municipality boundaries.
- Ward boundaries.
- ArcGIS feature layers and downloadable GIS outputs where exposed.

Likely formats:

- ArcGIS FeatureServer JSON.
- Shapefile export.
- GeoJSON or KML export where ArcGIS Hub exposes downloads.
- CSV for attributes where available.

Likely update frequency:

- Boundary data changes by demarcation cycle and should be treated as versioned.
- Ward layers must be stored with boundary year/version because local government boundaries change.

Stability:

- Primary boundary source for South African municipalities and wards.
- More appropriate than IEC private GIS for core province/district/municipality/ward boundaries.

Automation suitability:

- Suitable for controlled import from known datasets.
- Initial import should be manual or scripted from explicit source files/services with source hashes.
- Avoid treating dynamic ArcGIS services as unbounded live dependencies for the frontend.

Attribution/compliance:

- Treat MDB as official primary boundary authority.
- Store dataset title, service URL, source portal URL, boundary version/year, imported_at, and hash.
- Preserve MDB attribution in metadata and frontend/report outputs where relevant.

### 3. HDX South Africa Boundaries

Known URL:

- `https://data.humdata.org/dataset/cod-ab-zaf`

Observed route:

- HDX browser access was blocked by JavaScript verification during this audit.
- A secondary geoportal record for the same HDX dataset describes South Africa administrative level 0 to 4 boundaries.
- The dataset is described as including 9 provinces, 52 districts, 213 local municipalities, and 4,392 admin-4 features.
- The geoportal metadata identifies the creator as the South African Municipal Demarcation Board and publisher as Humanitarian Data Exchange.
- The referenced license is Creative Commons Attribution 3.0 IGO.

Data type:

- Administrative boundary reference dataset.
- Province, district, municipality, and ward/admin-4 equivalents.
- Gazetteer-style attributes and geometry files.

Likely formats:

- Shapefile.
- Geodatabase.
- Tabular data.
- Possible GeoJSON/KML mirrors depending on HDX resource packaging.

Likely update frequency:

- Not live.
- Updated or reviewed periodically.
- Useful as a stable secondary reference, not the primary authority where MDB directly exposes the same layer.

Stability:

- Good secondary/reference source.
- Should not override MDB if MDB has a more current official boundary layer.

Automation suitability:

- Suitable for manual download and controlled import as backup/reference.
- Suitable for automated download only after license, version, and resource URL stability are verified.

Attribution/compliance:

- Preserve HDX/OCHA/MDB attribution.
- Track license, date reviewed, date issued, and source URL.

### 4. OpenUpSA Elections API/Codebase

Known URL:

- `https://github.com/OpenUpSA/elections-api`

Observed route:

- The repository is public and described as an API on top of IEC elections data.
- The README says it is an HTTP API wrapper around South African elections data provided by the IEC.
- It documents result concepts across municipality, province, voting district, and ward.
- It includes raw data/code directories and rebuild scripts.
- It is Apache-2.0 licensed as code.
- Its hosted API terms in the README include attribution expectations and informal rate-limit warnings.

Recommended use:

- Reference implementation only.
- Do not depend on its hosted service for OpenPulse production.
- Use it to understand field concepts, geography/result breakdowns, parser assumptions, and historical CSV structures.
- Verify all source data against IEC public files before importing into OpenPulse.

Data type:

- Code.
- Parser assumptions.
- Historical IEC CSV references.
- API shape examples.

Likely update frequency:

- Uncertain. Treat as historical/reference.

Automation suitability:

- Safe to inspect as code.
- Do not build production dependency on the hosted API without explicit review.

Attribution/compliance:

- Code license is Apache-2.0.
- Data source remains IEC.
- Attribute OpenUpSA if code/design concepts are reused.

### 5. Wazimap/OpenAfrica/Open-Data References

Known/public reference:

- `https://www.open.africa/en/showcase/wazimap`
- `https://wazimap.co.za/locate/`
- `https://bulk.openafrica.net/en/dataset/zaf-shapefiles`

Observed route:

- OpenAfrica describes Wazimap as a data-driven interactive map for census and demographic data, including election results.
- Wazimap references elections data from the IEC and Census 2011 data from Stats SA.
- OpenAfrica has a South Africa shapefiles dataset that references HDX South Africa administrative boundaries.

Recommended use:

- Reference architecture and discovery source, not primary authority.
- Useful for studying election+census+boundary data joins.
- Useful to identify open-data mirrors and metadata, but OpenPulse should verify against original sources.

Data type:

- Civic data portal references.
- Combined geography, election, and census examples.
- Open-data metadata and potential shapefile mirrors.

Likely update frequency:

- Uncertain.
- Treat as reference/discovery unless a specific dataset is actively maintained.

Automation suitability:

- Manual research first.
- Automated import only after source, license, update cadence, and provenance are clear.

Attribution/compliance:

- Preserve OpenAfrica/CfA/OpenUp attribution where used.
- Do not treat community mirrors as authoritative when official sources are available.

## Update Frequency Findings

| Source | Expected update behavior | OpenPulse posture |
| --- | --- | --- |
| IEC public historical result downloads | Mostly static after election publication, with possible corrections | Manual inventory and hash-based imports |
| IEC public by-election downloads | Periodic after by-elections | Manual or scheduled check after terms are clear |
| IEC live results dashboard | May update frequently during active elections | Do not scrape aggressively; use only if explicit public download/live policy permits |
| MDB boundaries | Versioned by demarcation cycle | Import as versioned geography layers |
| HDX boundaries | Periodic reviewed/reference updates | Use as backup/reference with source dates |
| OpenUpSA elections-api | Repository update cadence uncertain | Reference code only |
| Wazimap/OpenAfrica | Dataset cadence varies | Discovery/reference only unless source metadata is clear |

## Data Extraction Feasibility Matrix

| Source | Best first extraction method | Parser/import path | Automation readiness |
| --- | --- | --- | --- |
| IEC NPE public downloads | Manual browser download | CSV/Excel parser first, PDF parser only for reports unavailable in structured files | Medium after URL inventory |
| IEC municipal results downloads | Manual browser download | Excel/CSV parser; ward/municipality/voting district normalization | Medium after URL inventory |
| IEC by-election reports | Manual browser download | Excel/CSV parser where available; PDF fallback | Low to medium |
| MDB ArcGIS Hub/data portal | Manual download or controlled ArcGIS export | Shapefile/GeoJSON/KML import into PostGIS | High for explicit datasets |
| MDB FeatureServer | Controlled service export/query | ArcGIS JSON to normalized boundary import | Medium, with rate/terms controls |
| HDX COD-AB | Manual download | Shapefile/geodatabase import as reference boundaries | Medium |
| OpenUpSA elections-api | Code inspection | Use as parser/API design reference | High as reference, low as dependency |
| Wazimap/OpenAfrica | Manual research/download | Reference joins and source discovery | Medium as reference |
| Firecrawl/browser crawling | Not first choice | Discovery/indexing only if allowed | Deferred |

## Plan B Architecture

### Source Layer

- IEC public downloads.
- MDB boundary datasets and ArcGIS services.
- HDX boundary references.
- OpenUpSA code/reference.
- Wazimap/OpenAfrica discovery references.

### Control Layer

Create a source registry before importing data:

- source name
- source authority level
- source URL
- license/terms summary
- attribution text
- official vs secondary flag
- data category
- jurisdiction
- allowed usage notes
- cache/retention policy

### Raw File Layer

Store controlled source file records:

- original filename
- file type
- source URL
- download method
- downloaded_by
- downloaded_at
- file hash
- file size
- election event or boundary year
- retention policy
- raw archive path

Raw files should be controlled, not freely exposed to the frontend.

### Parser Layer

Implement parsers by source type:

- IEC CSV parser.
- IEC Excel parser.
- IEC PDF parser only for reports unavailable as structured files.
- MDB shapefile/GeoJSON/KML importer.
- HDX boundary importer.

### Normalization Layer

Normalize into analytical tables:

- elections
- parties
- result reports
- party results
- turnout results
- ward results
- voting district results
- boundaries
- municipality/ward scores
- political event locations

### Intelligence Layer

OpenPulse then uses normalized results and geometry to power:

- historical election comparison
- ward/municipality/province party movement
- turnout decline analysis
- by-election tracking
- political volatility scoring
- protest-to-ward mapping
- narrative-to-geography mapping
- PULSE context and evidence citations

## Recommended Future Tables

Do not create these tables in this audit.

### Source/control tables

`source_authority_profiles`

- Purpose: canonical source trust and compliance model.
- Key fields: `id`, `name`, `authority_level`, `source_type`, `jurisdiction`, `official`, `license_name`, `license_url`, `attribution_text`, `commercial_use_notes`, `retention_policy`, `created_at`, `updated_at`.

`source_files`

- Purpose: controlled registry of imported files.
- Key fields: `id`, `source_authority_id`, `source_url`, `original_filename`, `file_type`, `file_hash`, `file_size`, `downloaded_at`, `downloaded_by`, `storage_path`, `source_date`, `dataset_version`, `retention_policy`, `attribution_text`, `metadata`.

`public_data_import_logs`

- Purpose: auditable import trail.
- Key fields: `id`, `source_file_id`, `import_type`, `started_at`, `completed_at`, `status`, `rows_read`, `rows_inserted`, `rows_updated`, `rows_rejected`, `error_summary`, `parser_version`, `metadata`.

### IEC public results tables

`iec_elections`

- Purpose: election event registry.
- Key fields: `id`, `election_type`, `election_name`, `election_date`, `year`, `scope`, `official_source_url`, `status`.

`iec_parties`

- Purpose: party registry for election result data.
- Key fields: `id`, `party_name`, `abbr`, `iec_party_id`, `entity_id`, `active_from`, `active_to`.

`iec_result_reports`

- Purpose: report/file metadata for IEC result downloads.
- Key fields: `id`, `election_id`, `source_file_id`, `report_level`, `report_name`, `format`, `published_at`, `parsed_at`.

`iec_party_results`

- Purpose: generic party result rows by geography.
- Key fields: `id`, `election_id`, `party_id`, `geo_type`, `geo_id`, `votes`, `vote_share`, `rank`, `source_report_id`.

`iec_turnout_results`

- Purpose: turnout, registration, special votes, spoilt votes.
- Key fields: `id`, `election_id`, `geo_type`, `geo_id`, `registered_voters`, `total_votes`, `spoilt_votes`, `special_votes`, `turnout_pct`, `source_report_id`.

`iec_seat_calculations`

- Purpose: municipal/proportional seat allocation and council power analysis.
- Key fields: `id`, `election_id`, `municipality_id`, `party_id`, `seats`, `seat_share`, `calculation_type`, `source_report_id`.

`iec_ward_results`

- Purpose: ward-level result facts for LGE.
- Key fields: `id`, `election_id`, `ward_id`, `municipality_id`, `party_id`, `candidate_name`, `votes`, `vote_share`, `winner`, `source_report_id`.

`iec_voting_district_results`

- Purpose: voting district-level analysis.
- Key fields: `id`, `election_id`, `voting_district_id`, `party_id`, `votes`, `vote_share`, `registered_voters`, `turnout_pct`, `source_report_id`.

`iec_by_election_results`

- Purpose: by-election tracking.
- Key fields: `id`, `election_date`, `ward_id`, `municipality_id`, `party_id`, `candidate_name`, `votes`, `vote_share`, `winner`, `previous_winner_party_id`, `swing_pct`, `source_report_id`.

### MDB/HDX/geography tables

`geo_provinces`

- Purpose: canonical province layer.
- Key fields: `id`, `name`, `slug`, `province_code`, `iso_code`, `boundary_id`, `version_year`, `valid_from`, `valid_to`.

`geo_districts`

- Purpose: district municipality layer.
- Key fields: `id`, `province_id`, `name`, `district_code`, `category`, `boundary_id`, `version_year`, `valid_from`, `valid_to`.

`geo_municipalities`

- Purpose: municipality intelligence layer.
- Key fields: `id`, `province_id`, `district_id`, `name`, `municipality_code`, `category`, `boundary_id`, `version_year`, `valid_from`, `valid_to`.

`geo_wards`

- Purpose: ward-level political monitoring.
- Key fields: `id`, `municipality_id`, `ward_number`, `ward_code`, `boundary_id`, `version_year`, `valid_from`, `valid_to`.

`geo_voting_districts`

- Purpose: voting district result joins.
- Key fields: `id`, `vd_number`, `ward_id`, `municipality_id`, `province_id`, `boundary_id`, `version_year`, `valid_from`, `valid_to`.

`geo_voting_stations`

- Purpose: voting station point layer.
- Key fields: `id`, `station_id`, `voting_district_id`, `name`, `address`, `point`, `latitude`, `longitude`, `status`, `version_year`.

`geo_boundaries`

- Purpose: versioned shared geometry table.
- Key fields: `id`, `geo_type`, `geo_id`, `boundary_year`, `source_file_id`, `geometry geometry(MultiPolygon, 4326)`, `centroid geometry(Point, 4326)`, `valid_from`, `valid_to`, `simplification_level`, `metadata`.

### Spatial/event intelligence tables

`political_events`

- Purpose: normalized event layer from articles, datasets, and official files.
- Key fields: `id`, `event_type`, `title`, `description`, `event_date`, `source_authority_id`, `source_file_id`, `primary_article_id`, `confidence`, `severity`, `created_from`, `metadata`.

`political_event_entities`

- Purpose: event-to-entity evidence.
- Key fields: `event_id`, `entity_id`, `role`, `confidence`, `evidence_article_id`.

`political_event_locations`

- Purpose: event-to-geography evidence.
- Key fields: `event_id`, `geo_type`, `geo_id`, `location_confidence`, `location_text`, `match_method`, `evidence_article_id`.

`municipality_scores`

- Purpose: municipality-level political risk and movement scores.
- Key fields: `municipality_id`, `period_start`, `period_end`, `score_type`, `score`, `evidence_count`, `metadata`.

`ward_scores`

- Purpose: ward-level risk, volatility, turnout, and narrative signals.
- Key fields: `ward_id`, `period_start`, `period_end`, `score_type`, `score`, `evidence_count`, `metadata`.

`political_volatility`

- Purpose: derived volatility signal by geography and time.
- Key fields: `geo_type`, `geo_id`, `period_start`, `period_end`, `volatility_score`, `drivers`, `evidence_count`.

`narrative_spread`

- Purpose: narrative propagation across geography.
- Key fields: `narrative_shift_id`, `geo_type`, `geo_id`, `period_start`, `period_end`, `magnitude`, `source_count`, `evidence_count`, `confidence`.

## Compliance And Risk Model

### IEC Private API Risk

If IEC has indicated that private API information must not be commercialized or used as part of a commercial product or service offering, OpenPulse should not integrate private IEC API endpoints without explicit permission and written terms.

### Public Downloads Are Safer, But Not Unlimited

Public downloads are not the same as unrestricted commercial reuse. OpenPulse should:

- Review terms and disclaimers for each source.
- Store source attribution and usage notes.
- Keep raw files controlled.
- Prefer transformed analytical outputs.
- Avoid implying IEC endorsement.
- Avoid mirroring full raw datasets to users unless allowed.

### Raw File Retention Risk

OpenPulse should store hashes and metadata for all public files. It should keep raw files in a controlled archive, not expose them as product data. Where terms are uncertain, retain raw files only for internal audit/import reproducibility and expose normalized facts and derived analytics.

### When To Stop And Request Permission

Stop and request permission if:

- A source requires login or keys.
- A public page calls private API endpoints.
- Terms restrict commercial reuse.
- Automated download would place load on dynamic dashboards.
- The data is live election-night data rather than static public reports.
- Raw data redistribution is unclear.

### MDB And HDX Role

MDB boundary data reduces reliance on IEC GIS for province, district, municipality, and ward boundaries. HDX should be treated as a backup/reference unless it is more current or better documented for a specific layer.

## Integration With Spatial Roadmap

Plan B supports:

- ward-level analysis through MDB wards and IEC ward results
- municipality-level analysis through MDB municipalities and IEC municipal results
- province-level analysis through MDB/HDX province boundaries and IEC NPE results
- turnout decline analysis through historical `iec_turnout_results`
- historical election comparison through `iec_party_results`
- party movement analysis through party/geo/time result joins
- by-election tracking through `iec_by_election_results`
- political volatility scoring through event, narrative, sentiment, and election-change joins
- protest-to-ward mapping through `political_event_locations`
- narrative-to-geography mapping through `narrative_spread`

What remains weaker without IEC private API access:

- official API-backed election-night system
- automatic IEC GIS reverse lookup
- voting station-level live updates
- official API sync logs from private endpoints
- guaranteed official endpoint stability for automated jobs

## Immediate Manual Workflow

Short-term workflow:

1. Researcher downloads IEC result files from official public download pages.
2. Researcher downloads MDB boundary files from MDB Spatial Hub/Open Data Portal.
3. HDX boundary files are downloaded as backup/reference only if needed.
4. Files are saved in Google Drive or another controlled source archive.
5. Each file is recorded with source URL, source name, file hash, file date, downloaded_at, downloaded_by, attribution, and notes.
6. OpenPulse imports files later through a controlled admin upload or local script.
7. Importers parse files into normalized analytical tables.
8. Raw files remain controlled and are not exposed in the product.
9. Frontend and PULSE consume normalized/analytical tables only.

This workflow is slower than an API, but safer for compliance and better for auditability.

## Firecrawl / Browser Scraping Boundary

Firecrawl should not be the primary route for IEC results when direct official downloads exist.

Allowed later:

- discover public pages
- index source pages for metadata
- monitor public page changes at low frequency if terms permit

Not allowed without explicit review:

- scraping dynamic IEC dashboards aggressively
- calling private or hidden API endpoints
- scraping paywalled/login-only content
- permanently mirroring copyrighted full text
- treating scraped HTML as authoritative when structured files exist

Recommended future Firecrawl-style path:

Firecrawl crawl result
-> temporary source cache
-> source authority classification
-> article/context extraction
-> political relevance classification
-> event normalization if applicable
-> knowledge/context storage only if legally safe

Store metadata, summaries, source URLs, hashes, source authority, and derived analysis rather than permanent full-text mirrors unless permitted.

## Source Authority Model

Recommended hierarchy:

| Level | Source type | Examples | Product use |
| --- | --- | --- | --- |
| 1 | Official primary sources | IEC, courts, Parliament, government departments, Chapter 9 institutions, official statistics | Authoritative facts and attribution |
| 2 | Structured datasets | ACLED, Xenowatch, Stats SA, SAPS, OpenAfrica where sourced and documented | Event/location/statistical enrichment |
| 3 | Reputable news | Daily Maverick, News24, SABC, EWN, TimesLive | Evidence and narrative signals |
| 4 | Political analysis/commentary | analysts, think pieces, newsletters, blogs | Context, interpretation, lower authority |
| 5 | Social media | X/Twitter, Bluesky, YouTube comments, Reddit | Early signal only, low authority |

Future metadata should include:

- `authority_level`
- `official_source`
- `source_type`
- `jurisdiction`
- `license_name`
- `license_url`
- `attribution_text`
- `commercial_use_notes`
- `raw_retention_policy`
- `last_verified_at`

## Recommended Build Order

### Phase 1: Public Data Control Plane

- Add `source_authority_profiles`.
- Add `source_files`.
- Add `public_data_import_logs`.
- Document manual source intake.
- No frontend map.
- No IEC private API calls.

### Phase 2: Boundary Foundation

- Import one MDB boundary layer, preferably wards or municipalities.
- Enable normalized `geo_*` tables and `geo_boundaries`.
- Store source version/year and file hashes.
- Add PostGIS indexes.

### Phase 3: IEC Historical Results Import

- Import one IEC public result file manually.
- Parse into `iec_elections`, `iec_parties`, `iec_result_reports`, `iec_party_results`, and `iec_turnout_results`.
- Validate totals against the report.
- Add audit logs.

### Phase 4: Spatial Intelligence Joins

- Join election results to wards/municipalities/provinces.
- Add turnout decline and party movement calculations.
- Add municipality and ward scoring.

### Phase 5: Political Event Normalization

- Normalize protest, unrest, service delivery, corruption, xenophobia, governance failure, election event, coalition event, court case, and political violence signals.
- Attach location confidence and entity confidence.
- Link every event back to source articles or source files.

### Phase 6: IEC Page Redesign

- Only after the normalized data exists, redesign the IEC page around evidence-backed spatial intelligence.
- Do not build the map before the intelligence layer is queryable.

## Risks And Constraints

- IEC private API terms may prevent commercial use.
- Public download terms still need review before automated import.
- Public portal paths can change.
- PDF extraction is brittle and should be a fallback.
- Boundary versions must be handled carefully because wards change.
- Historical result files and current boundary layers may not align cleanly without crosswalks.
- HDX may lag MDB or simplify attributes.
- OpenUpSA and Wazimap are references, not authoritative sources.
- Automated scraping can create compliance and reliability risk.

## Clear Next Implementation Phase

The next implementation phase should be:

1. Create source authority and source file registry migrations.
2. Add a controlled admin/local import path for one manually downloaded IEC result file and one MDB boundary file.
3. Add PostGIS-backed `geo_*` and `geo_boundaries` tables.
4. Import one geography layer and one election result file.
5. Validate normalized results against original public reports.
6. Add read-only internal APIs for spatial/election data after import.
7. Only then redesign the IEC page.

Do not build frontend maps, election-night dashboards, private IEC API integrations, Firecrawl automation, or complex AI event extraction before this foundation exists.
