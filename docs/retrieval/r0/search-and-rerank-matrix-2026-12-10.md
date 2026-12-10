# R0: search and reranker matrix (10 December 2026)

All rows use the same 112 frozen questions (`questions-v1.json`), the same relevance rule and
the same corpus. The AI Search index `kc-shadow-r0` is a read-only copy of the 54,587
embedded, non-rejected chunks; its count matched Postgres exactly. Every reranker scores a
question's top 50 candidates. "Correct in top 50" is the ceiling no reranker can pass.

| First stage | Reranker | Hit@5 | Hit@10 | MRR |
|---|---|---|---|---|
| Postgres hybrid (live PULSE) | none | 0.76 | 0.82 | 0.64 |
| Postgres hybrid | Decision-1.1 | 0.85 | 0.87 | 0.76 |
| Postgres hybrid | Cohere Rerank 3.5 | 0.84 | 0.87 | 0.75 |
| Postgres hybrid | Decision + Cohere (RRF) | 0.86 | 0.88 | 0.78 |
| AI Search hybrid | none | 0.76 | 0.88 | 0.65 |
| AI Search hybrid | Decision-1.1 | **0.96** | 0.96 | 0.83 |
| AI Search hybrid | Cohere Rerank 3.5 | 0.93 | 0.95 | 0.82 |
| AI Search hybrid | Decision + Cohere (RRF) | 0.96 | 0.97 | 0.84 |
| AI Search + semantic ranker | none | 0.93 | 0.97 | 0.83 |
| AI Search + semantic ranker | Decision on its top 20 | 0.96 | 0.97 | 0.84 |
| AI Search + semantic ranker | Cohere on its top 20 | 0.94 | 0.96 | 0.82 |
| AI Search + semantic ranker | RRF with Decision | 0.96 | 0.98 | 0.82 |
| AI Search + semantic ranker | RRF with Cohere | 0.95 | 0.98 | 0.83 |
| AI Search + semantic ranker | RRF with Decision and Cohere | 0.96 | 0.98 | 0.84 |

Correct chunk in the top 50: Postgres hybrid 98 of 112; AI Search 110 of 112. The two
questions AI Search misses (r0-001, r0-036) are missing from both systems' top 50.

## What it shows

- **The first stage matters most.** AI Search finds a correct chunk in its top 50 for 12 more
  questions than Postgres does. It searches the whole question with any-term BM25 and English
  stemming. Postgres ANDs the extracted keywords, so it misses when one keyword is wrong.
  Every reranker on Postgres stops at about 0.87 Hit@10, because the chunks are not there.
- **Any good reranker on AI Search reaches about 0.96 Hit@5.** The semantic ranker alone gets
  0.93/0.97/0.83. Decision-1.1 alone gets 0.96/0.96/0.83. Stacking more on top moves things by
  one question, which 112 questions cannot separate from noise (0.01 is one question).
- **Decision-1.1 is at least as good as Cohere Rerank 3.5 on every first stage.** It is also
  cheaper, runs in South Africa North rather than Frankfurt, and is not throttled the way the
  Bedrock account is (Cohere needed sequential calls with back-off).
- By class, AI Search lifts the weakest classes: Stats SA from 0.50 to 0.90 Hit@5 (with
  Decision), party funding from 0.57 to 1.00, candidates from 0.67 to 0.92.

## Noise floor (AI Search + Decision-1.1)

| Probability floor | Keeps a correct chunk | Chunks per question | Correct share |
|---|---|---|---|
| none | 0.96 | 10.0 | 0.20 |
| 0.1 | 0.95 | 5.1 | 0.38 |
| 0.3 | 0.94 | 4.2 | 0.44 |
| 0.5 | 0.91 | 3.7 | 0.47 |

## Cost of this run

Decision-1.1 on the AI Search candidates: 2.2M new input tokens (USD 0.09; 2,968 pairs came from
cache). Cohere: 224 calls in all (USD 0.45). Semantic ranker: 112 queries of the 1,000 a
month on the free plan. All R0 model calls so far come to about USD 1.25.

## Recommendation

Move PULSE's knowledge retrieval to AI Search hybrid, then Decision-1.1 (batched, top 20), with
the semantic ranker as the fallback order when Decision fails. Keep Postgres as the source of
truth, with AI Search as a synced read index. Cohere adds nothing over Decision here.
The semantic ranker's free plan (1,000 queries a month) does not cover production use, and
Decision covers the same ground, so the semantic ranker stays a fallback, not a dependency.
This needs its own plan: index sync, the write path, data-plane roles for the backend
identity, and a shadow period. Nothing in production changed here.
