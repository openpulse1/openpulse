# Experiment geo-eligible-ranking-v1 — proposal and offline prototype

**Status: PROPOSED. Offline prototype only.**
- Not approved, not active in any live run, and not part of the original protocol or prospective-v1.
- Written 2026-09-13.
- No paid call, production read, label change or production code change was made.

## 1. The question and the boundary that changes

The benchmark's C variant reorders articles **within** D1's evidence tiers. For a
province-scoped question, D1's tier combines two judgements:

| Judgement | Source | Kept in this experiment? |
|---|---|---|
| **Geography**: is the lead about the queried province? | `classifyGeoFocus`, frozen in each pool as `geo_focus` | **Yes, unchanged** |
| **Topic gate**: did a question term or municipal cue match, or did retrieval flag the article? | `classifyEvidenceTier`: `questionRelevant \|\| overlapScore > 0` | **Removed among geographically eligible articles only** |

A geographically eligible article that fails the topic gate is `recency`, sorted
below out-of-area material, so no rank can bring it into the request. Because
of that, C cannot test whether semantic ranking improves on the lexical topic
decision itself.

**The change (`src/experiments/geo-eligible-v1.ts`).** On a province-scoped question, a geographically eligible article in `recency` becomes `local`, so the supplied rank decides topic among all eligible articles. That is the only change.

### Qualifying classifications

| `geo_focus` | Meaning (`agent-context.ts:593`) | In the experimental local pool? | Why |
|---|---|---|---|
| `primary` | The lead (title + 400 characters) names only the queried province | **Yes** | Reporting from the province |
| `shared` | The lead names the queried province and another | **Yes** | Still reporting from the province; production already treats it as local when topic matches |
| `incidental` | Tagged with the province, but the lead names somewhere else | **No**, keeps D1's tier (`out_of_area` or `recency`) | A passing mention must not earn local authority |
| `none` | Not tagged with the queried province | **No**, keeps D1's tier | No geographic claim |

A relevance score never establishes geographic applicability. The module reads
`geo_focus` from the frozen pool and never computes it from rank or text.
**A question naming no province is unchanged**: there the tier is purely topical
(`relevant`/`recency`), and removing it would remove every tier, which is a
different experiment.

### Preserved, and how

| Constraint | How it is preserved | Test |
|---|---|---|
| Tenant and time-window eligibility; province filter | Only frozen pool candidates are used, in their order; none is added or removed | `the experimental boundary` |
| Geographic classification and restrictions | `geo_focus` is read from the pool; non-eligible articles are byte-identical to the current contract under every order | same |
| Source provenance | Title, source, date and URL fields are untouched; rendered URL and source match the pool row | `budgets, provenance…` |
| Headline-only restriction | An article with no stored text has no excerpt, so it renders under RETRIEVED WITHOUT PASSAGE with derived entities withheld | `headline-only material…` |
| Candidate and passage budgets | Eight-article cut, 3,000-character excerpt budget, token ceiling and per-article ceilings all unchanged; checked on every pool, order and arm | `budgets, provenance…` |
| Original benchmark and all results | Nothing under `frozen/`, `labels/`, `out/`, `prospective-v1/` or `src/decision.ts` changes | `evaluation integrity` |

## 2. How rank interacts with the cut, excerpt ceilings and allocation

These interactions are consequences of the unchanged request builder
(`lib/ai/agent-prompt.ts`). They are stated here so no result depends on an
unstated allowance.

1. **The candidate cut.** Candidates sort by tier, then rank, and the first eight enter the request (`:732–739`).
   - Promotion enlarges the local tier (Gauteng 12 → 24, J2 16 → 41), so an eligible article must rank high among all eligible articles to enter at all.
   - Out-of-area articles sort after the larger local tier and are less likely to be among the eight.
2. **The excerpt ceiling is a declared arm, never a side effect.** D1 excerpts `local`/`relevant` articles at 1,000 characters and `out_of_area`/`recency` articles at 400.
   - `unchanged`: a promoted article keeps the 400-character excerpt of its D1 tier. This is the primary arm.
   - `eligibility`: a promoted article is excerpted at 1,000 characters, as production does for local articles. Measured J2 example, one promoted article ranked first: it takes 947 characters instead of 390, and the other passages lose 615 characters (2,610 → 1,995).
   - Pikitup's delivery depends on neither arm: its whole stored text is 251 characters.
   - **Correction:** the earlier exploratory variant (`src/exploratory/geography-bounded.ts`) always rebuilt promoted excerpts at 1,000 characters. That was an undeclared expansion; its results should be read as the `eligibility` arm.
3. **Allocation fills the budget; rank only orders it.**
   - Primary evidence (`local`/`relevant`) is served in rank order; non-primary evidence is served shortest-first from what remains (`allocateExcerpts :276`).
   - A low rank therefore does not exclude an article if budget remains. With an aligned order, the Gauteng request still delivers an uncertain teaser and the dateline-classified Kouga story (511 characters), because the relevant evidence is short.
   - Topic ranking rejects unrelated local material only where better eligible evidence fills the budget. Western Cape: a property-security piece loses its passage, and another unrelated article falls from 999 to 273 characters.
4. **Shedding protects primary evidence.** Under the 5,000-token soft target, non-primary passages are shed first, down to a floor of three (`shedExcerptsToFit :379`). A promoted article gains that protection; out-of-area passages lose ground relative to it.
5. **Historical articles share the excerpt budget.** They render through their own path, which the experiment does not touch. On these pools their passage states are identical under both contracts; only their display order differs.

## 3. Prototype results — synthetic orders, real assembly (`npm run -s experiment:geo-eligible`, 14 tests)

**Feasibility only. Nothing here shows how Cohere would rank any article.**

| Claim | Result |
|---|---|
| Pikitup can receive its stored passage when ranked highly | **Yes.** Ranked 1st or 3rd, under both arms, it renders its whole 251-character excerpt. Under the current contract the same orders leave it out of the request |
| Mangaung does not gain local authority from a high rank | **Yes.** Ranked first it stays `out_of_area` and `omitted_for_budget`; the selection record is identical to the current contract's |
| Unrelated local material can be rejected by topic ranking | **Yes, within allocation.** Western Cape: the unrelated passage D1 delivers is removed. Gauteng: leftover budget still reaches low-ranked unrelated and uncertain items |
| Wrong-province municipal material cannot become local evidence | **Yes, for articles geography classifies incidental.** Ranked first they stay `out_of_area`, passage ≤ 400 characters. **Not** for wrong-province articles geography already classifies primary (the Kouga dateline): those are local in D1 too. The experiment does not create them and cannot correct them |
| Headline-only material cannot become a reportable passage | **Yes.** The stored-headline-only article in R2a (no body), ranked first, renders under RETRIEVED WITHOUT PASSAGE with derived entities withheld; its rerank document is headline-only |
| Budgets and provenance remain intact | **Yes**, on 13 pools × 4 orders × 2 arms: ≤ 8 current articles, ≤ 3,000 excerpt characters, ≤ 14,000 estimated tokens, each passage ≤ its article's excerpt, URL and source matching the pool row |
| Logic names no article, organisation, place or question wording | **Yes** (static scan of the module's code) |

Also reproduced: the 2026-09-13 exclusion report's census.
- **10 relevant articles undelivered** by D1: 7 inside the local tier, 1 topic-gated, 2 geography-gated.
- **Eligible `recency` articles:** 12 in Gauteng and 25 in J2. The report's "22" for J2 counted primary geography only, excluding 3 shared.

## 4. Geography stays separate

**Mangaung is a geographic-classification limitation.**
- **Cause:** its 400-character lead names no province and its title's "FS, NC" is unrecognised, so it is `incidental`.
- **Not done here:** this package does not widen the lead window, add a place alias, or let a rank override geography.

**Smallest separate investigation: a geography-classification audit on the pools already frozen and labelled** (extension v1 and prospective v1; no new data, no production change).
1. For every candidate tagged with the queried province, compare `geo_focus` with the reviewer's primary-subject judgement (content class under rule P).
2. Record each disagreement by mechanism:
   - lead-window boundary;
   - unrecognised abbreviation;
   - dateline;
   - quoted place;
   - club or person name read as a place.
3. Count both error directions:
   - **false incidental** (reported from the province, classified incidental: Mangaung-type);
   - **false local** (primary or shared, subject elsewhere: Kouga, Sasol Secunda, the Sundowns and Currie Cup items).
4. For any candidate mechanism change (a longer lead, abbreviation handling, dateline stripping), compute the flips it causes in both directions.

**What distinguishes a general fix from a case-specific patch:**
- **General:** one mechanism reduces errors across several pools without creating new false-local cases.
- **Case-specific:** the change corrects only Mangaung, or trades it for new false-local errors, such as the passing-mention error `GEO_LEAD_CHARS` was bounded to prevent.

**Limitations of the audit:** its labels are proposed and single-reviewer, and every pool has already been observed, so it can direct a fix but cannot validate one blindly.

## 5. Evaluation integrity

- **Observed diagnostic cases** (`observed-cases.json`): Pikitup (`5f4743d6`, P-gauteng) and Mangaung (`8ca27cae`, P-free_state). Their offline recovery or non-recovery here is **not blind improvement evidence**, and neither can be an improvement case for this path.
- **Unchanged:** original labels, frozen pools, calibration output, ledger, prospective-v1 protocol, manifests and selection record. No `APPROVAL.json` exists.

### What a future prospective comparison would need before it could support adopting this path

1. **A separately versioned, hashed protocol** for this path, approved explicitly. It would fix in advance:
   - the module hash;
   - the primary ceiling arm (`unchanged`);
   - the outcome rules (as in prospective-v1: bounded unknowns, per-repetition evidence, separate completeness, execution, stability and cost categories).
2. **Blind improvement cases.**
   - Pools containing geographically eligible, topic-gated articles judged relevant, selected by a pre-registered mechanical rule and labelled before any Cohere output.
   - Feasibility is required under this path and recorded as infeasible under the current contract.
   - Observed diagnostic articles are excluded.
   - This needs a separately approved data selection. None is made here.
3. **Guards, decided in advance**, on certain passages of:
   - wrong-province content;
   - not-relevant material;
   - reviewer `headline_only` teasers that have stored text (the pipeline's no-body restriction does not cover these).
4. **Promotions reported per item** with the geography mechanism that made each article eligible, so dateline and name-as-place errors are visible rather than counted as topic wins.
5. **Both contracts scored from the same paid orders.** The rerank request does not depend on tiers, so this path adds no search units. The original protocol and prospective-v1 results stay reported separately.
6. **The geography audit in §4 completed first**, so the eligible pool's error rate is known.
7. **Gates already in force:** billing reconciliation and approval records.
8. **Outside this comparison:** answer quality needs a separate generation evaluation, and production latency needs measurement from the deployment region.

## 6. Remaining failure risks

- **Geographic misclassification becomes more exposed.** Topic-gated eligible articles include wrong-province material made primary by a dateline, a quoted place, or a club or person name. A reranker that ranks them highly delivers them as local evidence.
- **Substance-less teasers with stored text** (radio promos, livestream notices) can take passage slots when ranked highly. The no-body restriction does not cover them.
- **Leftover budget still reaches low-ranked items**, so noise is bounded by the budget, not by rank.
- **A larger local tier** pushes out-of-area material further from the request.
- **The `eligibility` arm** lets promoted long articles consume up to 1,000 characters, displacing other passages.
- **Synthetic orders bracket behaviour.** They say nothing about where Cohere's orders fall.

## 7. Recommended next phase (one bounded action)

**Run the offline geography-classification audit in §4**, on the pools already frozen and labelled, before writing any prospective protocol for this path.

- **Why first:** the prototype shows topic ranking can recover a topic-gated article without touching geography. Its largest remaining risk is geography itself, which this path trusts more than the current contract does (eligible topic-gated articles would become local on the strength of `primary`/`shared`).
- **Uncertainty it resolves:** how often those classifications are wrong in each direction, and by which mechanism. That settles two questions:
  - whether the eligible pool can be pre-registered as is, needs a declared guard or exclusion, or should wait for a general geographic correction;
  - whether Mangaung reflects a general fault or a single case.
- **Scope:** no production read, paid call, label change or production code change, and no case selection.
