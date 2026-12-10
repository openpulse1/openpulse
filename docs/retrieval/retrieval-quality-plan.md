# Retrieval quality plan (9 December 2026)

Goal: PULSE answers from the right evidence, cites it, and does not bury it in noise, across
every document class we hold, including election results.

## Where we are (measured 9 Dec, production, read-only)

- 53,925 knowledge chunks in 400 document units. Every chunk has an embedding
  (`text-embedding-3-small`, 1536) and a keyword index, and none is excluded from search.
  99.8% came through the release pipeline with page citations.
- Search is `match_knowledge_chunks`: a vector leg and a keyword leg fused by reciprocal
  rank (RRF), plus priority paths and title fallbacks. There is no reranker.
- **Known defect, still live:** prompt trimming starts at the 5,000-token soft target and
  removes knowledge chunks first, keeping at most two. On 4 Nov two diagnosed answers had
  every retrieved document removed, `knowledge_chunk_count: 0`, while the request used
  ~8,500 of the 14,000 tokens allowed
  (`~/openpulse-evidence/pulse-diagnosis-20261104/`). No change has touched
  `lib/ai/agent-prompt.ts`, `lib/ai/agent-context.ts` or `lib/knowledge/search.ts` since.
- Metadata is inconsistent across load batches. The IEC appears under three publisher
  names and Stats SA under two, and many documents have no publication date, so
  publisher and date filters miss documents.
- There are known duplicates. The 2021 local results exist once as 760 release chunks
  and again as 12 legacy chunks without citations.
- Harnesses: `__tests__/document-retrieval-harness.ts` proves search plumbing offline with
  synthetic vectors, and `tools/pulse-acceptance` checks whole answers. **Nothing measures
  retrieval quality on the real corpus with real embeddings.**

## What the evidence says

- Two-stage retrieval wins. On a 2026 text-and-table benchmark
  (arXiv 2604.01733), hybrid BM25 + dense with RRF reached Recall@5 0.695. Adding a
  neural reranker (Cohere Rerank) raised it to 0.816 (+17%) and MRR@3 from 0.433 to
  0.605. Reranking a shortlist of only 20 candidates was ineffective, so rerank a wide
  shortlist.
- Contextual retrieval (Anthropic, Sept 2024) adds a 50–100-token, document-aware prefix
  to each chunk before embedding and keyword indexing. It cut top-20 retrieval failures
  by 49%, and by 67% with reranking. The same benchmark measured a smaller but positive
  gain of +2.2pp Recall@5 on hybrid.
- Azure AI Search reports hybrid + semantic ranker NDCG@3 60.1 vs 48.4 for hybrid alone
  on customer data. The semantic ranker re-scores only the top 50. A documented case
  shows it **lowering** accuracy where vector search was already strong, so it must be
  measured, not assumed.
- Embedding table rows as text fails on counting, sums and exact numbers (Anyscale).
  Numeric questions need structured queries routed to tables.

## Rules we adopt

1. **Measure first.** No retrieval change ships without Recall@5, Recall@10 and MRR on a
   frozen question set, before and after.
2. **Evidence first in the prompt.** Question-specific evidence is placed first and
   budgeted against the real 14,000-token ceiling. Ambient context fills what is left.
3. **Wide recall, then precise rerank.** Fetch ~50 hybrid candidates, rerank, keep the
   top few above a score floor, and drop the rest as noise.
4. **Diversity limits.** At most N chunks per document unit and per source class, and no
   near-duplicates in the final set.
5. **Route by question type.** Document and policy questions go to chunk search. Counts,
   seats, turnout and totals go to read-only structured tables through fixed,
   parameterised tools, never free-form SQL. Recent events go to articles.
6. **One route, one vocabulary.** Every document enters through the release pipeline with
   one publisher name per institution and a publication date or an explicit
   "unknown".

## Work order

R0 is done (9 and 10 December). Its results changed R2 and R4: Decision-1.1 replaces
Cohere as the reranker, and AI Search becomes the first stage. The build is planned in
`retrieval-build-plan.md` (steps B0 to B7), which supersedes R2 and R4 below. It keeps this
phase's place after Phase 3.6.

| Step | What | Owner | Needs |
|---|---|---|---|
| R0 | Frozen retrieval evaluation: ~120 questions across results, candidates, councillors, manifestos, gazettes, commissions, Stats SA and party funding, each with its expected chunk(s). It runs the real `match_knowledge_chunks` read-only and reports Recall@5/10 and MRR per class. | chief engineer | embedding calls for the questions (cents) |
| R1 | Fix prompt trimming: evidence first, budgeted against 14,000 | executor | review, deploy yes |
| R2 | Reranker on a 50-candidate shortlist with a score floor (Cohere Rerank on Bedrock, Frankfurt), bounded and logged | executor | paid-call yes, R0 shows a gain |
| R3 | Standardise publisher names and dates, and remove duplicate units | chief engineer | production write yes |
| R4 | Azure AI Search shadow index of `knowledge_chunks` (title, publisher, date, class, citation, text, vector), synced nightly by a Function. Compare hybrid + semantic ranker against R2 on R0. | executor | create index yes |
| R5 | Contextual prefixes: regenerate the chunk header with document title, issuer, date and section, then re-embed (about 54k chunks) | executor | paid-call yes, R0 shows a gain |
| R6 | Structured election tables and question routing (results per voting station, ward and municipality; councillors; by-elections) | chief engineer design, executor build | migration yes |

Each step ends with its R0 numbers in the devlog. A step that does not improve R0 is
reverted, not tuned until it looks good.

## Election results as chunks

Chunks are for search and citation: results per ward and party for local elections, and
per municipality and party for national elections. That is a few thousand chunks per
election, each citing its rows in a hash-locked derivative of the IEC file. Full
voting-station detail goes into structured tables (R6) for counting and turnout. Both
enter through the release route one election at a time.
