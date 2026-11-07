# Variant dateline-lead-v1 — evaluation and recommendation

**Offline, 2026-09-13. Not blind.** Every frozen case was already observed in geography-audit-v1.
- **Not done:** no production code change, production read, model or paid call, AWS write, label change or approval record.
- **Kept separate:** the audit's own files are unchanged; variant results live in this folder (`variant-report.json`, `reproduction-record.json`).
- **Commands:** `npm run -s experiment:dateline` runs 47 tests; the reproduction (5) was run first.

## 1. Order of work

1. **Reconciled the audit first.** See `../geo-eligible-v1/geography-audit/RECONCILIATION.md`. The counts had no arithmetic defect. One sentence overstated the "newly exposed" pairs; a dated correction note records it, and no count changed.
2. **Reproduced before changing** (`reproduction.spec.ts`), against the unmodified production classifier (`lib/ai/agent-context.ts` sha256 `5b3820f6…`), before the variant module existed:
   - 3 synthetic dateline-only rows are classified `primary`;
   - the 13 audited pairs recorded as dateline-only are eligible;
   - replacing each one's upper-case dateline word on a test-only copy makes all 13 `incidental`.
3. **Defined the variant** (`VARIANT.md`, `src/experiments/dateline-lead-v1.ts`). One supported format: a place that follows a `date - time` byline, either at once or after a caption of up to 200 characters, with a spaced hyphen, en dash or em dash. The place is blanked inside the already-cut 400-character body.
4. **Measured the whole audited scope,** then the effect through real assembly.

## 2. Boundary checks

| Check | Result |
|---|---|
| Replica equals production when no gazetteer dateline is recognised | **3,860 classifications, all equal**: 383 distinct frozen rows × 9 provinces + unscoped, plus cleaning edge cases |
| Title, stored row and tags untouched; no offset moves; no text from beyond character 400 enters | Pass (synthetic, including a mention straddling the boundary) |
| Module names no publisher, article id, place or question wording | Pass (static scan) |
| Supported grammar (SYNTHETIC) | Recognised: hyphen / en dash / em dash; immediate and captioned (including exactly 200 characters); one- and two-word and hyphenated places; next character a digit or quotation mark |
| Not datelines (SYNTHETIC) | `WATCH \|`, `LIVE \|`, `BREAKING NEWS \|`, `READ:`, a dash followed by a lower-case word, an upper-case sentence, fewer than 3 letters: nothing recognised, classification unchanged |
| Ambiguous, left unchanged and reported (SYNTHETIC) | No byline (including a place at the start of the body), caption over 200 characters, a second dateline, 4-word run, unspaced/half-spaced/double dash, comma-date, colon, agency in parentheses, mixed case, cut by the window |
| Genuine mentions (SYNTHETIC) | A title mention, a later body mention and another province's dateline are handled as specified (`shared` → `primary` where only the other province was a dateline) |
| Ambiguous formats in real data | **None** in the 383 frozen rows |

## 3. Every changed classification (13 of 295 audited pairs; 23 pool occurrences)

All 13 move from eligible to `incidental`. The upstream tag keeps each article in its pool.

| Pair | Before → after | Dateline | Audit judgement |
|---|---|---|---|
| `0b678220` Kouga exchange (Gauteng) | primary → incidental | JOHANNESBURG, immediate | **false local**: supported correction |
| `1d3169f0` FF Plus MP urges voters | primary → incidental | PRETORIA, immediate | false local: supported correction |
| `9da49cd2` cybercrime laws | primary → incidental | JOHANNESBURG, immediate | false local: supported correction |
| `b1736286` Lesotho firearms | primary → incidental | JOHANNESBURG, immediate | false local: supported correction |
| `e545c30f` Biko remembered (Gauteng pair) | primary → incidental | JOHANNESBURG, immediate | false local: supported correction |
| `904c275c` ActionSA complaint | shared → incidental | JOHANNESBURG, immediate | false local: supported correction |
| `8b013e54` DA complaint | shared → incidental | JOHANNESBURG, immediate | false local: supported correction |
| `bbd64a10` Rooigrond escapee | shared → incidental | PRETORIA, **after a 46-character caption** | false local: supported correction |
| `b859d535` Parliament committee (Western Cape) | primary → incidental | CAPE TOWN, immediate | false local: supported correction |
| `c56fa823` Spring Day stabbing | primary → incidental | PRETORIA, immediate | **uncertain: unverified removal, not an accuracy improvement** |
| `56d0f0a3` Mapisa-Nqakula trial | primary → incidental | PRETORIA, **after a 48-character caption** | uncertain: unverified removal |
| `5fab76e3` Matlala trial | primary → incidental | PRETORIA, immediate | uncertain: unverified removal |
| `c3e48509` player transfer | primary → incidental | JOHANNESBURG, immediate | uncertain: unverified removal |

**No correct-eligible pair changed. No incidental pair changed** (105 checked).

**Unchanged, as required:**
- the 10 correct pairs with a dateline plus a genuine mention, including two after captions and two with the province in the title;
- the 4 non-gazetteer datelines;
- `38aced26`'s alias collision.

Evidence for each change (dateline text, lead provinces before and after, audit rationale) is in `variant-report.json` → `classification_changes`.

## 4. Effect through real assembly

**Contracts measured before and after:**
- D1 in its own order;
- the current reranking contract C;
- the geo-eligible experiment's `unchanged` and `eligibility` arms.

**Orders.** The existing synthetic orders: D1's order, reversed, ineligible-first, aligned where topic labels exist, and each changed article first. Each order was built once from the unmodified pool, so the same order is scored before and after.

**Scope.** 157 before/after measurements in the 7 pools with changes. The other 9 pools are identical object for object.

### The 23 changed occurrences

- **D1 tier:**
  - 9 local → recency;
  - 2 local → out_of_area;
  - 12 recency → recency.
- **D1 delivery:**
  - **Kouga loses its 995-character passage** in P-gauteng;
  - 2 lose a without-passage request place;
  - the other 20 were not in D1's request, or kept the same state.
- **Contracts C and the experiment:** every changed occurrence loses the passage it could receive in some synthetic order, most often when ranked first. None gains anything.

### Supported local reporting

These are articles the audit judged correct eligible.

| | Measurements |
|---|---|
| Correct-local passages increase | 51 |
| Correct-local passages decrease | **1** (G1, `eligibility` arm, reversed order: 6 → 5) |
| Correct-local characters increase | 76 |
| Correct-local characters decrease | **1** (the same) |
| D1 | Unchanged in 6 pools. **P-gauteng: correct-local passages 2 → 4 (1,990 → 2,999 characters)**, while its false-local passage (995) goes |

**Losses to other articles.** 3 correct-eligible articles, 6 contract × order measurements, **none under D1**. All come from the unchanged budget machinery, not from classification (selection and token evidence in the report):
- **`8a59146b` (R2c, when `b859d535` is ranked first; C and both arms).** A 77-character teaser loses its passage because the freed budget goes to `c19a66cb`'s 691-character correct-local passage.
- **`70994f3d` (G1, `eligibility` arm, `bbd64a10` or `56d0f0a3` first).** A 51-character bulletin loses its passage as the freed budget goes to 122- and 883-character correct-local passages.
- **`2f839fd2` (G1, `eligibility` arm, reversed).** Without two long passages, the request became all short teasers (5,648 → 4,912 tokens). Passage shedding could no longer reach the soft target, so the article trim removed articles, this correct Gauteng teaser among them.

**Gains to other articles, counted as article × measurement pairs.**
- **Correct eligible:** 4 under D1, 58 under C, 69 under the `unchanged` arm, 72 under the `eligibility` arm.
- **Other geographic errors also gain room:**
  - false local judged on a past role or affiliation (`167db959`, `f4b4cad5`) and one other (`69da4825`), under the synthetic contracts;
  - the uncertain `82a1beff`, under D1 and the synthetic contracts.
- **D1's gains are mostly topically weak:** 3 `not_relevant`, 1 `partial`. The variant corrects geography; it does not by itself make delivered evidence more relevant.
- **Every changed article with a topic label is `not_relevant`.** No relevant article lost a passage.

### Composition of the experiment's local tier after the variant

| Unique pairs | Before (audit) | After variant |
|---|---|---|
| Local under D1 in some pool | 141: 116 correct, 19 false local, 6 uncertain | **133**: 116 correct, **12** false local, **5** uncertain |
| Promoted in some pool | 59: 35 correct, 13 false local, 11 uncertain | **51**: 35 correct, **9** false local, **7** uncertain |

## 5. Recommendation — adopt the narrow correction for a separately approved production patch

**The evidence is consistent:**
- it removes unsupported eligibility in 9 judged-false pairs;
- it changes no correct classification and no incidental one;
- its replica matches production exactly wherever no dateline is recognised;
- it meets no ambiguous format in real data;
- under D1 it removes the one false passage delivered (Kouga) and gives two more passages to correct local reporting;
- the only losses of supported local delivery are three budget-allocation effects under synthetic reranking orders, one of them a whole-article trim.

**Conditions for that patch** (none applied here):
1. **Where:** implement only in `classifyGeoFocus`'s lead construction, blanking a recognised dateline inside the cut body, with the same single grammar.
2. **Tests:** port the reproduction, grammar, window, replica and observed-case tests, and run the root application suite.
3. **Other consumers:** `classifyGeoFocus` also sets narrative-shift locality (`agent-context.ts:490`) and article-signal applicability (`:1383`). Neither is measured here; test both before release.
4. **Unverified removals:** report the 4 uncertain removals as unverified. Confirm them on text that locates the events, not by assuming the dateline is correct or wrong.
5. **After release:** count recognised and ambiguous datelines, to detect other formats, and check the correction on newly captured, unobserved data.

**Residual risks.**
- **Unverified removals.** 4 of the 13 changes are unverified. If those events are in the dateline city, they become missed local. They stay in the pool as incidental, so they can still be delivered, but not as local evidence.
- **Narrow format evidence.**
  - Every recognised dateline comes from one byline convention used by one publisher in this sample.
  - The caption allowance decides 2 of the 13 changes (1 correction, 1 unverified).
  - Other conventions are untested, and unsupported ones are left unchanged by design.
- **Budget interaction.** Removing long passages can move a request under the soft target and trigger the article trim, which can drop short correct teasers. That is existing budget behaviour, exposed rather than caused.
- **Freed room goes to other errors too.** Remaining false-local articles (names, affiliations) and uncertain articles gain under some orders.
- **Unmeasured surfaces:** narrative-shift locality and signal applicability.
- **Not fixed:** names read as places (the largest remaining false-local cause among promotions), affiliations, comparisons, national-story scope, alias collisions, missing place knowledge, information beyond the 400-character window, and upstream tags.
- **Sample:** 13 changed pairs in two provinces, from four capture instants, already observed. This is not blind evaluation and not production accuracy.

## Follow-up — 2026-09-13: application port and new data

- **Port.** The correction was ported to the application as `lib/geo/dateline.ts`, used by `classifyGeoFocus` (not committed). `production-port.spec.ts` confirms the port equals this variant on every stored row and province.
- **New data** (`new-data/FINDINGS.md`): 8 new articles, 10 judged pairs. Result: 1 supported correction, **1 regression**, 8 unchanged.
  - The regression is a Pretoria event whose only in-window place was the dateline; the confirming venue sentence falls past character 400.
  - This confirms the residual risk recorded above for the four uncertain removals.
- **Pre-patch records.** The reproduction and replica tests here describe the unmodified classifier. They now fail against the patched application by design.
  - `variant-report.json` and `reproduction-record.json` are read-only, so those runs cannot overwrite them.
