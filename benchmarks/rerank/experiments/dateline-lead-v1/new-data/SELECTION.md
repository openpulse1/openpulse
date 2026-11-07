# New-data check for the dateline correction — selection procedure

**Recorded 2026-09-13, before any capture.** Its SHA-256 goes into `manifest.json` first.
- **Purpose:** one bounded, select-only production read, to see how the reviewed dateline correction behaves on articles not seen in any earlier phase.
- **Fixed:** the grammar was fixed before this procedure (`../VARIANT.md`), and it will not change after this sample is seen.

## 1. Capture — exactly once

- **Runner:** `snapshot.live.test.ts`, through `npm run capture:dateline:live`. It is gated by `RERANK_PRODUCTION_READ=1` and `RERANK_PRODUCTION_READ_SCOPE=articles:select`.
- **Access and client:** the existing credentials in `.env.local` and the existing HTTP-GET-only PostgREST client (`src/prospective/capture.ts`). There is no write verb, no request body and no RPC.
- **Query:** the same shape and limits as the 2026-09-12 prospective capture (`captureEligibleRows`). For each of the nine provinces:
  - `articles`, selecting the capture fields;
  - `platform <> 'bluesky'`;
  - `province_tags` overlapping the province;
  - `published_at >= T − 24h` in one query, and `published_at IS NULL AND created_at >= T − 24h` in another;
  - `limit 1000` per query.
  - T is the instant the runner starts.
- **One attempt only.** The runner refuses if any `snapshot-*.json` already exists in this folder. It is not rerun to obtain a different sample. If the read fails or its boundary checks fail, nothing is written, and the check is reported as not performed.
- **Freeze.** The output is written once. Its SHA-256, T and the read-finished time go into `manifest.json` before any row is evaluated.

## 2. Rows considered

**New rows only:** distinct article ids in the snapshot that are absent from every earlier frozen corpus. That means the two 2026-09-11 snapshot corpora, the 16 benchmark pools, the 8 prospective pools and the 2026-09-12 prospective capture.

## 3. Judged set — mechanical, fixed before any classifier is run

A new row is judged if its classifier body contains either of these:
- **(a) a byline timestamp:** `d{1,2}/d{1,2}/d{4} SP DASH SP d{1,2}:d{2}`;
- **(b) a dateline shape:** a run of upper-case words, at least three letters, followed by a single space, a hyphen, en dash or em dash, a single space, and then an upper-case letter, a digit or an opening quotation mark.

The classifier body is the first 400 cleaned characters of summary, or of content when the summary is empty.

Neither test runs the classifier or asks whether a place is in the gazetteer or anchored.

- **Pairs:** each judged row × each of the nine provinces in its `province_tags`.
- **Cap:** at most 120 articles. If more qualify, take every (b) row, then (a)-only rows in ascending id order until 120 are reached.

## 4. Judgement — before any classification is computed

- **Rules:** each judged article follows geography-audit-v1's `RUBRIC.md` with both addenda, on stored text only. That means event provinces, scope, non-locating places, borderline, reviewer place knowledge, rationale and ambiguity.
- **Order:** judgements are written to `judgements.json` and hashed into `manifest.json` before either classifier is run on any snapshot row.
- **Not blind:** the reviewer knows the grammar and will see datelines while judging.

## 5. Evaluation — after the judgements are hashed

- **Classifications:** for every judged pair, record the pre-correction classification and the corrected one.
  - **Pre-correction:** the benchmark replica's `baseline_focus`, proven equal to the unmodified classifier on 3,860 frozen classifications.
  - **Corrected:** the patched application `classifyGeoFocus`, checked to equal the variant's `focus`.
- **Change categories:**
  - judged false local → ineligible: supported correction;
  - uncertain → ineligible: unverified removal;
  - correct eligible → ineligible: regression;
  - any other change: reported.
- **Formats:** recognised and ambiguous dateline formats are reported across **all** new rows.
- **Non-informative result:** if no pair's classification changes, the check is reported as non-informative about the correction's accuracy. It still shows that no regression was observed.
- **No grammar change** follows this sample, whatever it shows.
