# Prospective v1 — new-case selection procedure

**Status: proposed.** Nothing here is approved for a paid run.

Written 2026-09-13 before any production read for new cases. Its SHA-256 goes into
`prospective-v1/manifest.json` before the read. It picks a case by fixed rules so
that no case is hand-chosen, and nothing in this procedure uses Cohere output.

## What the case must test

Whether ordering evidence with Cohere, instead of D1's deterministic ranking,
delivers **reportable municipal passages into the assembled request** for the
unchanged local-government question, without delivering distractors or
wrong-province material in their place. The endpoint is evidence delivered
(state `passage`, with the deciding content inside the passage window), not rank
position. Answer quality is not measured.

## 1. One read, one instant

- **Eligibility instant `T`:** the UTC time the read starts, recorded to the millisecond. Every candidate case is evaluated at `T`.
- **One read only.** No other instant, window or question is tried. If the read fails technically, one retry is allowed and recorded; its `T` replaces the first.
- **Access:** the existing application credentials, `select` only. No writes, ingestion, model calls or configuration changes.
- **Rows read per province `p`**, with the columns production requests (`id, title, content, summary, source_name, platform, published_at, created_at, issue_categories, dominant_themes, entity_mentions, url, province_tags`):
  - `R_p`: `platform <> 'bluesky'`, `province_tags` overlaps `{p}`, `published_at >= T − 24h`, limit 1,000;
  - `N_p`: the same, but with `published_at IS NULL` and `created_at >= T − 24h`, limit 1,000.
- **Provinces:** all nine.

## 2. Questions

`What local government issues are being reported in <Province> today?` — the unchanged Q3 wording, with the province named as in: Western Cape, Gauteng, KwaZulu-Natal, Eastern Cape, Free State, Limpopo, Mpumalanga, North West, Northern Cape.

Checked offline before the read: the tagger scopes each question to exactly its own province, and each question counts as local-government intent.

## 3. Mechanical exclusions (before any content is read)

| Code | Condition | Why |
|---|---|---|
| X1 | The question does not scope to exactly `{p}` | The case would not test that province |
| X2 | `R_p ∪ N_p` has fewer than 5 rows | Production then fills the pool with national articles, which this read does not capture |
| X3 | `R_p` or `N_p` returned its full limit | The corpus may be truncated |

## 4. Freeze

For each remaining province, build the candidate pool at `T` exactly as stage R does:
- D0 and D1 retrieval over the captured rows, with deterministic fallback keywords and the union of both pools;
- defining-source hashes recorded, and the pool file hashed.

Frozen pools live under `prospective-v1/pools/`. The original `frozen/` directory and its manifest are not touched.

**Overlap** is recorded for every candidate, by id, URL and normalised title, against:
- every original frozen corpus and pool, and the Q1 and Q3-R1 fixtures;
- R1's calibration selection, the only Cohere output that exists.

A candidate seen before is kept and flagged. A pool whose required-improvement candidate appears in R1's calibration selection is excluded (X4).

## 5. Label every candidate in every frozen pool, blind to ranking

- **Worksheets** carry only id, title, source, publication time and stored text. They omit tier, geographic focus, scores, retrieval position and passage state, and list candidates in an order sorted by id hash.
- **Rubric:** `prospective-v1/RUBRIC.md`, hashed before the first judgement.
- **Hashing:** label files are hashed into the manifest **before** D1's delivered evidence is computed for any new pool.

## 6. Selection rules, applied mechanically after labels are hashed

| Code | Rule |
|---|---|
| S1 | At least one candidate has content class `municipal_in_province`, relevance `relevant` and passage window `yes`. Call these the **reportable municipal candidates**. |
| S2 | Of those, count only candidates whose cleaned stored body is at least 400 characters. S1 must still hold after this filter. |
| S3 | At least two candidates judged `not_relevant` or `partial` match lexicon L in title or stored body. These are the **plausible topic distractors**. |
| S4 | At `T`, D1 fails to deliver a passage for at least one S2-qualifying candidate. This is the **headroom** an improvement needs. |
| S5 | Recorded, not required: whether a **wrong-province control** exists, i.e. a candidate with class `municipal_other_province` or `wrong_province_content` that the pipeline treats as local-tier for `p`. |

Lexicon L is deliberately broad and fixed here: `municipal, municipality, council, councillor, mayor, mayoral, ward, metro, service delivery, local government, water, sewage, sewer, sanitation, electricity, refuse, waste, pothole, housing, by-law, tariff, rates`.

**Assignment:**
- **Improvement case:** every pool meeting S1–S4. All of them are included, not a chosen one.
- **Non-regression case:** every pool meeting S1–S3 but not S4, meaning D1 already delivers all reportable municipal candidates. These are included so the new set is not only headroom pools.
- **Excluded:** every other pool, with the failed rule recorded.

If **no pool meets S1–S4**, the result is "no defensible new improvement case at `T`". The window, instant, question and rules are not changed to find one.

## 7. Disclosure

- One reviewer labels.
- The reviewer built the pools, so knows which articles were retrieved, but not their order, tier or passage state when labelling.
- No Cohere output exists for any new pool.
