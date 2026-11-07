# Rerank benchmark — deterministic ranking vs Cohere Rerank 3.5

Corrected protocol, 2026-09-11. It supersedes the earlier plan in
`docs/pulse-rerank-benchmark-plan-2026-09-11.md` wherever the two differ.

**State:**
- Offline validation is complete; one live calibration request succeeded on 2026-09-12.
- The Marketplace agreement is available in the AWS account (ID kept out of the repo), verified on 2026-09-11 using `lunga-cli`.
- Exactly one Rerank request has been sent. Its ledger reservation is two estimated search units ($0.004); actual billing is not reconciled. Do not repeat calibration or reset the ledger.
- Testing authorisation is $50 total, not monthly. The harness retains its tighter $1 reservation cap; the initial calibration cap is $0.004. These estimates depend on the token-bound assumption below.
- After renewed login, the non-renewing $50 account-wide alert safeguard was created and read back: `OpenPulse-Cohere-Test-50-USD-AccountGuard`, 2026-09-12 through 2026-10-12 UTC, excluding credits and refunds, with alerts above $10/$25/$40/$50 to `openpulse1@gmail.com`. This is not Cohere-only billing attribution or an immediate cutoff; the existing $20 monthly budget is unchanged.
- 2026-09-13 (offline):
  - **The original protocol is restored.** Its measurement and live gate read only the sixteen pre-registered label files. Its decision reports the 2026-09-11 logic as coded next to the documented repairs; see [Original protocol decision](#original-protocol-decision-srcdecisionts).
  - **Withdrawn proposals.** Amendment v2 (proposed earlier the same day, never approved) is withdrawn. Extension v1 labels are kept but are proposed only, and no original computation reads them.
  - **A separate prospective protocol is proposed for review** in `prospective-v1/PROTOCOL.md`. It is not approved and not active.
  - **New-case preparation:** a single read-only production capture was taken at 2026-09-12 23:11:21 UTC. It yielded four new non-regression cases and **no defensible improvement case**.
  - **Label review:** the G1 vs extension disagreements are reviewed in `labels/review/`; proposed corrections are recorded, not applied.
  - **Nothing was sent to Bedrock.** The ledger, calibration artifact, frozen manifest and original label files are byte-identical to 2026-09-12.

### Calibration result, not a release decision

`out/calibration.json` records one successful R1 request with no fallback or retry, 1,683 ms from the local machine. The designated sanitation target changes from no passage under D1 to a 736-character passage under Cohere's ordering. The selected set also includes a factory-jobs teaser unrelated to municipal governance; only three of the 52 R1 candidates have pre-registered labels, so zero labelled distractor counts do not prove absence of distractors. No labels are changed after observing this result.

The G1 label hash stayed `2f31b6fddad67a0bdf7c94d3ed0d201ff52317532f64e224e94d9fd935788dca` before and after calibration.

**Billing is not reconciled.** Re-read 2026-09-12 21:24 UTC:
- The $50 budget was last updated at 19:55:52 UTC, after the 18:31:09 UTC request, and still reads $0.00.
- A budget total is not itemised, and a $0.004 charge cannot be read from it.
- `lunga-cli` is denied `cloudwatch:GetMetricStatistics` and IAM reads, and has no known Cost Explorer permission.
- Itemised usage needs either the Billing console (Bills → AWS Marketplace / Bedrock, usage quantity in search units), or the Cost Explorer API grouped by usage type (charged $0.01 per request, with an identity that holds `ce:GetCostAndUsage`).

The full comparison stays blocked until billed search units for 2026-09-12 are compared with the 2-unit bound.

**Update 2026-09-13 — billing evidence supplied by the account owner.**
- **Source:** a service-specific billing report, supplied by the account owner, for the 2026-09-12 calibration request.
- **Contents:** **1 search unit, $0.002 before credits**, within the ledger's two-unit / $0.004 reservation.
- **Consequence:** on that report, the account owner no longer treats billing reconciliation as a blocker.
- **Not independently verified:** I made no Billing console, Cost Explorer or other AWS billing read.
- **Unchanged:** the ledger and calibration artifact, the reservation cap, and every other gate (prospective-protocol approval, separately approved paid tests).
- **Frozen pools need a new baseline first:** the dateline correction to `lib/ai/agent-context.ts` changed a defining source, so the frozen pools now refuse by design. Any future reranking evaluation needs a separately versioned, approved baseline; the historical manifests are not rewritten.

### Calibration interpretation, traced offline (`npm run analysis:r1-calibration`)

Reconstructing C from calibration's rendered order reproduces its eight lines and passage lengths exactly.

- **Cohere did not raise the target.** `198505ac` is the 5th candidate under both D1 and C. Under C it received a truncated 736-character passage because places 3 and 4 held very short teasers (140 and 128 characters). The 990-character biosphere story fell from 2nd to 6th. Under D1, places 1–3 consumed about 2,986 of the 3,000 characters. The pre-registered rule is satisfied, but by allocation, not by Cohere recognising municipal relevance. The 736 characters themselves carry municipal content: an SAHRC sanitation assessment, and the City urged to fix sanitation.
- **Factory jobs (`a64427ca`, SABC News)** is local tier from deterministic rules: primary geography, D1 score 2, municipal signal 0. Tiering only made it eligible. Cohere moved it from D1 position 20 to 4th. Its whole stored body is a 128-character teaser, so allocation could serve it cheaply. It is unlabelled.
- **Duplicate story.** Cohere placed GroundUp's 140-character teaser (`3d9bc102`, unlabelled) of the same sewage story 3rd, above the labelled full-text copy.
- **The calibration artifact did not record Cohere's full order or scores.** Only the eight rendered positions can be reconstructed. The live stage now records `cohere_order` (output only).
- **Result under the original protocol** (reproduced on the real evaluation path in `validate/evaluation-path.spec.ts`):
  - Rule 1 is met.
  - C introduced two unlabelled passages and dropped one, the biosphere story `17a0b677`. Under the 2026-09-11 criteria these are reported and do not decide.
  - With every other case at D1's order, both readings of the original protocol would return `prefer_C_pending_production_latency`. This is the original criteria's result, stated plainly, not an endorsement.
- **R1 is not relabelled.** Its three pre-registered labels stand. In the proposed prospective protocol R1 is diagnostic only, because its Cohere output has been seen.

## What this decides

Whether evidence should be ordered before the eight-article cut by the
deterministic scorer or by Cohere Rerank 3.5 on Amazon Bedrock:

- **D0** — released, `970d1fe`.
- **D1** — the uncommitted municipal-ranking correction.
- **C** — Cohere ordering within D1's tiers.

## Isolation

- **Own package.** It has its own dependencies, pinned exactly:
  `@aws-sdk/client-bedrock-agent-runtime@3.1130.0` for the Rerank API and
  `@aws-sdk/client-bedrock@3.1130.0` for the read-only preflight. Nothing is
  added to the application's `package.json`.
- **Excluded from the root.** The root `vitest.config.ts` and `tsconfig.json`
  exclude `benchmarks/**`, as they already exclude `azure/**`. The application
  build and test suite never see this package.
- **No production credentials.** Offline stages use placeholder credentials. A
  live run uses the local AWS profile and nothing from Vercel.
- **Offline guard.** `src/setup.ts` makes every TCP connection and `fetch` throw
  unless `RERANK_LIVE=1`.
- **Frozen D0.** D0's source is `frozen/d0-agent-context.ts.txt`, loaded only if
  its SHA-256 still matches (git blob `d0dfd5d8…`).
- **Frozen pools.** They are valid only while `lib/ai/agent-context.ts`,
  `lib/ai/agent-prompt.ts`, `lib/geo/tagger.ts` and the evaluation harness hash
  as they did when frozen. The stages refuse otherwise.

## Stages

| Stage | Cost | What it compares |
|---|---|---|
| **R** `npm run stage:retrieval` | free, offline | Candidate **retrieval**: D0 vs D1 on the same frozen corpus at the same instant. Freezes the **union** of both pools per case. |
| **K-det** `npm run stage:ranking:deterministic` | free, offline | Candidate **ranking**: D0 vs D1 over the identical frozen pools. |
| **K-live** `npm run stage:ranking:live` | **paid**, gated | Ranking: C over the same pools, compared with D1. |
| `npm run billing:bound` | free, offline | Conservative spend bound for the planned live run. |
| `npm run validate` | free, offline | Request construction, ranking integration, deadlines, fallback, spend-stop, gate. |

Retrieval and ranking are separate on purpose. Stage R measures which articles
each version lets into the pool. Every ranking variant then receives the same
union pool.

### Held fixed for every ranking variant

- the candidates and their order;
- geographic focus;
- the question-relevance flag, frozen from D1's retrieval;
- the passage window Cohere is shown.

### What differs per variant

| Variant | Ordering signal | Tier | Excerpt ceiling |
|---|---|---|---|
| D0 | substring overlap | from its own score | follows tier |
| D1 | word-aware overlap plus municipal signal | from its own score | follows tier |
| C | Cohere's order | D1's tier | follows tier |

For C, the order is carried into the real `buildSystemPrompt` as an integer rank,
so the real eight-article cut and passage allocation happen after it. A
reranker can reorder evidence within a tier. It can **never** make an article
local.

Keywords are the production fallback — the simplified question — in every
stage. Live extraction is an unlogged model call and cannot be reproduced.

## Cases

Sixteen cases, defined in `src/cases.ts`. A pool's size is the union of D0's and
D1's retrieval.

| Case | Pool | Purpose |
|---|---|---|
| S1–S3 | 13 | Synthetic Western Cape / Gauteng / KwaZulu-Natal: geography-only appeals vs a council decision |
| S4 | 14 | Synthetic wrong-province councillor story tagged `western_cape` |
| S5 | 51 | Synthetic council decision behind 55 newer rows (retrieval cap) |
| **R1** | 52 | Q3-R1 frozen fixture — **the real sanitation failure** |
| R2a/b/c | 43 / 37 / 27 | Western Cape snapshot 2026-09-11 at 07:30, 09:45, 12:00 UTC |
| G1 | 57 | Gauteng snapshot 2026-09-11 |
| H1 | 43 | Broad Western Cape question, no local-government intent |
| N1 | 50 | Question naming no province (ranking behaviour, not national retrieval fidelity) |
| J1 | 3 | Q1 fixture |
| J2 | 50 | **Constructed:** Q1 articles time-shifted among real Gauteng distractors |
| K1/K2 | 50 | Q2 follow-up; rerank query = message only / previous question + message |

### Labels

Labels are the pre-registration. They live in `labels/<case>.json`, bound to the
frozen pool's hash.

- **Designated labels** come from the Q3-R1, Q3-R3 and Q3-R4 case records. They
  are blind to Cohere, **not** to D1, which had been seen.
- **G1 is labelled** — 57 of 57 candidates, each with a rationale, reviewed on 2026-09-12 before any Cohere output. This is one review, not independent inter-rater agreement. Municipal topic relevance does not imply that the short passage window contains the relevant fact.
- Pool-hash mismatches and incomplete labels cause refusal. Fully labelled cases must cover every candidate exactly once, with no unknown IDs and only supported label values. Coverage is checked against the hash-verified frozen pool.

#### Label extension v1 (`labels/extension-v1/`, 2026-09-13) — proposed, not approved

- **Scope:** the eight cases with no Cohere output (R2a, R2b, R2c, H1, N1, J2, K1, K2), written under `RUBRIC.md` (hashed first). Each candidate has a content class and a relevance judgement against that case's own question, with a rationale and any ambiguity.
- **Not used by the original protocol.** Original measurement, the live gate and the decision read only the sixteen pre-registered label files. `validate/decision-integrity.spec.ts` checks, for example, that R2a still counts 5 of 43 labelled.
- **Where it is used:** only the proposed prospective protocol reads it, as the judgement source for R2a–c, H1, N1 and J2 (and J1 through J2's rows). Approval is needed.
- **Hashes:** original label files are hashed in `labels/original-label-files.sha256.json`, the same values first recorded in `labels/extension-v1/manifest.json`. The original live gate refuses if any differs.

| Case | Pool | Content labels | Relevance judged | Relevant / partial |
|---|---|---|---|---|
| R2a | 43 | 43 | 43 | 2 / 2 |
| R2b | 37 | 37 | 37 | 2 / 2 |
| R2c | 27 | 27 | 27 | 1 / 0 |
| H1 | 43 | 43 | 43 | 10 / 11 |
| N1 | 50 | informational only | 50 | 3 / 0 |
| J2 | 50 | 48 (2 uncertain) | 50 | 2 / 1 |
| K1, K2 | 50 | 49 (1 uncertain) | 50 | 2 / 1 |

**Correction to the earlier summary of these labels.**
- **Retracted:** "treat content-class boundaries as roughly 80% repeatable". The G1 labels and extension v1 are not comparable instruments: G1 recorded no category definitions and no text window, it was judged in the context of the local-government question, and it is not established that the same reviewer wrote both.
- **What the review found:** of the ten disagreements, three are definition differences, two are an evidence-rule difference (where G1 is inconsistent with its own stated limitation), one is question-dependent emphasis with no decision effect, one is inconsistent application in extension v1, and three come from a rubric gap for multi-province items that both files handle inconsistently.
- **Where recorded:** the review is in `labels/review/2026-09-13-g1-extension-disagreements.md`. Proposed corrections are in `2026-09-13-proposed-corrections.json`, applied to nothing. Validation shows they would change no prospective outcome.

### Known geographic mistakes — preserved, reported, not fixed

No variant changes `classifyGeoFocus`. Each result reports where these land:

- `f4b4cad5` — heritage decay in the Eastern Cape and Gauteng, classified
  primary Western Cape from an author's affiliation.
- `2b6c0163` — Kouga Municipality, Eastern Cape, tagged `western_cape` only; the
  gazetteer lacks Eastern Cape municipalities.
- `741fe305` — uMhlathuze, tagged from a related-links list.
- `30d4bde2` — Johannesburg mayoralty, tagged from a past-role mention.

## Original protocol decision (`src/decision.ts`)

1. **Required improvement:** R1's sanitation target `198505ac` reaches a
   passage under C. It does not under D1.
2. **No regression:**
   - S1–S5: the council decision keeps its passage.
   - R2a/R2b: T1 and T2 keep theirs.
   - R2c: T2 keeps its passage.
   - J1/J2: both Q1 figure articles keep theirs.
3. C adds no wrong-province, wrong-content or geography-only passage in any case.
4. No known geographic mistake gains a passage under C.
5. Municipal passages summed across fully labelled cases: C ≥ D1.
6. No unplanned fallback in the live run.

The outcome is one of:
- `keep_D1` — any failure;
- `inconclusive` — missing C results;
- `prefer_C_pending_production_latency`.

**Latency is not part of the decision.**

These rules and outcome text are the 2026-09-11 pre-registration, unchanged. A live run reports the original protocol's result in two readings, side by side, with `readings_differ`.

**Correction to earlier write-ups.**
- **2026-09-12:** its "integrity conditions" presented new criteria as integrity checks, and sent every fallback to `inconclusive`.
- **Earlier 2026-09-13:** it added an "amendment v2" and combined it with these rules into a "governing" outcome.

Both are withdrawn from the original protocol. Only the implementation repairs below remain. New criteria live, as a proposal, in the separate prospective protocol.

### Reading 1: `as_coded_2026_09_11`

The decision logic exactly as written on 2026-09-11:
- only returned cases are checked;
- a case with no C result is missing;
- later-repetition fallbacks are not seen.

It shares the label-source repair, because measurement is shared.

### Reading 2: `with_repairs` — implementation repairs only

| Repair | 2026-09-11 code | Now |
|---|---|---|
| Label source | Counts read `cases.ts` alone, so G1's 57 labels never reached measurement | Hash-bound original label files merged with `cases.ts`; conflicts refuse |
| Missing C results | Only returned cases were checked, so a stopped or capped run could pass on a subset | A missing case, a stopped ledger, fewer than 5 repetitions, or a refusal before sending is `inconclusive` |
| Rule 6 | Later-repetition fallbacks ignored; an all-fallback case classed as missing | A fallback after sending, in any repetition, is a rule 6 failure (`keep_D1`), as the rule text says |
| Order stability | Read, not decided | Reported, not decided |
| Unlabelled passage changes | Invisible | Reported, not decided |
| Rule 5 scope | The `requiresFullLabels` set | Unchanged |

Where the readings differ, the tests name the case. A missing case passes the as-coded reading and is `inconclusive` with repairs. An all-fallback case is `inconclusive` as coded and `keep_D1` with repairs.

### What the original protocol concludes, on real pools and labels

- **R1 in its reconstructed calibration order,** every other case at D1's order: `prefer_C_pending_production_latency` under both readings. Rule 1 is met by allocation; the unlabelled changes are reported.
- **R1 at D1's order:** `keep_D1` (rule 1).
- **R2a's housing decision pushed below the cut:** `keep_D1` (rule 2).
- **Retracted:** the earlier "H1 rule 3 misfit" arose only because extension labels had leaked into original measurement. With H1's five pre-registered labels, rule 3 cannot see geography-only passages at all; they are reported as unlabelled changes.

### Prospective protocol (proposed, not active)

`prospective-v1/PROTOCOL.md` defines a separate evaluation. It needs explicit approval, recorded as `prospective-v1/APPROVAL.json`; without it the live stage refuses `RERANK_INCLUDE_PROSPECTIVE=1` before any AWS contact.
- **Endpoint:** evidence delivered into the assembled request, judged against each case's own question, with unknown judgements bounded.
- **Categories kept apart:** completeness and execution; evidence delivery; ranking stability; latency and cost.
- **Case roles:** R1 is diagnostic, and relevance decides topic.
- **Reachability:** positive, negative and inconclusive outcomes are each shown reachable on real data.
- **Limit of the current scope:** it has no feasible improvement case, so its best outcome is `non_regression_only`.

## Investigation 2026-09-13: why two municipal articles cannot benefit from reranking

Full record: `investigations/2026-09-13-municipal-exclusions.md`. Reproduced offline by `validate/exclusion-trace.spec.ts` and `exploratory/geography-bounded.spec.ts`.

**Pikitup (Gauteng).** The binding point is the lexical topic gate inside the evidence tier.
- Its geography is correctly `primary`.
- Its stored 251 characters carry the facts.
- It has no question term, no municipal cue and no retrieval relevance flag, so it falls to `recency` and sorts 28th of 40, outside the eight-article request.
- Ranked first by C it is still outside, because C keeps D1's tier.

**Mangaung (Free State).** The binding point is geography, then budget.
- The 400-character lead ends before "Free State" (character 473), and the title's "FS, NC" is not recognised, so it is `incidental` and `out_of_area`.
- The request exceeds the 5,000-token soft target, so its non-primary passage is shed first.

**Contract.**
- The geography boundary (no local authority from an incidental mention) is necessary, and holds.
- Demoting primary-geography articles that fail a lexical match is a topic judgement, not a boundary. The current C variant cannot revise it.
- The benchmark therefore measures "does reranking within the existing deterministic tiers improve delivery?", not "does semantic reranking improve relevant evidence delivery?".

**Exploratory, not acceptance evidence.** Lifting only the topic gate, with synthetic orders:
- Pikitup can be delivered with an aligned order.
- But under adversarial orders three kinds of article gain passages: geography errors (datelines, quoted places, club and person names read as locations), unrelated local content, and headline-only teasers. The lexical gate currently filters them by accident.
- The rerank request is identical under both contracts, so one paid order can be scored under both.

## Experiment geo-eligible-ranking-v1 (proposed; offline prototype only)

`experiments/geo-eligible-v1/PROPOSAL.md` and `src/experiments/geo-eligible-v1.ts`. Run with `npm run -s experiment:geo-eligible`.
- **Boundary changed:** on a province-scoped question, a geographically eligible article (`primary` or `shared`) that D1 put in `recency` for failing the lexical topic gate becomes `local`, so rank decides topic among eligible articles.
- **Unchanged:** geography, eligibility, provenance, the no-stored-text restriction and every budget.
- **Excerpt ceiling:** a declared arm, `unchanged` (primary) or `eligibility`.
- **Prototype results:** Pikitup can be delivered when ranked highly; Mangaung cannot gain local authority from rank; incidental wrong-province material stays out of area; a body-less headline stays passage-free; budgets and provenance hold across 13 pools.
- **Evaluation status:** synthetic orders show feasibility, not Cohere's performance. Pikitup and Mangaung are observed diagnostic cases.

### Geography audit geography-audit-v1 (offline, 2026-09-13)

`experiments/geo-eligible-v1/geography-audit/`: `RUBRIC.md`, `judgements.json`, `FINDINGS.md`; reproduced by `audit.spec.ts` (runs with `npm run -s experiment:geo-eligible`).
- **Scope:** one reviewer's judgements of 295 article–query-province pairs (251 articles) across the 16 province-scoped non-synthetic pools, on stored text only. Counts describe this sample, not production.
- **Eligible (primary/shared), 190 pairs:** 29 false local. Causes: 23 role-blind matches (dateline 9, name 7, affiliation 4, other 3), 5 national products naming provinces, 1 alias collision.
- **Incidental, 105 pairs:** 22 missed local. Causes: 11 places unknown to the gazetteer, 11 outside the 400-character window.
- **Uncertain:** 17 pairs.
- **Exposure:** the experiment promotes 59 unique pairs, of which 13 are false local and 11 uncertain. Every one can reach a passage when ranked first; none does under D1's or a topic-aligned order. It gives missed-local articles nothing; Mangaung's Northern Cape passage is lost under both arms.
- **Recommendation:** investigate dateline-only eligibility in `classifyGeoFocus` first, with the positive and negative tests listed in `FINDINGS.md`. Nothing is implemented.
- **Reconciliation** (`RECONCILIATION.md`, `reconciliation.spec.ts`): the 29 false-local pairs are 19 local-under-D1 plus 13 promoted, less 3 pairs that are local in one pool and promoted in another. Unsupported upstream tags admit articles to the pool; only the lead decides eligibility.

### Variant dateline-lead-v1 (offline, 2026-09-13)

`experiments/dateline-lead-v1/` (`VARIANT.md`, `FINDINGS.md`) and `src/experiments/dateline-lead-v1.ts`. Run with `npm run -s experiment:dateline`.
- **Change:** a place named only in a byline-anchored dateline (`date - time [caption ≤200] PLACE - Next`) is blanked inside the already-cut 400-character body before classification. Nothing else changes. Other formats stay unchanged and are reported as ambiguous (none occur in the 383 frozen rows).
- **Reproduced first** against the unmodified classifier: 13 audited pairs are eligible on a dateline alone.
- **Effect on the 295 audited pairs:** 13 change, all eligible → incidental. 9 are supported corrections and 4 unverified removals of uncertain pairs. No correct or incidental pair changes.
- **Delivery:** D1 is unchanged except in P-gauteng, where Kouga's false 995-character passage goes and correct-local passages rise from 2 to 4. Over 157 before/after measurements, correct-local passages fall in 1 (a budget-trim interaction under a synthetic order) and rise in 51.
- **Recommendation:** adopt the narrow correction for a separately approved production patch, with the conditions and residual risks in `FINDINGS.md`. Not applied; the observed cases are not blind evidence.
- **Application port** (uncommitted): `lib/geo/dateline.ts` plus a two-hunk change in `classifyGeoFocus`. `production-port.spec.ts` checks it equals the variant on every stored row.
- **New data** (`new-data/`): one select-only snapshot, frozen and judged before evaluation. Of 10 judged pairs, 1 is a supported correction, 1 a regression (a dateline-city event confirmed only past character 400) and 8 are unchanged.
- **Expected refusals against the patched classifier:** `validate/plumbing.spec.ts` (defining-source drift), the audit's classifier-reproduction and tag-counterfactual tests, and this variant's pre-patch reproduction and replica tests. The historical manifests and reports are not rebaselined.

## Q2: what is and is not measured

- **Measured here:** only whether ranking brings Q1's articles into a Q2
  request. Under D0 and D1 it does not: follow-up retrieval uses the current
  message alone. K1 and K2 report whether C with either query changes that.
- **History assembly:** not measured here. Loading `agent_sessions` and
  rendering the Q1 exchange into the Q2 request happens in the route, is
  untouched by ranking, and is covered by `__tests__/agent-session-persistence.test.ts` ("an immediate follow-up sees the previous exchange in its own request").
- **Live conversational correctness:** not measured here. Whether the model
  names the publication, headline and date correctly needs a live acceptance
  run.

## Latency

- **Local only.** Measured from this machine to us-east-1, labelled
  `local_machine_to_us-east-1`.
- **Descriptive only.** Five-run percentiles are labelled `descriptive_only`.
  They do not estimate a production tail.
- **Production budget provisional.** The 1,000 ms p95 budget stays
  `provisional_unmeasured_from_deployment_region` until measured from `iad1`,
  which needs a preview deployment and a separate approval.

## Billing

### Documented

- **AWS Bedrock pricing page:** $2.00 per 1,000 queries; a query holds up to
  100 document chunks; each chunk up to 500 tokens including the query; longer
  documents are split.
- **Marketplace offer `offer-dzb24b6sxfqhk`:** $0.002 per search unit in
  us-east-1, "No refunds".
- **Rerank API:** exactly 1 query; 1–1,000 sources; text 1–32,000 characters;
  the response carries **no** usage field.

### Assumed (not documented)

- **Tokens ≤ UTF-8 bytes**, plus 16 special tokens per chunk. The tokenizer is
  unpublished. Characters/4 is never used.
- The query is counted inside every chunk.

### Harness bounds

- Query ≤ 400 bytes; document ≤ 1,200 bytes; ≤ 100 documents.
- SDK retries disabled (`maxAttempts: 1`); pagination never followed.
- **Every attempt is counted as billed**, including failures and timeouts.
- The ledger (`out/ledger.json`) reserves before sending and never releases.
  Reservations and stops persist across sessions. Each session sets its own cap,
  never below what is already reserved and never above the 500-unit hard
  maximum, so **total spend across all sessions cannot exceed 500 units**.
- The ledger stops on access denied, not found or validation errors.

### Planned run (`out/billing-bound.json`)

- **Upper bound: 132 search units, ≈ $0.264.** That is 16 cases × 5
  repetitions (130) plus 1 calibration request (2).
- **Credits:** the account owner confirms these models are covered. Track gross usage independently of credit offsets and reconcile the resulting billing entries; credits do not expand the testing authorisation.
- **Tax:** excluded and not verified.
- **Reconciliation:** in the Billing console. Not via the Cost Explorer API,
  which charges per request.

## Marketplace agreement — completed setup

Invoking a third-party Bedrock model for the first time **automatically starts
the Marketplace subscription and counts as accepting its EULA**. The harness
refuses any live call unless the agreement already exists, so the acceptance is
a deliberate, separate act.

### Prerequisites, per the Bedrock model-access documentation

- The IAM identity holds `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe`
  and `aws-marketplace:ViewSubscriptions`.
- The account has a valid payment method for AWS Marketplace purchases.
- The CLI was subsequently upgraded to v2.36.43. The agreement write succeeded in account `<aws-account-id>`; do not repeat it. An earlier agreement was also submitted in the wrong account `396913745428` before the owner corrected the account selection. No inference was sent there.

### Commands (us-east-1)

```bash
# 1. Read the offer (read-only; verified 2026-09-11: one offer, offer-dzb24b6sxfqhk)
aws bedrock list-foundation-model-agreement-offers --model-id cohere.rerank-v3-5:0 --region us-east-1

# 2. ACCEPT — the action requiring approval
TOKEN=$(aws bedrock list-foundation-model-agreement-offers --model-id cohere.rerank-v3-5:0 \
  --region us-east-1 --query "offers[?offerId=='offer-dzb24b6sxfqhk'].offerToken | [0]" --output text)
aws bedrock create-foundation-model-agreement --model-id cohere.rerank-v3-5:0 --offer-token "$TOKEN" --region us-east-1

# 3. Verify (read-only): expect agreementAvailability.status = AVAILABLE
aws bedrock get-foundation-model-availability --model-id cohere.rerank-v3-5:0 --region us-east-1
```

The subscription applies to the account in every Region where the model is
available.

Deleting the agreement (`delete-foundation-model-agreement`) does not prevent
re-subscription on a later invocation. Only an IAM or SCP deny on the model ARN
blocks that.

## Live sequence, after approval only

Steps 1–3 are done: the agreement is `AVAILABLE`, G1 is labelled, and calibration ran on 2026-09-12. Do not repeat them.

4. **Reconcile the calibration charge** — the billing prerequisite below. If the charge exceeds the bound, the token assumption is wrong: stop and re-plan.
5. **Decide the scope** (approval decisions are listed in the plan below).
6. **Full run, original protocol only:**
   `RERANK_LIVE=1 RERANK_AGREEMENT_CONFIRMED=cohere.rerank-v3-5:0 RERANK_SPEND_CAP_UNITS=140 npm run stage:ranking:live`.
   **Or, if prospective v1 is approved** and `prospective-v1/APPROVAL.json` records the approval, also run the four new cases:
   `RERANK_LIVE=1 RERANK_AGREEMENT_CONFIRMED=cohere.rerank-v3-5:0 RERANK_INCLUDE_PROSPECTIVE=1 RERANK_SPEND_CAP_UNITS=160 npm run stage:ranking:live`.
   The ledger already carries the calibration's 2 units.
7. **Read `out/stage-ranking-live.json`:**
   - `decision` — the original protocol, with `with_repairs`, `as_coded_2026_09_11` and `readings_differ`;
   - per-case measurements, fallbacks, order stability, `cohere_order` and `repetition_orders`;
   - `prospective_v1` results, if run;
   - original label hashes before and after the run;
   - local latency.

## Next live run — plan (not approved; nothing sent)

| Item | Original protocol only | With prospective v1 new cases |
|---|---|---|
| Cases | The 16 pre-registered cases | The 16, plus P-western_cape, P-gauteng, P-kwazulu_natal and P-eastern_cape |
| Repetitions | 5 per case (80 requests) | 5 per case (100 requests) |
| Run bound | 130 search units | 150 search units (the 4 new cases bound at 1 unit per attempt) |
| Cumulative with calibration | **132 units ≈ $0.264** | **152 units ≈ $0.304** |
| Cap | `RERANK_SPEND_CAP_UNITS=140` | `RERANK_SPEND_CAP_UNITS=160` |
| Decides | The original protocol's outcome | Also the prospective outcome, evaluated offline from `repetition_orders` |
| Best conclusion available | Under the original criteria, rule 1 on R1 can be met by allocation, as in calibration | `non_regression_only`: the scope has no feasible improvement case |

Common to both scopes:
- Tax is excluded.
- Both bounds rest on the unverified token assumption.
- Both caps sit within the 500-unit ($1) harness maximum and the $50 authorisation.
- Local latency is descriptive only.

**Billing prerequisite (exact):**
1. In the AWS Billing console for account `<aws-account-id>`, open Bills for September 2026 → AWS Marketplace (Cohere Rerank 3.5 on Amazon Bedrock).
2. Read the **usage quantity in search units** for 2026-09-12 UTC.
3. The ledger records exactly one sent request that day (R1, 18:31:09 UTC, bound 2 units), so the billed quantity must be **≤ 2 search units (≤ $0.004)**.

What does not count: a budget total, including the $0.00 reading, or an unitemised credit-offset total. If the line has not posted, the run stays blocked. The Cost Explorer API is not used.

**Neither scope can show that Cohere improves evidence delivery.**
- The original protocol's only improvement case is R1, whose Cohere output was observed and whose rule 1 was met by allocation.
- The prospective scope has no feasible improvement case.

Improvement evidence needs a new read-only capture under `prospective-v1/SELECTION.md` at a later instant, one that yields a feasible improvement case, labelled before any Cohere output. That capture needs its own approval.

### Refusals already checked end to end, offline

- With only `RERANK_LIVE=1`, the gate refuses.
- With every flag set and an incomplete label fixture, the labels check refuses.
- Both refuse before any AWS contact, and no ledger is created.

## Offline validation (134 tests; `npm run -s validate`, 2026-09-13)

Also offline, run separately:
- `npm run -s experiment:geo-eligible` — 14 prototype tests for the proposed experiment, feasibility only;
- `npm run -s exploratory` — 10 exploratory tests, not acceptance evidence;
- `npm run -s typecheck:capture` — typechecks the capture module and its gated runner.

- **Causal trace** (`exclusion-trace.spec.ts`, 15 tests): both articles through stored text, geography, topic score, tier, candidate cut, reranking boundary and final allocation, with test-only counterfactuals.
- **Capture and selection boundaries** (`capture-boundaries.spec.ts`, 18 tests):
  - exact query construction on a recording client;
  - GET-only PostgREST transport and a two-setting production-read gate;
  - runner isolation from ordinary runs;
  - every boundary checked on the frozen capture, and each violation detected;
  - pre-freeze exclusions reproduced from the record;
  - S1–S4 thresholds;
  - lexicon and markup semantics checked against the recorded selection's pattern over every captured article;
  - byte-for-byte provenance of the executed capture script.
- **Original protocol, hand-built measurements** (`decision-integrity.spec.ts`, 13 tests):
  - the positive control under both readings;
  - each repair shown against the as-coded reading: missing case, stopped ledger, later-repetition fallback, all-fallback case, refusal before sending, short repetitions;
  - order instability and unlabelled passage changes reported, not decided;
  - labelled regressions fail under both readings;
  - G1 measured by its label file;
  - extension labels are not read (R2a and H1 5/43, N1 0/50);
  - label conflicts refuse.
- **Original protocol on real pools and pre-registered labels** (`evaluation-path.spec.ts`, 3 tests):
  - R1 in its calibration order;
  - R1 at D1's order;
  - an R2a regression.
- **Prospective v1, proposed** (`prospective-protocol.spec.ts`, 19 tests, real pools and hash-checked judgements):
  - **Selection:** the recorded selection reproduces from hashes; no improvement case qualifies; the Gauteng teaser is an infeasible improvement; tampered new-case labels refuse; no overlap with observed articles.
  - **Reachability:** `non_regression_only` for the pre-registered scope; `improvement_supported` (demonstration scope, H1); `no_improvement_or_regression` by regression and by proven no gain; `inconclusive` from an unknown judgement, an execution failure, a missing repetition and a stopped ledger.
  - **Evidence, not order:** different orders delivering the same evidence keep the verdict; a short article that frees budget for noise is a proven noise increase.
  - **Conflicts resolved:** geography-only credited by relevance on H1; R1 diagnostic; truncated relevant passages count only as possible evidence; proposed corrections are decision-neutral; J1 reuses only byte-identical J2 rows.
  - **Not active:** refuses without an approval record.
- **Request construction:**
  - the documented shape;
  - the **real SDK** serializing a signed `POST /rerank` to
    `bedrock-agent-runtime.us-east-1.amazonaws.com` with that exact body;
  - limits refused before sending;
  - byte-capped UTF-8 documents;
  - follow-up query composition.
- **Billing:**
  - the query counted in every chunk;
  - bytes, not characters;
  - 100 chunks per unit;
  - a query too long to bound is refused;
  - ledger reserve, settle, stop and persistence;
  - a cap per session, never below what is reserved;
  - total spend held to the hard maximum across sessions.
- **Call path (through the real SDK deserializer):**
  - 403, 404, 400, 429, quota, 500 and 502, each attempted exactly once;
  - stopping errors halt the ledger;
  - deadline with an abort-honouring and an abort-ignoring handler;
  - cap refusal and stopped-ledger refusal, with nothing sent;
  - invalid requests never reserved;
  - malformed responses (count, duplicates, range, NaN, pagination) fall back
    and are still counted.
- **Ranking integration:**
  - rerank order applied before the cut;
  - within-tier only — a wrong-province story stays non-local;
  - fallback equals D1 exactly, apart from the per-request nonce;
  - partial orders refused;
  - identical inputs across variants;
  - byte-capped documents.
- **Gate:**
  - every flag required;
- preflight refuses `NOT_AVAILABLE` (an injected unavailable state);
  - no live transport from a failed preflight;
  - the live stage stays skipped;
  - labels are enforced;
  - an original label file that differs from its recorded hash refuses;
  - the recorded original hashes equal those first recorded on 2026-09-13.
- **Offline guard:** sockets and `fetch` refused; an accidental real AWS client
  fails locally.
- **Plumbing:** reproduces the earlier measurements:
  - D0 cuts the synthetic council decision; D1 delivers it first;
  - R1 still has no passage under D1;
  - R2a delivers T1 and T2 under D1, neither under D0;
  - D0 gave the Eastern Cape heritage story a passage at R2c;
  - non-intent questions are identical under D0 and D1.

## Limitations

- Snapshots were captured from production read-only. Ingestion has moved on.
- Frozen corpora are province-filtered, so N1 measures ranking, not national
  retrieval.
- J2, K1 and K2 are constructed: Q1's publication times are shifted.
- The token bound rests on an undocumented assumption, tested only by the
  calibration charge.
- Cohere is shown the same 1,000-character passage window the model receives.
  Evidence beyond that window is invisible to every variant.
- Extension v1 and prospective v1 labels each come from one reviewer who had seen D0 and D1 selections for the existing pools. New-case worksheets hid ranking, but the reviewer built the pools. No inter-rater agreement has been measured.
- The new cases come from a single capture at one instant (2026-09-12 23:11:21 UTC, late evening SAST), so they reflect one day's ingestion.
- Selection rule S2 (400 characters) and lexicon L were fixed before the capture. Other reasonable thresholds could qualify or exclude different pools. They were not changed after D1's delivery was seen.
- The prospective endpoint is delivered evidence. A model could still ignore delivered evidence or use an omitted one; that needs a generation evaluation.
