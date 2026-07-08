# Geo-Tagging Skill

**Purpose:** How geographic tagging of articles works (Phase A: provinces) and how to extend it safely (Phase B: municipalities).

## When to apply
- Touching `lib/geo/tagger.ts` or anything that reads/writes `province_tags`
- Adding place aliases or new geographic granularity
- Debugging "province query returns wrong articles"

## The tagger — `tagProvinces()` in `lib/geo/tagger.ts`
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

## Storage
Migration `supabase/migrations/20260707000001_add_geo_tags_to_articles.sql`:
`articles.province_tags text[]` and `articles.municipality_tags text[]`, both
`DEFAULT '{}'`, both GIN-indexed. `municipality_tags` exists for Phase B compatibility
but nothing writes it yet.

## Backfill endpoint pattern
`POST /api/admin/backfill-geo-tags` (`app/api/admin/backfill-geo-tags/route.ts`):
- Protected by `verifyCronSecret` (Bearer `CRON_SECRET` or `x-cron-secret` header).
- Processes one batch of 100 (`BATCH_SIZE`) per call using `.eq('province_tags', '{}')`
  as the untagged sentinel; the caller re-invokes until done.
- Returns `{ processed, tagged, remaining }`.

**Known limitation:** `'{}'` means both "not yet tagged" and "tagged, zero matches" —
articles with no province mention are re-scanned every run, so `remaining` never
reaches 0. If this becomes costly, add a `geo_tagged_at` timestamp column rather than
overloading the sentinel.

## Retrieval integration
`buildAgentContext` in `lib/ai/agent-context.ts` calls `tagProvinces(userQuery)` and,
when non-empty, filters article retrieval with the PostgREST array-overlap operator:
`.filter('province_tags', 'ov', '{kwazulu_natal}')` — note the braces format. Thin
results (<5) are topped up with general articles, province matches kept on top.

## Phase B — municipality tagging (when you build it)
- Separate function (e.g. `tagMunicipalities()`), same pure/never-throw contract,
  writing `municipality_tags`. Do NOT overload `tagProvinces`.
- **An alias map is mandatory.** SA municipality names collide with everyday words and
  person names far more than provinces do (Midvaal vs "George", "Victor Khanye",
  "Blue Crane Route"). Each entry needs: canonical code, official name, common names,
  and a disambiguation rule (e.g. require a co-occurring province match before accepting
  an ambiguous alias).
- Source canonical names/codes from the MDB boundary data already in
  `geo_municipalities` (`supabase/migrations/20260515183931_geography_boundary_foundation.sql`).

## Common mistakes
- Adding an ambiguous alias without a word-boundary check or co-occurrence guard —
  "George" (Western Cape) is already the riskiest entry in the province map; treat it
  as the cautionary example.
- Regex-escaping forgotten on new aliases containing punctuation — use the existing
  `escapeRegExp` helper.
- Querying `province_tags` with `cs` (contains) when you mean `ov` (overlaps any).
- Writing display names ("KwaZulu-Natal") into the column instead of snake_case codes.
- Making the tagger async or throwy — ingestion depends on it being sync and safe.
