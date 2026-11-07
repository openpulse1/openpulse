# Reconciliation of the geography-audit-v1 tables

**Recorded 2026-09-13.** Reproduced by `reconciliation.spec.ts`, which writes `reconciliation.json`.
- **Independent recomputation:** the saved judgements and frozen pools are loaded through a separate loader (`src/experiments/audited-pools.ts`), and the result is compared with the audit's generated `audit-report.json`.
- **Nothing changed:** no judgement, audit count or audit report.

## 1. Why 29 false-local pairs, but "19 existing plus 13 promoted"

**No arithmetic defect.** The two tables count different things:

| Table (FINDINGS.md) | Key | Denominator | Scope |
|---|---|---|---|
| §3 counts | pair = `article_id \| queried province` | 295 pairs, each counted once | Classification is identical across the pools a pair occurs in (the spec refuses otherwise) |
| §4 "What the experimental local tier is made of" | pair | "Local under D1 **in some pool**" (141) and "Promoted **in some pool**" (59) | **The two rows overlap.** D1's tier depends on the question, so one pair can be local in one pool and `recency` in another |
| §4 "Per error, per pool occurrence" | pair × pool | 47 false-local occurrences, 26 uncertain-eligible, 32 missed-local | A pair counted once per pool it occurs in |

**The identity.** An eligible article is never `out_of_area`, so every eligible occurrence is either `local` or `recency`.

| Outcome | Local under D1 in some pool | Promoted in some pool | Both | Union (§3) | Promoted and never local under D1 |
|---|---|---|---|---|---|
| False local | 19 | 13 | **3** | **29** | 10 |
| Uncertain (eligible) | 6 | 11 | 3 | 14 | 8 |
| Correct eligible | 116 | 35 | 4 | 147 | 31 |
| **Eligible, total** | 141 | 59 | 10 | 190 | 49 |

**The three false-local pairs in both sets are Gauteng rows shared by G1 and J2.** Their tier differs only through the topic gate:

| Pair | G1 (local government question) | J2 (school applications question) |
|---|---|---|
| `69da4825` prison escape | `recency` (overlap 0) | `local` (overlap 1) |
| `bbd64a10` prison escape | `recency` (overlap 0) | `local` (overlap 2) |
| `8b013e54` ethics complaint | `local` (overlap 1) | `recency` (overlap 0) |

None is flagged question-relevant by retrieval. The lexical overlap alone decides.

**Occurrence counts.** 47 false-local occurrences = 28 in `local` + 19 in `recency`.
- The 28 cover the 19 "local" pairs.
- The 19 cover the 13 "promoted" pairs.

**Reporting defect, corrected by clarification only.** FINDINGS §4 says the experiment "gives local-tier status to 13 false-local and 11 uncertain pairs that D1's topic gate holds in `recency`".
- That is true per pool, but 3 of each set are local under D1 in another pool.
- Pairs that reach the local tier **only** through the experiment: **10 false local, 8 uncertain**.

The numbers in FINDINGS and `audit-report.json` are unchanged. A dated correction note is appended to FINDINGS.

**Other table semantics, stated for completeness.**
- `reviewer_place_knowledge_by_outcome` and `flagged_ambiguity_by_outcome` apply an **article-level** flag to each of that article's pairs. Their denominators are pairs whose article carries the flag.
- `d1_local_tier_delivered_a_passage` (per pool) has no denominator. It lists outcomes of the local-tier articles D1 delivered.
- "32 promoted article occurrences are widened" (§1) is counted in one order per pool (identity).

## 2. Unsupported upstream tags versus classification errors

| Stage | Input | What decides it | What a wrong value does |
|---|---|---|---|
| **Upstream tag** (`province_tags`, set at ingestion: `lib/ai/keyword-classifier.ts`) | `tagProvinces(title + " " + content)`, the **whole** stored text | Any gazetteer alias anywhere, in any role | **Candidate retrieval.** A province-scoped question filters on `province_tags` (`agent-context.ts:2111`, `:2224`), so an unsupported tag admits the article to the pool |
| **Geographic classification** (`classifyGeoFocus`, `agent-context.ts:593`) | Title + first 400 cleaned characters of summary, or content | The queried province's alias **in that lead** → `primary`/`shared`, **whatever the tag**. Otherwise the tag separates `incidental` from `none` | **Local eligibility.** A wrong `primary`/`shared` makes a non-local article eligible for the local tier |

**Measured on the 295 audited pairs.**
- **Tags drive admission.** Every pair's stored row carries its province tag: the pool admitted it on that tag. The current tagger reproduces every stored tag from title + content (295/295).
- **Removing the tag never changes eligibility.** On test-only copies, all 190 primary/shared pairs keep their classification; only the 105 incidental pairs become `none`.
- **Cross-tab** (unsupported tag = every mention of the province is a dateline, name, boilerplate, related link or non-reference):

| | Eligible | Not eligible |
|---|---|---|
| Tag unsupported (47) | 17 false local, 1 uncertain | 29 correct ineligible |
| Tag supported (248) | 147 correct, 12 false local, 13 uncertain | 51 correct ineligible, 22 missed local, 3 uncertain |

**Reading.**
- **Unsupported tags alone (29 incidental pairs)** cost pool places and at most one out-of-area slot. They cannot make an article local.
- **In the 17 false-local pairs with an unsupported tag,** the same non-locating alias sits inside the lead. The tag and the eligibility error are two consequences of one role-blind match: the tag over the whole text, the classification over the lead.
- **The other 12 false-local pairs have a supported tag.** Either a genuine connection exists elsewhere, or the lead's mention is locating for a national subject, but the reported event is not local.
- **Upstream tagging decided no audited error.**
- **A lead-only correction such as dateline handling changes eligibility, not retrieval.** The tag, and so the article's place in the pool, is unchanged.
