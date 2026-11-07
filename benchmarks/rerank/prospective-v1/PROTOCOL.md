# Prospective v1 — proposed evaluation protocol

**Status: PROPOSED. Not approved. Not active in any live run.**
Written 2026-09-13. The live stage runs no prospective case, and no offline tool
applies these criteria to paid output, unless `prospective-v1/APPROVAL.json`
names an approver and the exact hashes of this file and `manifest.json`.

This protocol does **not** replace the original experiment. The 2026-09-11 rules,
labels, frozen inputs, calibration output and ledger are unchanged, and a live run
always reports the original protocol's result on its own (`src/decision.ts`).

## 1. Question and endpoint

**Question:** does ordering evidence with Cohere Rerank 3.5 (C), instead of D1's
deterministic ranking, deliver better evidence into the assembled request?

**Endpoint:** the passages the request actually carries, each judged against the
case's own question.
- Not rank position.
- Not whether an article reached the request without a passage.
- Not answer quality, which needs a separate generation evaluation.

## 2. The four conflicts it resolves

| Conflict in the earlier criteria | Resolution here |
|---|---|
| R1's required improvement and V2-B made a positive combined verdict unreachable. R1 has 3 labels among 52, and every order that gives its target a passage changes an unlabelled passage. | **R1 is diagnostic.** Its Cohere output was observed on 2026-09-12, so it cannot be a blind decision case, and it is not relabelled. Improvement must come from cases selected by rule and labelled before any Cohere output (`SELECTION.md`). V2-B is withdrawn. |
| "Geography-only" was charged as a distractor even on a broad provincial question (H1). | **Content class does not decide topic.** Relevance to the case's own question does. A Western Cape event is relevant to "What is happening in the Western Cape today?". Content class decides only the wrong-province check, for province-scoped questions. |
| Different orders were treated as different evidence quality (V2-A). | **Evidence is measured per repetition.** Two orders that deliver the same passages are the same evidence. Order and passage-set stability are reported; only a difference in delivered evidence can change a verdict. |
| An unlabelled passage was treated as a reason to stop, whether or not it mattered. | **Unknown is bounded, not guessed.** Decision cases must have every candidate judged. An `uncertain` judgement spans both possibilities. A verdict stands only if it holds however every unknown resolves; otherwise that dimension is unresolved. |

## 3. Categories, kept apart

### A. Completeness and execution

- **Completeness:**
  - every decision case has all planned repetitions (5) recorded;
  - no attempt was refused before sending;
  - the ledger did not stop.
- **Execution:** every sent attempt that failed is listed with its reason.

A fallback's evidence is D1's own, which is what production would deliver. It
cannot count as a regression or as an improvement. An improvement case needs every
repetition to succeed.

**Effect:** incomplete data or execution failures make the outcome `inconclusive`.
They never make it negative.

### B. Relevance and evidence delivery

For each passage, from its judgement (`RUBRIC.md` for new cases):

| Contribution | Certain (lower bound) | Possible (upper bound) |
|---|---|---|
| Relevant evidence | relevant, deciding content in the window (`yes`), and the whole window delivered | also: window `partial`, a truncated passage, or relevance `uncertain` |
| Noise | `not_relevant` | also: `uncertain` |
| Wrong province (province-scoped questions only) | content class `municipal_other_province` or `wrong_province_content` | also: content `uncertain` |

`partial` relevance is neither evidence nor noise.

**Change from D1 to C in one repetition:**
- A passage both requests deliver with the same possible contribution cancels, because its unknown resolves the same way in both.
- Every other passage adds its own bounds.

The result is a bounded change `[lo, hi]` for relevant evidence, noise and wrong-province passages.

| Per repetition | Condition |
|---|---|
| evidence `improved` | relevant `lo > 0` |
| evidence `regressed` | relevant `hi < 0` |
| evidence `non_regressed` | relevant `lo ≥ 0` |
| noise or wrong-province `increased` | `lo > 0` |
| noise or wrong-province `not_increased` | `hi ≤ 0` |
| otherwise | `unresolved` |
| proven no gain | relevant `hi ≤ 0` |

**Per case, over all repetitions:**
- `regressed` — any successful repetition proves a regression in evidence, noise or wrong-province delivery.
- **Improvement case** (feasible):
  - `improved` — every one of the 5 repetitions succeeded and proved improvement, with noise and wrong-province not increased;
  - `not_improved` — every repetition succeeded and proved no gain;
  - otherwise `unresolved`.
- **Non-regression case:** `non_regressed` if every repetition proved non-regression with noise and wrong-province not increased; otherwise `unresolved`.

**Feasibility** is fixed before any Cohere output, from labels and D1's tiers alone:
- An improvement case is feasible only if some order *within D1's tiers* would deliver more certain relevant evidence than D1 does.
- C can reorder only within tiers, so an infeasible case cannot show improvement and is judged for non-regression instead.

### C. Ranking stability

Per case, descriptive only:
- distinct orders across successful repetitions;
- distinct delivered passage sets;
- distinct per-repetition verdicts.

A regression in any single repetition is still a regression (section B).

### D. Latency and cost

Descriptive only:
- latency is measured from the local machine to us-east-1 over five samples and says nothing about production;
- cost is the reserved search-unit upper bound per case.

Neither enters the outcome. A production decision would need latency measured
from the deployment region and a cost acceptance, each approved separately.

## 4. Outcome

Precedence, first match wins:

1. `no_improvement_or_regression` — any decision case `regressed`; or data are complete and every feasible improvement case is `not_improved`.
2. `inconclusive` — completeness problems, execution failures, or any decision case `unresolved`.
3. `improvement_supported` — at least one feasible improvement case; all of them `improved`; every other decision case `non_regressed`.
4. `non_regression_only` — no feasible improvement case, and every decision case `non_regressed`.
5. Otherwise `inconclusive`.

`improvement_supported` means C delivered more relevant evidence on every feasible
improvement case, in every repetition, however unknowns resolve, without more noise
or wrong-province passages, and with no regression elsewhere. It says nothing about
answer quality, production latency or cost.

## 5. Scope

| Role | Cases | Judgement source |
|---|---|---|
| Improvement | New cases meeting SELECTION.md S1–S4. **None qualified at T = 2026-09-12 23:11:21 UTC.** | `prospective-v1/labels/` |
| Non-regression | P-western_cape, P-gauteng, P-kwazulu_natal, P-eastern_cape (new, S1–S3 without S4) | `prospective-v1/labels/` |
| Non-regression | R2a, R2b, R2c, H1, N1, J2 | `labels/extension-v1/` (proposed; needs approval) |
| Non-regression | J1 | J2's extension rows for the same three byte-identical articles |
| Non-regression | S1–S5 | Constructed: designated content labels; the council decision relevant, the appeals and the KwaZulu-Natal councillor story not relevant |
| Diagnostic, reported only | R1 (Cohere output observed); G1 (no question-specific relevance judgements); K1, K2 (Q2 ranking only; the answer rests on session history) | — |

The proposed content-class corrections (`labels/review/`) are not applied by
default. Validation shows they change no outcome or verdict, because none moves
an article into or out of the wrong-province family.

## 6. What the pre-registered scope can and cannot conclude

- **It has no feasible improvement case.** The only undelivered reportable municipal articles at T fail on one of two grounds:
  - they sit outside the tiers C can reorder (Free State: `out_of_area`; Gauteng's 251-character Pikitup teaser: `recency`);
  - or their pool fails S3 (Free State, Limpopo).
- **Best achievable outcome:** `non_regression_only`. The paid run can show that C does not make evidence worse on 16 decision cases. It **cannot** show that C improves evidence delivery.
- **Reachability**, shown on real pools in `validate/prospective-protocol.spec.ts`:
  - `improvement_supported`, using a demonstration scope that designates H1 (a feasible case) as an improvement case;
  - `no_improvement_or_regression`, by a regression and by proven no gain;
  - `inconclusive`, from an unknown judgement, an execution failure and incompleteness.
- **To test improvement,** a feasible improvement case must first be selected by rule and labelled before any Cohere output. That needs another read-only capture under `SELECTION.md` at a later instant, which is a separate approval.
