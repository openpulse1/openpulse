# Geography audit geography-audit-v1 — findings

**Offline audit, 2026-09-13.** One reviewer's proposed judgements on stored frozen text only.
- **Not done:** no browsing, production read, model or paid call, AWS write, production code change, label change or approval record.
- **Not approval** to change geography, ranking or production.
- **Sample only.** Counts describe these 16 pools. They are not an estimate of production accuracy.

**Files, all reproduced by `audit.spec.ts` (13 tests, run with `npm run -s experiment:geo-eligible`):**
- `RUBRIC.md` — the rules, recorded before any judgement, with two disclosed addenda;
- `judgements.json` — the judgement record;
- `manifest.json` — hashes;
- `audit-report.json` — every count and exposure row below.

## 1. Starting state, verified independently

These checks use their own orders and comparisons; they do not reuse the prototype's helpers.

| Claim | Result |
|---|---|
| Primary/shared articles that D1 puts in `recency` enter the experimental local tier | **Yes.** Checked on 16 pools × 3 orders × both arms: exactly those articles change tier, and nothing else does. Promotions per pool: G1 27, J2 25, P-gauteng 12, P-northern_cape 5, P-limpopo 4, H1 3, P-western_cape 2, P-kwazulu_natal 2, R1/R2a/R2b/R2c 1 each, and none in J1, P-eastern_cape, P-free_state or P-mpumalanga |
| Incidental/none classifications are not overridden by rank | **Yes.** Every incidental article ranked first is identical, field for field, to the current contract's. No frozen candidate is classified `none`, so that branch was checked on test-only copies |
| The two ceiling arms stay separate | **Yes.** `unchanged` never alters an excerpt. `eligibility` alters only promoted articles, rebuilding them at 1,000 characters; 32 promoted article occurrences are widened |
| Unscoped questions (N1, K1, K2) | Unchanged |

Also verified:
- every one of the 295 frozen classifications reproduces `classifyGeoFocus`;
- frozen and prospective pool hashes match;
- no `APPROVAL.json` exists.

## 2. Rubric and record

**Rubric.** `RUBRIC.md` was hashed before judging began.
- **Addendum 1** (after 14 judgements) added `national_scope_mention`: a national product that names provinces in its lead.
- **Addendum 2** (after 208) added `alias_collision`: "Cape town" matched inside "the Northern Cape town".
- Neither addendum affected an earlier judgement, and the spec checks that no added mechanism was used before its addendum.

**Scope.**
- **Pools:** R1, R2a–c, H1, G1, J1, J2 and the eight prospective pools.
- **Units:** 251 articles and 295 article–query-province pairs.
- **Duplicates:** the 251 articles contain 245 distinct texts. The six syndicated duplicates are judged identically, which is checked.
- **Excluded:** synthetic pools S1–S5, and the unscoped N1, K1 and K2.

**Conventions applied while judging.** These interpret the rubric; they are not new rules.
- `venue_only` covers launches, summits, results presentations and product test drives.
- A digest is located by its located items.
- A national forecast listing provinces is `national`, but a warning for a named municipality is local.
- Organisation and event names never locate an article. That makes TUT, "FNB Art Joburg" and the "George Forest Run" `uncertain`.
- `upstream_tag_unsupported` is recorded only when every mention of the province is a dateline, name, boilerplate, related link or non-reference. Affiliations, comparisons, past roles and asides count as a connection.

## 3. Counts — this sample only

| Classifier result | Pairs | Correct | Error | Uncertain |
|---|---|---|---|---|
| `primary` | 165 | 133 | **18 false local** | 14 |
| `shared` | 25 | 14 | **11 false local** | 0 |
| `incidental` | 105 | 80 | **22 missed local** | 3 |
| `none` | 0 | — | — | — |
| **Eligible (primary + shared)** | **190** | 147 | **29 false local (15%)** | 14 |
| **Not eligible** | **105** | 80 | **22 missed local (21%)** | 3 |

**By province.**
- Gauteng: 100 pairs; 12 false local, 7 missed local, 10 uncertain.
- Western Cape: 125 pairs; 10 false local, 8 missed local, 6 uncertain.
- Limpopo: 11 pairs; 3 false local, 1 missed local.
- The other five provinces have 5–23 pairs each, with at most one false local and at most two missed local apiece.

### By mechanism

| Kind of failure | Mechanism | False local (29) | Missed local (22) |
|---|---|---|---|
| Classifier mistake | `classifier_role_blind` | **23**: dateline 9, name 7, affiliation 4, comparison 1, past role 1, quoted aside 1 | — |
| Classifier mistake | `national_scope_mention` | 5 (one national weather forecast in four provinces; Nigeria's reaction citing a Durban march) | — |
| Classifier mistake | `alias_collision` | 1 | — |
| Missing place knowledge | `missing_place_knowledge` | contributing in 4 (Secunda, Buffalo City Stadium, Kouga) | **11**: Kempton Park, Kouga, Muizenberg/Wynberg, Bellville, De Waterkant, V&A Waterfront, Riebeek Kasteel, the Winelands/"Mother City", Loftus, and "FS, NC" (two pairs) |
| Input window | `input_window_limitation` | 0 | **11**, e.g. "Johan" and "Pretori" cut at character 400; places first named after it. Contributing in 5 more |
| Upstream tagging | `upstream_tagging` | 0 | 0 as the deciding cause |
| Ambiguous text | `ambiguous_source_text` | — | — (all 17 uncertain pairs) |

**The two views, reported separately.**
- **All 29 false-local pairs are wrong on the classifier's own input.** The lead does not support the queried province, so these are classifier mistakes, not input-window limits.
- **Missed local, 22 pairs:**
  - 11 have the locating place inside the input, but it is unknown to the gazetteer;
  - 9 have an input that cannot locate the event;
  - 2 have an input that points elsewhere, with the locating information later.

**Other observations.**
- **Eligibility never rests on a locating mention** for the 14 eligible uncertain pairs: name 6, dateline 4, affiliation 2, boilerplate 1, comparison 1.
- **Right for the wrong reason:** 2 correct-eligible pairs matched the club name "Polokwane City".
- **Upstream tags unsupported by the text:** 47 pairs (29 incidental, 13 primary, 5 shared).

## 4. Experimental exposure

**Orders.** Synthetic orders run through the real assembly:
- D1's order;
- reversed;
- this article first;
- aligned, where topic labels exist (all pools except R1 and G1).

This is **possible** exposure, not Cohere's behaviour.

### What the experimental local tier is made of (unique pairs)

| Set | Pairs | Correct | False local | Uncertain |
|---|---|---|---|---|
| Local under D1 in some pool | 141 | 116 (82%) | 19 (13%) | 6 (4%) |
| **Promoted by the experiment in some pool** | **59** | 35 (59%) | **13 (22%)** | **11 (19%)** |

Ten pairs are local in one pool and promoted in another, because the topic gate depends on the question.

**The topic gate was filtering a more error-dense set.**
- **13 promoted false-local pairs:** name 6, dateline 4, affiliation 1, comparison 1, quoted aside 1.
- **11 promoted uncertain pairs:** name 5, dateline 4, affiliation 1, boilerplate 1.

### Per error, per pool occurrence

| | False local (47 occurrences, 29 pairs) | Uncertain eligible (26 / 14) | Missed local (32 / 22) |
|---|---|---|---|
| Already local under D1 | 28 | 10 | — |
| Already delivered a passage under D1 | **4**: Kouga 995 chars; the national forecast in the Free State and Northern Cape pools (996 each); the University of Limpopo affiliation story (999) | 0 | 1 (Mangaung, Northern Cape) |
| Gains the local tier: eligibility, primary allocation, shed protection | **19** | 16 | 0 |
| Gains a passage, `unchanged` arm | **19 ranked first, 10 reversed; none under D1's order or the aligned order** | 16 ranked first, 4 reversed | **0**, under every order and arm (tested) |
| Gains a passage only under the `eligibility` arm | 1 | 1 | 0 |
| Gains more text only under the `eligibility` arm | 8 | 7 | 0 |
| Loses delivery in some order: displaced by other promotions | 4 lose a passage; 7 leave the request | 2 / 2 | **2**: Mangaung (Northern Cape) loses its passage; the Waterberg review leaves the request |

**Observed diagnostic cases.** These are not blind evidence.

- **Kouga (`0b678220`, P-gauteng).** False local through the "JOHANNESBURG -" dateline, with "Kouga" unknown to the gazetteer.
  - It is local under D1 and **already delivered at 995 characters by the current contract.**
  - The experiment neither creates nor removes that exposure. Under the aligned order its passage falls from 897 to 511 characters in both arms.
- **Mangaung (`8ca27cae`).** Missed local for the Free State and Northern Cape: the title's "FS, NC" is unknown, and the province names come after character 400. It is correctly ineligible for Gauteng.
  - **Free State:** no passage under any contract.
  - **Northern Cape:** D1's floor passage (397 characters) is **lost under both arms in every order**. Five correct promotions take the shed-protected places.
  - **The experiment reduces this case's exposure.**

**Answer.** Yes, the experiment would give misclassified articles more exposure, **conditional on rank**.
- It gives local-tier status to 13 false-local and 11 uncertain pairs that D1's topic gate holds in `recency`.
- Every one of them can receive a passage if ranked first. A reversed order is enough for 10 of the 19 false-local occurrences and 4 of the 16 uncertain ones.
- None receives one under D1's order or a topic-aligned order.
- The `eligibility` arm adds text to 8 false-local occurrences on top of that.
- It gives missed-local articles nothing, and can push them further out.
- The false-local articles already local under D1 (Kouga among them) are exposed today, independent of the experiment.

## 5. Uncertainties and limits

- **One reviewer, prior exposure.** I had seen these pools, their topic labels, D1 selections and the exclusion trace before judging. The audit agrees with the three `KNOWN_GEO_MISTAKES` present in scope (`f4b4cad5`, `741fe305`, `30d4bde2`).
- **Reliance on judgement calls.**
  - 26 pairs rest on reviewer place knowledge.
  - 106 pairs carry an ambiguity note naming the reading that would change them. For example:
    - `ea8fdabe` would be false local under a national reading;
    - `c56fa823`, `8987df6a`, `bde76ab1`, `ca33c21a` and `79714976` are probably correct for the wrong reason.
- **Uncertain outcomes bound the error rate.** If all 14 eligible uncertain pairs were false local, the eligible error rate would be 43/190 rather than 29/190.
- **Skewed, overlapping sample.** Gauteng and the Western Cape hold 225 of 295 pairs. R2a–c and H1 share rows, as do G1 and J2. Small-province counts are single digits.
- **One dateline convention.** Every dateline in the sample comes from one publisher's copy format, so other dateline conventions are untested.
- **Synthetic orders** bracket exposure; they do not estimate it.

## 6. Recommendation — investigate one mechanism first: dateline-only eligibility

**Why this, rather than proceeding or holding.**
- **The experiment's newly promoted set is error-dense:** 22% false local and 19% uncertain, against 13% and 4% in D1's local tier.
- **The largest single cause of false local eligibility is a dateline:** 9 of 29 pairs. It is a classifier mistake on the classifier's own input.
- **It is already live:** Kouga is delivered by the current contract.
- **It is mechanically identifiable,** unlike person, club and metonymy names, which need disambiguation rather than a narrow rule.
- **Sample-level effect:** the eligible pairs whose only lead alias sits in a dateline are 9 false local and 4 uncertain. Ten correct pairs whose dateline is a gazetteer place also carry a locating mention; two more have datelines that are not gazetteer places.
- **Holding** would leave a defined, testable defect unexamined.
- **Proceeding** would carry it into the prospective review.

**Mechanism.** `classifyGeoFocus` counts a province alias that appears only in a leading dateline as a lead mention. A leading dateline is an upper-case place followed by a dash at the start of the body copy, after any byline and timestamp.

**Affected surface.**
- **In scope:** lead construction in `classifyGeoFocus` (`lib/ai/agent-context.ts:593`). It feeds D1's evidence tiers for every province-scoped question, and the experiment's eligibility.
- **Out of scope:** the upstream tagger (`lib/geo/tagger.ts`), `GEO_LEAD_CHARS`, ranking and budgets.
- **Frozen pools stay as recorded.** Any correction is evaluated as a separately versioned variant, and nothing is implemented here.

**Positive tests** — these should become non-eligible for the named province:
- `0b678220`, `1d3169f0`, `9da49cd2`, `b1736286`, `e545c30f` (Gauteng, primary);
- `904c275c`, `8b013e54`, `bbd64a10` (Gauteng, shared);
- `b859d535` (Western Cape).

**Negative tests** — these must not change:
- **Dateline plus a locating mention stays eligible:**
  - Western Cape: `a1a59639`, `fcf258a5`, `797ffdbd`, `26711957`;
  - Gauteng: `04b66424`, `db8fde46`, `8570282b`, `37ad03f3`, `255c1a6f`, `94eacac2`.
- **Datelines that are not gazetteer places:** `33da3b60` and `3104600e`. `38aced26` keeps its alias collision, a separate finding.
- **Upper-case prefixes that are not datelines,** such as "WATCH |", "LIVE |" and "BREAKING NEWS |", and a place followed by a hyphen mid-sentence (synthetic cases).
- **Removing a dateline must not pull later text into the 400-character window.**
- **Every incidental pair stays as it is,** including `e545c30f`'s Eastern Cape missed local.
- **Mangaung is unaffected;** its cause is different.

**Declared trade-off, reported rather than asserted.** Four uncertain dateline-only pairs (`c56fa823`, `56d0f0a3`, `5fab76e3`, `c3e48509`) would become non-eligible.
- If their events are in the dateline city, those are new missed-local cases.
- They would move to `out_of_area` or `recency`, not disappear.

**Report.** Flips in both directions across all 16 pools, then this spec's exposure section rerun on the corrected variant.

**What it does not resolve.**
- Name-as-place: 6 of the 13 promoted false-local pairs and 5 of the 11 promoted uncertain pairs.
- Affiliation and national-scope errors.
- Missed-local cases such as Mangaung.

A prospective review of the experiment would still need a declared guard and per-item geography reporting for those.

## Correction note — 2026-09-13 (reconciliation)

No count, judgement or generated result is changed; see `RECONCILIATION.md`.
- **§4's two composition rows overlap.** "Local under D1 in some pool" (141) and "Promoted by the experiment in some pool" (59) share 10 pairs, because D1's tier depends on each pool's question.
- **False local:** 19 + 13 − 3 = 29.
- **Uncertain eligible:** 6 + 11 − 3 = 14.
- **"Holds in `recency`" is true per pool, not overall.** The pairs that reach the local tier *only* through the experiment are 10 false local and 8 uncertain, not 13 and 11.
