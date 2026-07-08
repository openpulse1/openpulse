# Retrieval Skill

**Purpose:** How to correctly use and extend the hybrid knowledge retrieval system (vector + FTS with RRF fusion).

## When to apply
- Any change to `lib/knowledge/search.ts`, `lib/knowledge/extract-keywords.ts`, or `lib/knowledge/embed.ts`
- Debugging "agent can't find document X" reports
- Adding a new retrieval path or knowledge source
- Touching the `match_knowledge_chunks` SQL function

## The core function
`public.match_knowledge_chunks` (migration `supabase/migrations/20260701000002_create_match_knowledge_chunks.sql`):

```sql
match_knowledge_chunks(
  query_embedding vector(1536),
  query_keywords  text,
  match_count     integer default 20,
  rrf_k           integer default 60
)
```

Two legs, fused with Reciprocal Rank Fusion:
- **Vector leg** — HNSW cosine (`embedding <=> query_embedding`), top `match_count * 2`
- **FTS leg** — `websearch_to_tsquery('simple', query_keywords)` ranked by `ts_rank_cd`
- **Fusion** — `score = 1/(rrf_k + vector_rank) + 1/(rrf_k + fts_rank)`

Both legs exclude `classification_status = 'rejected'`. Returns `rrf_score`,
`vector_rank`, `fts_rank`, and `matched_by` (`'vector' | 'fts' | 'both'`).

## query_keywords vs raw question — the #1 failure mode
The FTS leg expects **pre-extracted keywords**, not the user's question.
`websearch_to_tsquery` ANDs terms together, so
`"What does the DA manifesto say about crime?"` → **0 FTS hits by design**, while
`"DA manifesto crime"` hits. Extraction lives in
`lib/knowledge/extract-keywords.ts` `extractKeywords()`: a Groq call
(`callGroq`, 3–6 keywords, proper nouns/parties/topics), degrading to
`simplifyQuestion()` (lowercased, punctuation-stripped question) on any failure —
it never throws. `searchByVector()` in `lib/knowledge/search.ts` runs
`embedText(query)` and `extractKeywords(query)` in parallel, then calls the RPC.

## Entry point and fallback chain
Call `searchKnowledgeBaseHybrid(query, limit)` from `lib/knowledge/search.ts`
(default limit 10). Never call the RPC directly from routes. Order of operations:
1. Vector+FTS via `match_knowledge_chunks`.
2. Constitution Chapter 9 priority path (`isConstitutionChapter9Query` → curated
   `ilike` lookups scored by `scoreConstitutionChapter9Row`) — prepended.
3. Manifesto priority path (`getManifestoSourceTitlesForQuery` matches the 14
   `MANIFESTO_SOURCE_ALIASES` entries → per-source `ilike` on `source_title`/`title`,
   low-value chunk demotion) — prepended, round-robin across parties.
4. Keyword + source-title fallbacks over the newest `CANDIDATE_LIMIT` (1200) rows —
   only when it's a document query or vector returned fewer than `limit` results.

The response reports `vectorAttempted`, `keywordFallbackUsed`, `sourceTitleFallbackUsed`,
and deduplicated `sources` — log these when debugging.

## Rerank status — read before adding one
A **Cohere rerank via AWS Bedrock** (agent and report queries only) was approved in the
2026-07-04 architecture decision (`docs/dev-logs/2026-07-04.md`) but is **not implemented**.
There is no rerank stage in the code today. If you implement it, gate it to agent/report
queries and keep `searchKnowledgeBaseHybrid` the single entry point.

## Province boost pattern (in `lib/ai/agent-context.ts`, not search.ts)
`buildAgentContext` runs `tagProvinces(userQuery)`; when a province is named, article
retrieval adds `.filter('province_tags', 'ov', '{kwazulu_natal,...}')` (array overlap).
If fewer than 5 province-tagged articles return, it keeps them on top and tops up with
general articles — coverage grows over time, so never hard-fail on thin province results.

## Common mistakes
- Passing the raw question as `query_keywords` (0 FTS hits; vector leg alone limps along).
- Using legacy `knowledge_base` column names — `knowledge_chunks` uses `content`,
  `source_title`, `title`, `document_type` (see schema.md).
- Forgetting the `classification_status != 'rejected'` filter in any new SQL leg.
- Changing embedding models without re-embedding: dimension is fixed at 1536
  (`text-embedding-3-small` in `lib/knowledge/embed.ts`); `embedding_model_version`
  tracks provenance.
- Bypassing the priority paths — Constitution/manifesto questions rely on them because
  generic RRF ranks table-of-contents chunks too high.
