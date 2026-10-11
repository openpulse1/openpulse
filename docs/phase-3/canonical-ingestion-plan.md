# Phase 3 — Canonical Ingestion Plan

## Current closeout — 11 October 2026

**Document publication and live mention enrichment are complete. Phase 3 remains
open for PMG completion and ongoing official-source coverage.** The September record below is historical;
its 27-document block and corpus counts no longer describe the current release.

I reconciled the frozen October release with the current source register and
applied the reviewed mention metadata after production authorization:

- All 98 source-register identities are covered by the release, together with
  ten additional identities: 108 identities, 152 prepared document parts,
  225 publication units and 53,837 chunks.
- The release manifest and frozen register hashes match their recorded bindings.
  The publication verification records complete independent row, page,
  provenance and embedding checks. The released commit is
  `c42a8ecc8572042c575aa5a416fe2e43935d3fd9`.
- The live database holds 53,935 chunks, including 98 unchanged retained rows,
  and zero staged chunks. All 53,837 released rows have assessed enrichment,
  with 117,890 entity, topic and province assignments. Source text, physical-page
  citations, provenance and embeddings are preserved. Numeric reliability remains
  0.50 and classification remains `review`. Both publication and enrichment gates
  are independently verified.
- Every prepared document part has a source URL. The original working register
  still has incomplete metadata; the hash-bound release and stored provenance
  carry the publication bindings. Unknown publication dates remain unknown.

Evidence: `/home/lunga/openpulse-acquisition/2026-10-10-document-release/`
contains `release.json`, `publication-verification.json` and the ingestion
journal. The read-only closeout queries are preserved in
`/home/lunga/openpulse-acquisition/2026-10-11-phase3-audit.json`.

### Remaining completion requirements

1. **PMG completion.** The latest inspected daily window completed seven of eight
   content types. `daily-schedule` remains `running`, while the parent exhausted
   three attempts. I reproduced a deadline defect: child completion used the
   expired data client. The local candidate gives child bookkeeping the parent's
   reserved completion client. Its successful regression is local evidence;
   release and natural-cadence verification are outstanding.
2. **Recurring gazettes and commission announcements.** PMG, government speeches
   and news feeds, and five institutional scrapers exist. The checked collector
   and scheduler sources have no dedicated recurring government-gazette or
   judicial-commission announcement collector. Frozen gazette and commission
   documents in the released corpus do not complete recurring coverage.

The enrichment preparation entry point is
`scripts/prepare-knowledge-enrichment.py`. It uses a pinned release and a pinned
snapshot of established entity identities, writes reviewable proposals with
exact text spans, and makes no provider calls or database writes. Its controlled
topic vocabulary and conservative mention rules require review. Unknown identities
remain outside the canonical registry, and numeric reliability is not inferred
from source authority.

### Enrichment applied and verified on 11 October

I prepared, applied and verified assessed metadata for all 53,837 passages. The
frozen proposal package is
`/home/lunga/openpulse-acquisition/2026-10-11-phase3-enrichment-v5/`:

- 16,419 passages have known entity matches, 44,859 have topic mentions and
  35,992 have province mentions. These overlapping counts measure passage
  mentions, not document applicability or classification accuracy.
- Generated citation headers are excluded using the original source-unit
  offsets. Place-name fields and municipality suffixes do not establish a
  reference to a person. I removed 59 such person matches; content, page
  bindings, topic tags and province tags were unchanged.
- A pinned policy distinguishes eight institutions and organizations from their
  historical canonical `political_party` types. It preserves the original
  entity types in each proof and does not alter the canonical entity registry.
- The independent verifier checked every passage, all 225 units, all 108 source
  identities and 117,890 evidence spans against frozen content and physical pages.
  Categorical source profiles remain tied to the frozen register. Numeric scores
  remain uncalibrated; no score or accepted classification is invented.

The guarded application commands are prepared separately in
`/home/lunga/openpulse-acquisition/2026-10-11-phase3-enrichment-application-v5/`.
Every command is pinned to its verified publication run and package hash. The
reviewed migration source is `20261011084012_knowledge_enrichment_bindings.sql`.
It updates metadata for one complete unit atomically, refuses conflicting tags
or changed source bindings, and makes an exact retry a no-op. For subsequent
portable prepared releases, it also requires bound metadata in staging before
promotion and copies it into the published rows before building search text.

The bindings migration and metadata backfill are **applied and independently
verified in production**. The migration service recorded the bindings migration
as `20261011100958`; the original local source timestamp and frozen hash are
retained in its receipt. A separate lookup index, remote version `20261011101154`,
resolved full-table passage validation scans. The repository migration filenames are aligned with those remote versions for
release, with SQL bytes matching production history exactly. Historical source
files are preserved in the release artifacts and the frozen application manifest
is unchanged. Neither migration is to be applied again. No source text was republished and no embeddings were regenerated.

Every unit passed exact metadata readback, protected-field fingerprints and
search-vector comparison. The final batched census matched the frozen metrics,
all 98 retained rows were unchanged, and staging was empty. The final receipt is
`live-application-verification.json` in the v5 application directory. The execution
and recovery boundary is recorded in
`docs/phase-3/knowledge-enrichment-closeout-2026-10-11.md`. The application publisher
and PMG changes remain local, uncommitted and unreleased.

The founder confirmed on 11 October that the curated X account list does not yet
exist. The immediate work order is to apply the reviewed tags, finish the current
closeout, then work on entity discovery while the founder researches X. This
allocation does not rewrite the canonical roadmap. PULSE answer improvements and
internal product testing remain after Phase 4.

## Historical repair and implementation record — 23 September 2026

**Status: Phase 3A is ACTIVE; manifesto repairs are complete.** State refreshed
live on 2026-09-23 after the seven remaining promotions.

The staging migration `20260814170000` **is applied** — recorded exactly once in
`supabase_migrations.schema_migrations`. An earlier revision of this document
said it was unapplied; that was stale and is corrected here.

What is done:

- staging migration `20260814170000` applied and verified
- the eight-manifesto repair dry run executed twice with identical results:
  8 documents, 302 replacement chunks, 0 quarantined, 0 skipped, 0 errors
- the dry run was reproduced on 2026-09-23 with the same 302-chunk distribution
- GOOD (`KB-023`) was promoted on 2026-09-01 as run
  `d68d605d-e718-4363-9570-fae18e64f186`. Its nine chunks are embedded and
  searchable, indexes 0..8. On 2026-09-23 I verified the approved PDF hash,
  normalised-text hash and all nine chunk hashes against production. Preserve
  this completed repair. The register records it as `present_healthy` /
  `leave_unchanged`.
- the other seven manifestos were promoted on 2026-09-23: Al Jama-ah 18 chunks,
  MK Party 19, IFP 20, ANC 27, Patriotic Alliance 34, FF Plus 35 and EFF 140.
  Production holds 880 chunks across 21 documents, eight promoted runs and
  no staged rows. All eight repaired documents have contiguous indexes, stored
  text matching its hash labels, embeddings and search vectors. Their approved
  file bindings match the promoted runs. The register records all eight as
  `present_healthy` / `leave_unchanged`, retaining the bindings and run provenance.

What is NOT done, and keeps Phase 3A open:

- live retrieval verification of the repaired corpus is outstanding
- approved new-document ingestion (`new_ingest`, 27 rows) is outstanding

The repair lane is complete. The 27 new-ingest rows remain blocked; completing
the repairs does not complete all canonical ingestion or authorise broader
ingestion. The repair phase now selects no documents, and explicit requests to
republish any of the eight repaired manifestos are refused before credentials load.

### Implementation and execution state on 2026-09-23

- **Code.** The reviewed implementation is committed locally as `2f780ab` and
  has not been pushed. The database repairs are live; this does not claim an
  application deployment or live validation of the optional class filter.
- **Register.** All eight repaired manifestos read `present_healthy` /
  `leave_unchanged`, with run ids in their notes and approved source bindings
  unchanged. Completed repairs are excluded from further ingestion.
- **Single-document execution.** `--execute` takes exactly one `--source-id`. The
  document is prepared locally (hash, parse, quality gate, limits) before any
  credential loads. A read-only preflight then refuses a live run, a fresh run of
  an artifact that is already promoted (`ALREADY_PROMOTED` — replaying that run's
  promotion would be a harmless no-op, but a fresh run re-embeds and republishes
  identical content), and content that is already live. After promotion the
  runner re-reads every row with all columns. Each target row must hold the
  prepared text (its stored text is hashed, never the `content_hash` label), the
  staged embedding, a search vector and every field promotion writes; every
  other row must match a digest over all of its columns, including its id.
  `scripts/run-canonical-repair.ts` runs documents one at a time and stops at
  the first runner or logging failure.
- **Class filtering.** `searchKnowledgeBaseHybrid` accepts an optional
  `documentTypes` filter applied to every path: the RPC, the broad scan, and the
  Constitution and manifesto fallbacks, plus a final guard that counts any leak.
  An empty or unknown filter throws before any query. Without a filter, results
  and every issued query are byte-identical to the previous code on sixteen
  questions. No caller passes a filter yet — wiring the agent is a separate change.
- **Filtered RPC.** Migration `20260923190000` adds
  `match_knowledge_chunks_by_type` beside the existing function, which is left
  untouched. It ranks exactly within the requested classes, because a class
  condition on the HNSW-served scan starved a rare class in testing (0 of 5 rows
  reached). Verified against PostgreSQL 17 with pgvector: 22 of 22 checks,
  including privileges, rollback and parity with the existing function.
  **Not applied** — it needs a separate, explicit, by-name application.
- **Offline retrieval gate.** `__tests__/document-retrieval-gate.test.ts` runs the
  real search assembly over 62 byte-verified passages — the approved repairs plus
  healthy production excerpts, including GOOD, ActionSA, DA, the Constitution,
  POPIA and the GNU statement. Support counts only when the delivered content
  holds the expected evidence. Vectors are supplied rather than learned, so the
  gate proves plumbing and filtering, not semantic embedding quality.
- **Production execution.** The seven single-document runs completed, with
  Al Jama-ah checked separately as the canary and EFF last: 614 → 880 rows.
  Each runner verified the target and compared every other row before and after.
  The execution plan estimated 9 logical embedding batches and about 213k input
  tokens, with a conservative 108-attempt retry envelope and no dollar cap.
  The completed runs are not approval to repeat publication.

`lib/knowledge/embed.ts` remains a live production dependency of
`/api/knowledge/upload`, so changes under this phase are not documentation-only.

> ## ⚠ Release hazard — do not run `supabase db push`
>
> Production's latest recorded migration is `20260907030000`. Staging and
> retention migration membership were rechecked live on 2026-09-23:
>
> | Version | What it does | Applied |
> | --- | --- | --- |
> | `20260811140507` | **Destructive.** Calls `purge_expired_agent_data()` against live `agent_query_log` and `agent_queries` rows. Both tables are live and grow with traffic, so no row count is quoted here — read the current counts immediately before any decision | **No** |
> | `20260814170000` | Adds canonical ingestion staging. Creates structures only; moves no data | **Yes** |
> | `20260829011657` | Adds the durable cron execution ledger | **Yes** |
>
> The hazard is unchanged and still live. `20260811140507` sits below later applied
> migrations by timestamp but is itself still unapplied, so `supabase db push`
> would still run the **destructive retention purge**. That purge is a separate
> founder decision that has not been taken and is gated on a legal retention
> policy.
>
> Every migration must therefore be applied **explicitly by name**, and only
> after separate founder authorisation — which is how `20260814170000` and
> `20260829011657` were applied. Retention is neither modified nor executed by
> this work.

## Why this exists

Eight party manifestos were identified as truncated. Before the September repairs,
the ANC manifesto held four chunks and the EFF five, against a 260-page source.
They now hold 27 and 140 chunks respectively. The repaired corpus has 880 chunks
across 21 documents, while the local library holds 80 PDFs.

This plan records those repairs and the gates for extending the corpus without
repeating the extraction failure at larger scale.

## What the dry run established

A write-free extraction pass over all 80 library PDFs plus 12 repaired sources
processed 77 documents and skipped 3.

### 1. The extraction quality gate does not work

`MIN_EXTRACTED_CHARS = 500` is an absolute floor. It cannot distinguish a short
document from a broken one:

| Document | Pages | Chars | Chars/page | Old gate |
| --- | ---: | ---: | ---: | --- |
| Zondo Part 3 IV | 274 | 883 | 3 | passes |
| Zondo Part 2 VI | 506 | 5,172 | 10 | passes |
| Zondo Part 4 Vol II | 290 | 13,859 | 48 | passes |
| Zondo Volume 01 | 874 | 1,489,181 | 1,704 | genuinely good |

Six Zondo volumes and two immigration white papers would have entered production as
successful ingestions. Every healthy document exceeds 600 chars/page; every broken
one falls below 150. The replacement gate is density-based with a quarantine band,
and quarantined documents are never silently accepted.

### 2. The corpus was built by a different chunker

The healthy 2,846-character average comes from `chunkText` in `lib/knowledge/chunk.ts`
(400 target words, 50 overlap). Chunk *n* spans `[i-50, i+400)` while `i` advances
by 350, so the first chunk is ~400 words, later chunks ~450, the stride is 350 and
**effective adjacent overlap is approximately 100 words**. That yields ~2,835
characters per chunk and summed chunk text at 128.6% of document text. Both figures
match production exactly, and the comparison has since been executed: ActionSA 148
generated vs 148 stored, DA 42 vs 42.

The repair script imports `chunkPlainText` from `lib/ingestion/pmg.ts`
(1,200 chars, 150 overlap), which produced ~1,045-char chunks in the dry run — 2.7x
finer. Mixing granularities inside one corpus skews hybrid retrieval by chunk count
rather than relevance: the EFF at 309 fine chunks would outrank ActionSA at 148 coarse
ones on chunk volume alone. On the governing party and official opposition that is
indistinguishable from a political finding.

**Decision:** repair with `chunkText`, recorded as `chunking_version = chunk_text_v1`.
No corpus-wide re-chunking migration is required — the healthy corpus is already
self-consistent and the repaired documents join it at the same version.

### 3. Folder position must not imply disposition

`--phase=all` walks folders and types unknown files as `report` by default. It would
sweep in 15 party-funding disclosures and both IEC result sets, which belong to the
structured Election Intelligence subsystem, and would re-chunk 13 currently healthy
documents. Inclusion is now register-driven and fails closed.

### 4. Existing ingestion limits bound the work

`MAX_DOCUMENT_CHUNKS = 500` and `MAX_DOCUMENT_PAGES = 500` are enforced, and
`embedBatch` throws above the chunk limit. All eight manifestos fit under either
chunker, so the repair is unblocked. Zondo Volume 01 (1,423 chunks / 874 pages),
SAPS (972), AGSA (658) and Budget Review (644) exceed them. These are security
limits and are not to be raised; those documents are split by volume instead.

## Register

`docs/phase-3/canonical-source-register.csv` — one row per local document.

| Disposition | Count |  | Storage mode | Count |
| --- | ---: | --- | --- | ---: |
| new_ingest | 27 | | canonical_chunks | 36 |
| structured_defer | 16 | | structured_defer | 16 |
| leave_unchanged | 19 | | pending | 15 |
| quarantine_ocr | 11 | | structured_companion | 10 |
| repair_replace | 0 | | retain_until_migration | 2 |
| split_required | 4 | | discovery_only | 2 |
| retain_until_migration | 2 | | | |
| discovery_only | 2 | | | |

81 rows, 37 columns. Extraction status: 68 passed, 8 quarantined on low density,
3 failed outright, 1 in the manual-review band, 1 not yet attempted.

Eleven documents carry `quarantine_ocr` and need OCR before they can be
reconsidered — the disposition is `quarantine_ocr`, not `exclude`, because the
sources are authoritative and the failure is extraction, not eligibility.

My Vote Counts is recorded as independent civil-society analysis and must never
inherit IEC authority from its folder location.

### Manual-review gate

One row (KB-063, the 2023 immigration white paper at 668 chars/page) sits in the
review band. Only `passed` extraction proceeds automatically. A review-band
document is excluded from selection and refused again at extraction time unless
`review_approval` reads `approved`, so it reaches neither the embedding provider
nor the database. It is reported by source id on every run rather than silently
omitted.

## Sequence

1. Density gate, register-driven inclusion, atomic promotion, embedding batching.
2. Repair the eight manifestos with `chunkText`, verified per document.
3. Retrieval filters and regression harness.
4. Bounded new-ingest batches by domain.

Broad ingestion stays blocked until step 3. Embedding roughly 10,000 chunks costs
about five cents, so cost is not the gate — evidence quality and retrieval precision are.

That block is enforced in code, not only in this document. `selectCanonicalWork()`
requires `retrieval_eligibility = eligible` on every row it returns, in addition to
the disposition, storage-mode and review gates. Every `new_ingest` row in the shipped
register is currently `blocked`, so `--phase=new` selects nothing at all; without
that gate the disposition alone would select 26 rows the register has not cleared
for retrieval. Marking rows eligible is the deliberate act that opens step 4, and it
cannot happen until the retrieval filters and regression harness of step 3 exist.

## Safety implementation (Phase 3A)

### Atomic promotion

`supabase/migrations/20260814170000_add_canonical_ingestion_staging.sql` adds
`knowledge_ingestion_runs`, `knowledge_chunk_staging`, `promote_staged_document()`
and `abandon_stale_ingestion_runs()`. A run stages a complete document, and
promotion validates the whole staged set *before* the previous version is
touched. Everything happens in one transaction, so any raise unwinds the swap.

### Verified compatibility with the real table

The behaviour suite runs against a fixture carrying production's **actual**
constraints and trigger, not a reduced stand-in: `knowledge_chunks_document_type_check`
(13 values), `knowledge_chunks_ingestion_method_check` (5 values),
`knowledge_chunks_classification_status_check`, and the `knowledge_chunks_fts_trigger`
function verbatim, plus representative existing rows.

That reconciliation found a defect that would have failed every promotion in
production: the migration wrote `pdf_parse_v1` into `ingestion_method`, which the
constraint rejects. Promotion now writes `manual` — the value every existing row
uses — and keeps parser and chunker readable in `ingestion_version` as
`pdf_parse_v1+chunk_text_v1`, with both also stored as separate columns on the run.
Reverting that change and re-running confirms the constraint fires.

Register document classes are richer than the production vocabulary, so an explicit
reviewed mapping converts them (commission/implementation/annual reports → `report`;
statistical releases and analysis → `research_document`; gazette notices →
`policy_document`). The staging table carries a CHECK mirroring the production
constraint, so an unmapped class fails when staged rather than at promotion, and the
constraint is never widened.

Guarantees, each verified against PostgreSQL 17.11 with pgvector in an isolated
container:

- staged count must equal the recorded expected count;
- indexes must cover exactly 0..n-1, with duplicates blocked by a unique
  constraint rather than a check;
- an all-identical chunk set is refused as a broken extraction;
- documents over 500 chunks cannot even stage;
- one live run per document title, enforced by a partial unique index;
- promotion locks the run row and takes an advisory lock on document identity;
- replaying a completed promotion is a no-op, not an error;
- stale runs are abandoned and their staging rows removed without touching
  production;
- both functions are SECURITY INVOKER with an empty `search_path`, executable by
  `service_role` only; browser roles hold no grant on either table;
- the staging tables share `knowledge_chunks`' browser isolation — RLS on, zero
  policies, nothing granted to `anon` or `authenticated` — but `service_role`
  access is deliberately **narrower**, not identical. Production's default ACL
  grants `service_role=arwdDxtm` on every new table in `public`, so the migration
  revokes that inherited grant in full and re-grants exactly SELECT, INSERT,
  UPDATE and DELETE. TRUNCATE, REFERENCES, TRIGGER and MAINTAIN are withheld:
  staging holds unpublished text in flight and needs row access only. The
  existing `knowledge_chunks` ACL is left untouched;
- promoted rows satisfy every production CHECK and the FTS trigger populates
  `fts`, leaving rows searchable;
- a failed promotion leaves the previous document byte-identical.

Rollback is four `drop` statements, listed at the foot of the migration, and the
order is load-bearing: `knowledge_chunk_staging` holds the foreign key to
`knowledge_ingestion_runs`, so staging is dropped first. The `ON DELETE CASCADE`
on that key cascades row deletion, not table deletion, so dropping runs first
fails on the still-existing constraint.

**Rollback is not safe at any point.** It is permitted only while no ingestion
run exists, no staged row exists, and no promoted chunk references a run — no
`knowledge_chunks` row carrying a matching `ingestion_batch_id`, and none with
`ingestion_version = 'pdf_parse_v1+chunk_text_v1'`. After a promotion, the
promoted rows are ordinary chunks and survive the drop, but the run they point
to does not, so their provenance becomes unresolvable. The rollback script
asserts all three conditions and aborts the transaction if any fails.

### Approved-source hash invariant

Every row eligible for canonical ingestion carries three binding fields:
`ingestion_source_root` (`library` or `repaired`), `ingestion_source_path`
(relative to that root) and `ingestion_source_sha256`.

The executable path resolves **exactly one** approved artifact. There is no
candidate list and no filename convention — previously it guessed between `_OCR`,
`_REPAIRED`, `_GS_REPAIRED` and primary files and took the first that extracted,
which meant an unreviewed file could be ingested. The eight repairs now name their
artifacts explicitly, and those are the same eight that produced the accepted
302-chunk dry run.

Resolution is fail-closed and ordered so nothing acts on unverified bytes:

1. reject an unknown root; only the two configured roots exist;
2. reject absolute paths and traversal;
3. resolve the real path and prove it is still inside the root — this defeats a
   symlink escape that a lexical check cannot see;
4. read the file once into a buffer;
5. hash that same buffer and compare for exact equality with the register;
6. raise `SOURCE_FILE_HASH_MISMATCH` **before** parsing, embedding or any database
   access.

A single changed byte therefore stops the document, and the run header records
`source_root`, `source_file_path` and `source_file_hash` alongside the existing
`source_content_hash`, which remains the hash of the *normalised extracted text*
rather than the file. The migration constrains the root vocabulary and requires a
lowercase 64-character SHA-256.

### Failed staging cleanup

A failed run previously left its partially inserted staging rows behind
indefinitely. Both layers now clean up:

- on script failure, staged rows for that run are deleted while the run header is
  kept as the audit record. Cleanup or status-recording problems are reported
  separately and never mask the original error;
- `abandon_stale_ingestion_runs` clears staging rows for old **failed** runs as
  well as abandoned ones, and preserves the failed headers.

`knowledge_chunks` is never touched during failure cleanup.

### Production surface of the embedding change

`lib/knowledge/embed.ts` is **not** ingestion-only. `embedBatch` is a live
dependency of `/api/knowledge/upload`, so the batching, retry and ordering changes
affect that production route as well as this pipeline. Its existing route tests are
part of the required regression set for that reason.

### Register-driven ingestion

`scripts/ingest-canonical-documents.ts` no longer walks folders. It loads the
register, validates it, and refuses to run if any row is missing, duplicated,
malformed or self-contradictory. Parsing is structurally strict and covered by
tests: the header must match the expected 37 columns exactly with no duplicates,
every row must have exact arity, an unterminated quote raises rather than being
guessed at, storage modes must be known, and `local_path` must be library-relative
— absolute paths and traversal are rejected. Only `repair_replace` and `new_ingest` rows
whose storage mode permits canonical publication **and whose `retrieval_eligibility`
reads `eligible`** are selectable; every other
disposition is a boundary the script will not cross. Extraction quality is
assessed per document class on density, alphabetic ratio and repetition, and a
poor extraction is quarantined rather than published. Writes go exclusively
through staging and promotion.

## AnyDoc evaluation (planning only — no dependency added)

`firecrawl/anydoc` (MIT) is a candidate replacement for the current pdf-parse
extraction path. Nothing has been installed and no decision is made here.

Six of ten Zondo volumes, two immigration white papers and three further
documents fail or barely survive extraction today, so a better parser is worth
measuring. The benchmark must be no-write and run against the existing parser on
the same inputs:

| Case | Why |
| --- | --- |
| ActionSA manifesto | Healthy baseline; production holds 148 chunks to compare against |
| MK Party OCR variant | Already-OCR'd source; tests handling of OCR output |
| Zondo Part 2 VI | 506 pages yielding 10 chars/page today — the clearest failure |
| 2017 immigration white paper | 121 chars/page; a second independent failure |
| A table-heavy statistical release | Tables are where extraction quality usually diverges |

Record per document: characters extracted, chars/page, alphabetic ratio,
repeated-line ratio, wall-clock time, and whether the density gate would pass.

**AnyDoc performs no OCR.** Scanned pages would still yield nothing, so any
document that is image-only needs a separately approved local OCR stage before a
parser change helps it. Adoption follows benchmark evidence, not preference.

## Open items

- Resolved: the chunker comparison ran inside the repository and confirmed
  `chunkText` against production — ActionSA 148 generated vs 148 stored, DA 42 vs
  42, expansion ratios 1.282 and 1.280 against the predicted 1.286.
- Resolved: the eight repairs now hold 302 chunks under `chunk_text_v1` (EFF 140, FF Plus 35,
  Patriotic Alliance 34, ANC 27, IFP 20, MK Party 19, Al Jama-ah 18, GOOD 9),
  every one inside the 500-chunk ceiling. EFF at 140 sits alongside ActionSA's
  148, retaining the same chunking convention as the healthy corpus.
- Publication dates, source URLs and official index URLs in the register are unpopulated.
- Parliament currently seats more parties than the 14 assumed here and in the party
  statements schema; that gap is unresolved.
