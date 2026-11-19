# Rerank benchmark plan — deterministic scorer vs Cohere Rerank 3.5 on Bedrock

> **Superseded by `benchmarks/rerank/README.md`.** Corrections made there:
>
> - **Retrieval vs ranking.** Retrieval and ranking are now compared
>   separately, over identical frozen pools.
> - **Billing bound.** It comes from documented chunk rules plus a stated
>   bytes-as-tokens assumption, not characters/4. Every attempt is counted.
>   The bound is 132 units (≈ $0.264), not 160 (≈ $0.32).
> - **Credits.** AWS credits are **not** assumed to cover Marketplace charges;
>   the credit terms exclude them.
> - **Reconciliation.** It happens in the Billing console, not through the
>   Cost Explorer API, which is itself charged per request.
> - **Latency.** Local latency is labelled local, five-run percentiles are
>   descriptive, and the 1,000 ms production budget stays provisional.
> - **Q2.** Q2 measures ranking only; history assembly and live conversational
>   correctness are out of scope.
> - **Agreement risk.** The first invocation of a third-party model accepts its
>   agreement automatically, so the harness refuses to run until the agreement
>   already exists.
>
> The text below is kept as written.

Prepared 2026-09-11. **Nothing here has been run.** No agreement accepted, no
resource deployed, no production routing changed and no model called.

## The decision this informs

Whether candidate ordering before the eight-article cut should come from the
deterministic scorer (the uncommitted municipal-ranking correction) or from
Cohere Rerank 3.5 on AWS Bedrock. That is the reranker approved in the
2026-07-04 model-stack decision for agent and report queries only, and still
unimplemented.

The deterministic correction restores municipal passages in the three synthetic
provincial cases. On the frozen Q3-R1 production fixture it still fails: word
cues measure mention, not what a story is about. That residual failure is what a
reranker has to beat.

## Access and configuration, verified read-only

| Item | Finding |
|---|---|
| Model | `cohere.rerank-v3-5:0`, "Rerank 3.5", Cohere, lifecycle ACTIVE, ON_DEMAND only, no streaming |
| Listed in | us-east-1, us-west-2, ca-central-1, eu-central-1, ap-northeast-1 — **not af-south-1** |
| Availability (us-east-1, us-west-2, eu-central-1) | authorization **AUTHORIZED**, entitlement **AVAILABLE**, region **AVAILABLE**, agreement **NOT_AVAILABLE** |
| What "agreement NOT_AVAILABLE" means | The Marketplace offer for this model has not been accepted on the account, so invocation is not expected to succeed until it is. Accepting it is an account-level subscription and is not done here. |
| Offer terms | $0.002 per search unit in all five regions; support terms "No refunds" |
| Published pricing | $2.00 per 1,000 queries. A query holds up to 100 document chunks; a document over ~500 tokens, query included, is split into several; more than 100 chunks counts as multiple queries |
| Local credentials | IAM user, default region us-east-1 |
| Production | **No AWS, Bedrock or Cohere variables in Vercel production.** Functions serve from `iad1`, so us-east-1 is the co-located region |
| Code | No AWS SDK in the project. The installed AWS CLI (1.42.11) exposes `bedrock-runtime invoke-model` and `bedrock-agent-runtime rerank` |

## Approvals needed before any paid call

1. Accept the Marketplace agreement for `cohere.rerank-v3-5` on the account.
2. Choose the client:
   - add `@aws-sdk/client-bedrock-runtime` as a dev dependency for the benchmark
     harness only, which gives accurate latency; or
   - use the CLI, which avoids a dependency but adds process start-up to every
     timing.
3. The spend cap below. Optionally, an AWS Budgets alert, which is itself a
   write and is not created here.

## Frozen inputs

Each case is a question plus a **saved candidate pool**. A pool is the
`top_articles` that `buildAgentContext` produces from frozen rows at a fixed
instant, with the deterministic keyword fallback. Both scorers receive the
identical pool; only the order before the cut differs. Each pool is saved as JSON
— ids, titles, the rerank document text, `geo_focus`, `evidence_tier`,
deterministic score — and hashed before either scorer runs.

Every candidate is **labelled before any scorer runs**, blind to scorer output:
municipal in the queried province, municipal elsewhere, geography-only,
headline-only, or other.

| Case | Question | Pool | What it tests |
|---|---|---|---|
| A1–A3 | Local government issues in Western Cape / Gauteng / KwaZulu-Natal today | synthetic, 13 rows each (`agent-municipal-ranking`) | geography-only distractors |
| B | same, Western Cape | synthetic plus a KwaZulu-Natal councillor story tagged `western_cape` | wrong-province distractor |
| C | same, Western Cape | synthetic, municipal article behind 55 newer rows | retrieval cap |
| D | Q3 question | `q3r1-candidates.json`, 62 rows, 2026-09-09 | real sanitation target vs Johannesburg mayoralty control; the case the deterministic fix still fails |
| E1–E2 | Q3 question | Western Cape snapshot, 55 rows, 2026-09-11 05:03 UTC, at 07:30 and 12:00 UTC | T1, T2, the headline-only H1, G1 (affiliation geography), L1 (Kouga tagged WC) |
| F | local government issues in Gauteng today | Gauteng snapshot, 126 rows, 2026-09-11 | municipal rows beyond the cap in a large province |
| G | local government issues in KwaZulu-Natal today | KwaZulu-Natal snapshot, captured read-only at freeze | third province on real data |
| H | "What is happening in the Western Cape today?" | E1's rows | broad question must not regress |
| I | national question with no province | national snapshot at freeze | national ranking must not regress |
| J | Q1, Gauteng admissions | `q1-articles.json` | the decisive figures passage still reaches the request |
| K1–K2 | Q2 provenance follow-up after Q1 | Q1 pool, with the Q1 exchange as session history | continuity; rerank query = message only (K1) vs message plus the previous user question (K2) |

The snapshots taken for this investigation are in temporary storage. They would
be re-captured read-only and frozen as fixtures at approval.

## Variants

- **D0** — `970d1fe` deterministic ordering (the released baseline).
- **D1** — the municipal-ranking correction.
- **C1** — Cohere Rerank 3.5 scores order candidates **within** their evidence
  tier, before the cut. Tiers still come from `classifyGeoFocus`, so a reranker
  cannot make a wrong-province story local. Everything after the cut is
  unchanged.
- **C1-F** — C1 with a forced failure, which must produce exactly D1's order.

The rerank document is the title plus the first 1,000 cleaned characters of the
body — the passage window the model would see. That is roughly 300 estimated
tokens, under the split threshold, so one pool of at most 50 candidates is **one
search unit**. The harness refuses to send more than 100 documents or any
document over 4,000 characters.

## Measurements

All are read from the assembled request. No answer is generated.

- **Municipal passages delivered:** labelled municipal-in-province articles
  rendered with a passage, with their provenance. Recall within the eight
  candidates and among rendered passages.
- **Distractors:** wrong-province and geography-only articles among rendered
  passages, and any wrong-province article in the local tier (must be zero).
- **Q1:** the passage carrying the figures is rendered, with source, date and URL.
- **Q2:** session history present; Q1's cited article still reportable; no
  regression against D1 for either query form.
- **Latency:** wall time per rerank call, five repetitions, p50 and p95. From this
  machine that is an upper bound — the network path is not production's `iad1`.
  Production latency needs a preview-deployment run, which is a separate
  approval.
- **Usage and cost:** billed search units taken from the response if it reports
  them, otherwise derived from request shape. Reconciled against CloudWatch
  `AWS/Bedrock` invocations and, after its reporting lag, Cost Explorer or
  Marketplace charges.
- **Fallback:** offline, with an injected client covering timeout, throttling,
  5xx, access denied and malformed response. Each must yield D1's order, a logged
  reason and a completed request. Online, one real call with an abort budget too
  short to succeed confirms the timeout path on the real client, and is counted
  as billed.

## Pre-registered choice

Cohere is preferred only if all of these hold on these inputs:

- municipal passage recall is at least D1's across A–G;
- no increase in wrong-province or geography-only passages;
- no Q1 or Q2 regression;
- fallback verified;
- added latency within a budget agreed before the run — proposed 1,000 ms p95
  from `iad1`, which this plan cannot measure locally.

Otherwise D1 stands, and its residual failure is recorded.

## Capped cost proposal

| Item | Search units |
|---|---|
| 15 rerank inputs (A1–A3, B, C, D, E1–E2, F, G, H, I, J, K1, K2) × 5 repetitions | 75 |
| Real-client timeout probes | 5 |
| Contingency for re-runs and splitting | 80 |
| **Expected** | **160 units ≈ $0.32** |
| **Hard cap** | **500 units = $1.00** |

The harness counts units before each call and refuses the call that would exceed
the cap. It stops on the first access-denied response. USD, drawn against the
AWS credit pool.
