# Why the Pikitup and Mangaung articles cannot benefit from reranking

Investigation of 2026-09-13. **Offline only**: no paid call, production read,
label change or production code change. Reproduced by
`validate/exclusion-trace.spec.ts` (causal trace) and
`exploratory/geography-bounded.spec.ts` (exploratory alternative).

## 1. Causal trace

| Stage | Pikitup — `5f4743d6`, P-gauteng | Mangaung — `8ca27cae`, P-free_state |
|---|---|---|
| Stored text | 251 characters, carrying the facts: Pikitup's chair blames Johannesburg's centralised finance system for the waste-collection crisis | 4,064 characters. "Free State" at 473, "Northern Cape" at 488, "local government" at 650, "Mangaung" at 786 |
| Geography (`classifyGeoFocus`, `agent-context.ts:593`; lead = title + 400 characters, `GEO_LEAD_CHARS`) | **`primary`, correct** | **`incidental`.** The lead is national politics (Phala-Phala) and the title says only "FS, NC", which the tagger does not recognise. With 520 characters the lead would tag Free State and Northern Cape |
| Topic score | Term overlap **0**, municipal signal **0** ("city", "Pikitup" and "waste collection" are not in `MUNICIPAL_CUES`), and **not** returned as question-relevant | Overlap 4, municipal signal 4, question-relevant |
| Evidence tier (`classifyEvidenceTier`, `:580`) | **`recency`**: primary geography, but neither question-relevant nor overlapping | **`out_of_area`**: incidental geography, question-relevant |
| Candidate cut (`agent-prompt.ts:732–739`: tier, then score, then `slice(0, 8)`) | Retrieved, but sorted **28th of 40**, behind 12 local and 7 out-of-area articles. **Not in the request** | The whole pool of 7 fits, so it is in the request |
| Permitted reranking (`ranking.ts`: C keeps D1's tier) | Ranked **first** by C: still `recency`, still outside the request | Ranked first by C: still `out_of_area` |
| Passage allocation (`allocateExcerpts :276`; `shedExcerptsToFit :379`) | Not reached | Non-primary, with a 400-character ceiling (397). The three local passages use 1,448 of 3,000 characters, so the allocator serves it. The request is **5,541 estimated tokens against the 5,000 soft target**, so non-primary passages are shed first, down to the floor of three: **`omitted_for_budget`** |
| Counterfactual, test-only | With `question_relevant` true **and** C ranking it first, it is delivered whole (251 characters). Under D1's own order the same change is not enough: score 0 sorts it last among 13 local articles | Classified `shared`, it becomes local and is delivered. In the Northern Cape pool, which has fewer local passages, the same article survives as one of the three floor passages |

**Pikitup:**
- **Binding point:** the lexical topic gate inside the evidence tier.
- **Not the cause:** missing source text, geography, or budget.
- **Reranking:** the current contract cannot reach it by construction.

**Mangaung:**
- **Binding point:** a geographic classification miss at the 400-character lead boundary. It leaves the article non-primary, where a budget effect, the soft-target shed, removes its passage.
- **Reranking:** cannot reach it under any contract that respects geography, and should not.

## 2. The reranking contract

For a province-scoped question the evidence tier combines two different judgements:

1. **Geography** — is the lead about the named province? (`primary`/`shared` vs `incidental`/`none`)
2. **Topic** — did the question's words or a municipal cue match, or did retrieval flag the article? (`questionRelevant || overlapScore > 0`)

| Restriction | Protects | Assessment |
|---|---|---|
| Incidental or unscoped geography cannot be `local` | Local authority from a passing place mention; wrong-province municipal reporting kept non-primary | **A necessary boundary.** It should hold under any reranking contract. Mangaung is a classifier miss at the edge of that boundary; the remedy, if any, is geographic, not a ranking change |
| At most one out-of-area slot in the trim, and non-primary passages shed first | Local evidence from out-of-area material under budget pressure | Necessary, for the same reason |
| Primary geography with no lexical match falls to `recency`, below out-of-area | Nothing geographic; it preserves a **lexical topic judgement** | **Not a principled boundary.** It is the weak relevance judgement that semantic reranking is meant to replace, and C cannot revise it |

Two qualifications from the evidence.

**The geography boundary is leaky in the other direction.** A place name in the lead grants primary focus whatever role it plays (checked with `tagProvinces` on each lead):
- a **dateline** — the Kouga (Eastern Cape) story in Gauteng, through "JOHANNESBURG -", is local tier **and D1 delivers it**;
- a **quoted place** — Sasol Secunda (Mpumalanga) is primary for Gauteng via "People in Johannesburg…", and Secunda is not in the gazetteer;
- a **club name** — a Sundowns match in the Eastern Cape is primary for Limpopo via "Polokwane" in the headline;
- a **person's name** — the Currie Cup final in Kimberley is shared for the Western Cape via "George Whitehead", matching George.

**The topic gate currently filters some of these by accident**, along with headline-only and very short teasers, because they rarely match the question's words.

### What the experiment measures

The current C variant measures **"Does reranking within the existing deterministic tiers improve delivery?"**, not **"Does semantic reranking improve relevant evidence delivery?"**. Topic authority below the tier boundary stays with D1's lexical gate.

Census of the 13 province-scoped labelled pools:
- D1 leaves **10 relevant articles undelivered**.
  - **7** are local-tier H1 articles lost to the cut or budget. The current contract can reach these.
  - **1** is topic-gated (Pikitup).
  - **2** are geography-gated (Mangaung, and H1's `5938d58b`).
- Primary-geography articles in `recency` are common (Gauteng 12, J2 22), so the gate shapes many requests even where no relevant article is lost.

## 3. Exploratory alternative — NOT acceptance evidence

**Smallest alternative (`src/exploratory/geography-bounded.ts`, benchmark-only).** On a province-scoped question, primary or shared geography is `local` whatever its lexical match. Incidental and unscoped articles keep D1's tier. No article id or wording is referenced.

**Setup:**
- **Orders:** five synthetic rank orders (aligned, wrong-province-first, incidental-first, unrelated-local-first, thin-text-first) stand in for a reranker. None is model output.
- **Pools:** 10 labelled pools, run through the real assembly with the existing 3,000-character excerpt budget and token targets.
- **Judgements:** proposed judgements describe what each order delivers.

| Finding | Evidence |
|---|---|
| One paid order serves both contracts | The rerank request is byte-identical when every tier input is changed |
| The geography boundary holds | Only primary/shared articles are promoted; incidental-first orders and every Free State order deliver the same as the current contract |
| Benefit exists but is narrow | Aligned order: Gauteng delivers Pikitup (relevant +1 certain), but also an uncertain teaser, so under the prospective bounds noise and wrong-province are unresolved. The other 9 pools deliver the same as the current contract |
| Wrong-province risk rises | Wrong-province-first: more certain wrong-province passages than the current contract in Gauteng, Limpopo, Western Cape and J2. Every extra item has primary or shared geography from a dateline, quoted place, club name or person's name |
| Unrelated local risk rises | Limpopo, unrelated-local-first: relevant falls (hi −1) where the current contract loses none |
| Thin-text risk rises | J2, thin-text-first: 2 headline-only passages and relevant −2, where the current contract is unchanged. Gauteng: 5 short passages totalling 553 characters |
| The current contract is not safe either | Unrelated-local-first already loses relevant evidence in 8 of 10 pools, inside the local tier |
| Budgets hold | Every request stays within the 14,000-token ceiling and the 3,000-character excerpt budget |

**Reading:**
- Lifting the topic gate is what lets a reranker decide topic at all.
- It also removes an accidental filter against thin text and dateline-driven geography errors.
- Whether that trade favours C depends on where real Cohere orders fall between the aligned and adversarial extremes. Synthetic orders cannot say.

## 4. Limitations

- **Two pools, one instant.** The traced articles come from one capture; the census covers 13 labelled pools, several sharing articles (R2a–c).
- **Proposed labels.** The judgements are unapproved, from one reviewer.
- **Crude orders.** Synthetic orders bracket behaviour; they do not estimate Cohere's.
- **Counterfactuals are test-only** edits to frozen pool copies, not proposed code.
- **Unverified geography fix.** The dateline and lead-window weaknesses are observed on these pools only; their production frequency is unmeasured.
- **No answer quality.** Evidence delivery says nothing about what a model then writes.

## 5. Recommendation (one bounded action)

**Propose a separately versioned reranking evaluation — geography-bounded reranking — pre-registered before the paid run, and scored from the same paid Cohere orders.**

Why this and not the alternatives:
- **Retaining the contract alone** leaves the intended question unanswered. The paid run could only show that reranking within D1's lexical tiers does not regress.
- **A narrow production tier correction now would be premature.** Removing the topic gate exposes the dateline, quoted-place and name-as-place geography errors and the thin-text passages that the gate currently filters. There is no evidence yet that a semantic ranker would demote them.
- **A geography fix for Mangaung** (lead window, abbreviations) is a separate classifier question. It is not evidence about reranking.

What it would cost and involve:
- **No extra search units.** The rerank request does not depend on tiers, so each paid repetition's order can be assembled under both contracts offline.
- **No new snapshot.** It uses the frozen pools and labels already recorded before any Cohere output.
- **Written before the paid run:**
  - the variant definition;
  - explicit guards on certain wrong-province, not-relevant and headline-only passages, using the prospective bounds;
  - a per-item report of promotions whose geography comes from a dateline, quoted place or name.

**Uncertainty it resolves:** where real Cohere orders fall between the aligned and adversarial extremes shown above — whether semantic ordering, given topic authority among geographically local articles, delivers more relevant evidence (Pikitup-type) without delivering the wrong-province and thin-text material the lexical gate now keeps out.

**What it does not resolve:**
- answer quality;
- production latency;
- the geography classifier's error rate in production;
- anything, until the billing gate and the pending approvals are cleared.
