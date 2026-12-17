# Retrieval build plan: AI Search plus Decision reranking

Written 10 December 2026, after the R0 measurements. **Not scheduled.** This work keeps its
slot in the agreed order: Phase 3.7 (M1 to M7), then Phase 3.6 (party statements), then
retrieval. Twitter/X (3.5) may also come before it, which is still to be confirmed. This
document records what we measured and how the build should go when its turn comes, so the
work starts from evidence instead of rediscovering it.

Companion documents:

- `retrieval-quality-plan.md`: the R0 to R6 work order and the rules.
- `decision-models-research.md`: how decision models work and the four variants measured.
- `r0/search-and-rerank-matrix-2026-12-10.md`: the full combination table.
- `r0/baseline-2026-12-09.md`: the baseline.

## 1. What we know (measured 9 and 10 December, read-only)

All figures are on the frozen 112-question R0 set (`r0/questions-v1.json`, 10 classes). 0.01
is one question.

| Setup | Hit@5 | Hit@10 | MRR | Correct chunk in top 50 |
|---|---|---|---|---|
| PULSE today (Postgres hybrid, DeepSeek keywords) | 0.76 | 0.82 | 0.64 | 98 / 112 |
| Postgres hybrid + Decision-1.1 | 0.85 | 0.87 | 0.76 | 98 |
| Postgres hybrid + Cohere Rerank 3.5 | 0.84 | 0.87 | 0.75 | 98 |
| AI Search hybrid, no reranker | 0.76 | 0.88 | 0.65 | 110 |
| AI Search + semantic ranker | 0.93 | 0.97 | 0.83 | 110 |
| **AI Search + Decision-1.1** | **0.96** | **0.96** | **0.83** | 110 |
| AI Search + Decision-1.1 + Cohere (RRF) | 0.96 | 0.97 | 0.84 | 110 |

What follows from it:

1. **The first stage sets the ceiling.** `match_knowledge_chunks` ANDs every extracted keyword
   in its full-text leg (`websearch_to_tsquery`). One wrong keyword and the chunk drops out.
   AI Search scores the whole question with any-term BM25 and English stemming, fused with
   the same vector. That alone puts a correct chunk in the top 50 for 12 more questions.
2. **A reranker is what moves the right chunk to the top.** It adds about 9 points of Hit@5 on
   either first stage. Which reranker matters little: Decision-1.1, Cohere and the semantic
   ranker sit within about 3 points of each other, and stacking them gains one question at
   most.
3. **Decision-1.1 is the reranker to use.** It matches or beats Cohere on every first stage.
   It runs in South Africa North, is already deployed, costs USD 0.042 per million input
   tokens, and had no throttling. Cohere on Bedrock needed sequential calls with back-off.
   The prompt wording does not matter: four variants landed within 0.02 of each other. The
   batched form (one request per question with up to 20 passages) costs about USD 0.0006
   per question. It was measured on the Postgres candidates only, so measure it on AI
   Search before choosing it (step B4).
4. **A score floor removes noise.** On AI Search + Decision, dropping chunks below
   probability 0.1 halves the chunks sent (10 to 5.1). It still keeps a correct chunk for
   95% of questions, against 96% without a floor. The floor's value must be set against
   answer quality, not this table alone.
5. **Two questions fail everywhere** (r0-001 and r0-036). No first stage finds them. They are
   content problems for R5 (chunk headers) and R6 (structured tables), not search problems.
6. The semantic ranker's free plan is 1,000 queries a month, which is too few for
   production. A paid plan is a founder decision, so the design uses the semantic ranker
   only as an optional fallback order.

Evidence, with SHA256SUMS, is in `~/openpulse-evidence/r0-20261209/`. The scripts are in
`scripts/retrieval/` (`r0-*.py`, `r0-*.sql`, `r0-*.mts`). The test index `kc-shadow-r0` on
`srch-openpulse-prod` holds a copy of the 54,587 chunks as of 10 December. It is a test
artefact, not the production index.

## 2. Principles for the build

These set the tone, and each one is a rule, not a preference.

1. **Postgres stays the source of truth.** AI Search is a derived read index. Nothing is ever
   written to the index that cannot be rebuilt from `knowledge_chunks`. A full rebuild is a
   routine, scripted operation.
2. **Never worse than today.** Every new stage has a deterministic fallback to the stage
   before it:
   - Decision fails → AI Search order.
   - AI Search fails → today's `match_knowledge_chunks`.

   A failure is logged and counted. It is never silent, and never shown to the user.
3. **Measure, then ship.** Every step reports R0 before and after. The step that tunes on R0 v1
   is confirmed on a held-out R0 v2 that was frozen before tuning. A step that does not
   improve R0 is reverted, not tuned until it looks good.
4. **Evidence first in the prompt.** Better retrieval is wasted while prompt trimming still
   deletes knowledge chunks first (the 4 Nov defect). R1 ships before or with this build.
5. **Same contracts as today.** The document-type filter, `guardDocumentTypes`, the priority
   paths (Constitution chapter 9, manifestos, named titles), page citations and the grounding
   rules all behave exactly as they do now. Only the source of ranked candidates changes.
6. **Least privilege, no keys.** Managed identities with data-plane roles. No admin keys in
   app settings, and no keys in code or logs.
7. **Shadow before switch.** The new path runs alongside the old one on real questions before
   it answers any.
8. **Every production step needs Lunga's yes:**
   - creating the index
   - role assignments
   - enabling the sync job
   - the shadow flag
   - the cutover
   - deleting the test index

## 3. Target design

```
question
  ├─ (unchanged) entity, article, PMG and memory context
  └─ knowledge leg
       1. embed question (text-embedding-3-small, unchanged)
       2. AI Search hybrid: full question text + vector, top 50,
          filter document_type when the caller asks for classes
       3. Decision-1.1 rerank: top 20 or 50 (decided in B4), one request,
          timeout bound, probability per chunk
       4. order by probability, apply floor, cap per document unit
       5. priority paths + guardDocumentTypes (unchanged)
  fallbacks: 3 fails → order from 2;  2 fails → match_knowledge_chunks (today)
```

**Index (`kc-v1`, served through the alias `knowledge`).** Fields:
- `id`
- `parent_document_id`, `canonical_source_id`, `chunk_index`
- `title`, `source_title`, `institution`
- `document_type` (filterable)
- `published_at` (filterable and sortable)
- `source_url`, the citation fields PULSE renders, and `classification_status` (filterable)
- `content`, with the `en.microsoft` analyzer
- `embedding` (1536 dimensions, HNSW cosine)

The semantic configuration uses title plus content. The schema lives in the repo as code
and is created by a plan/apply script. Rebuilds go to `kc-v2` and the alias moves over,
with no downtime.

**Sync (scheduler Function App, managed identity, Search Index Data Contributor):**
- **Incremental.** `knowledge_chunks.updated_at` is not maintained by a trigger today, so
  an incremental sync cannot trust it. Step B2 adds either an update trigger or a small
  change table that the release pipeline already writes through. The sync then upserts
  changed rows every 15 minutes, and the document release pipeline requests a sync for
  the unit it just published.
- **Nightly reconciliation.** Compare the id sets in Postgres and the index, which takes
  seconds at about 55k ids. Upsert anything missing and delete anything orphaned. Hard
  deletes happen today in `lib/ai/knowledge-loader.ts` and
  `scripts/ingest-canonical-documents.ts`, so only reconciliation catches them.
- **Health.** Log the count difference and the lag. If the difference is not zero for
  more than 24 hours, raise an alert, using the existing job-monitoring pattern.
- **Paging rule learnt on 10 December.** Page by the uuid primary key, and build JSON
  only for the page. Ordering by `id::text` made each 1,000-row page take three minutes
  instead of 30 seconds.

**Search adapter (`lib/knowledge/`).**
- Add `searchKnowledgeIndex()` next to the RPC leg in `search.ts`. It returns the same
  `RankedResult` shape, so assembly, the priority paths and the guard are untouched.
- The backend identity gets Search Index Data Reader on the index only.
- The flag `KNOWLEDGE_RETRIEVAL=postgres|shadow|index` defaults to `postgres`.

**Reranker (`lib/knowledge/rerank.ts`).**
- It calls Decision-1.1 on `openpulse1-api-resource`, using the variant B4 selects.
- Passages are capped at about 3,000 characters each.
- A hard timeout (start at 2.5 s, set from shadow latency) and one retry on 429 or 5xx.
  After that, fall back.
- It logs the probabilities, the token count and the latency per request, but no
  passage text.

**Keyword extraction.** AI Search does not need the DeepSeek keywords, and that call was the
slowest context stage on 4 Nov (about 4.5 s). B5 measures whether the knowledge leg can drop
it. Other callers keep it until each one is checked.

## 4. Work order (when the phase starts)

| Step | What | Owner | Gate to pass | Needs |
|---|---|---|---|---|
| B0 | **R0 v2**: about 150 new questions frozen before any tuning, covering the same 10 classes plus "no answer in corpus" questions (to test the floor). Add the answer-level pack from `tools/pulse-acceptance`. | chief engineer | Set frozen with SHA-256; v1 rerun reproduces 10 Dec numbers within one question | embedding calls (cents) |
| B1 | **R1, prompt trimming**: evidence first, budgeted against the 14,000-token ceiling | executor | Diagnosed 4 Nov requests keep their knowledge chunks; no regression in acceptance pack | deploy yes |
| B2 | Index as code (`kc-v1` + alias), change capture for `knowledge_chunks`, sync Function, nightly reconciliation, health alert | executor | Rebuild from empty matches Postgres count and id set exactly; deleted rows disappear within a night; local DB test for the trigger | migration yes, index yes, role yes, job enable yes |
| B3 | Search adapter behind `KNOWLEDGE_RETRIEVAL`; parity tests for type filters, guard and priority paths | executor | Unit and DB tests green; R0 via the adapter reproduces the script numbers | review |
| B4 | Reranker module; choose batched-20 vs pairwise-50 on AI Search candidates; set the floor with answer-level checks | executor builds, chief engineer measures | AI Search + Decision ≥ 0.93 Hit@5 and ≥ 0.80 MRR on v1 **and** v2; no class below today's; floor chosen from answer checks | paid-call yes (under USD 2) |
| B5 | Shadow mode in production: both paths run, Postgres answers; log both top-10 id lists, latencies and fallbacks; measure dropping DeepSeek keywords from the knowledge leg | executor | Two weeks of real questions; fallback rate under 1%; added p95 latency within the agreed budget; weekly diff review | shadow flag yes, deploy yes |
| B6 | Cutover: flag to `index`; Postgres path stays as fallback for 30 days | Lunga decides | Shadow gates met; R0 and acceptance pack rerun on production | cutover yes |
| B7 | Clean up: delete `kc-shadow-r0`; review whether Lunga's personal Search Index Data Contributor role is still needed; update skills `openpulse-pulse-internals` and `openpulse-document-release` | chief engineer | Skills match the shipped path | delete yes |

After B6, R3 (publisher names and dates), R5 (contextual chunk headers, re-embed and re-index)
and R6 (structured election tables and routing) continue on the new stack, each measured on R0.

## 5. Risks and how the design handles them

| Risk | Handling |
|---|---|
| Index lags Postgres, so a newly published document cannot be cited | Release pipeline triggers a unit sync; lag metric; nightly reconciliation; fallback search still sees Postgres |
| Hard deletes leave orphans in the index | Nightly id-set reconciliation deletes them; count alert |
| AI Search or Decision outage | Deterministic fallbacks to today's path; counted, never shown to the user |
| Overfitting to 112 questions | Held-out v2 frozen before tuning; changes must pass both |
| Floor too high drops the only evidence | Floor set from answer-level checks and "no answer" questions; per-question minimum of one chunk when any score is above zero is an option to test |
| Latency added to every question | Timeout bound; shadow measures p95; dropping the keyword call may pay for it |
| Semantic ranker free quota | Not in the main path; optional fallback order only |
| Basic tier limits (15 GB storage, 5 GB vectors) | 54,587 chunks use a small share; recheck before R5 re-index and before election-results chunks are loaded |
| Document-type filter leaks | AI Search `$filter` on `document_type` plus the unchanged `guardDocumentTypes` |

## 6. What exists today and must not be mistaken for production

- Index `kc-shadow-r0`: a test copy, loaded by `scripts/retrieval/r0-search-index.py`, with no
  sync. Delete it in B7 at the latest.
- Lunga's user account holds Search Index Data Contributor on `srch-openpulse-prod`, granted
  10 Dec for the test load.
- The Bedrock rerank-only IAM user and its Key Vault key were used for the Cohere comparison.
  If B4 confirms Decision, decide whether to keep them.
- The Postgres firewall rule names the workstation IP of the day. That's normal, and not part of this work.

### Article length weighting

When article retrieval is tuned, retain headline feeds for awareness and test a lower ranking weight for headline evidence (under 60 content words) against medium (60–699) and full (700 or more) articles at comparable relevance and freshness. Treat an unmeasured tier as unknown. Prefer corroborated reporting for factual answers and never use length alone to establish authority. Compare recall, source diversity and citation quality by tier on the frozen evaluation set before enabling a weight.
