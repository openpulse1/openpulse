---
name: openpulse-pulse-internals
description: How PULSE turns a question into an answer today — route, context assembly, retrieval legs, prompt budget and trimming, providers, grounding contracts — with the current known defects. Use before changing lib/ai/agent-context.ts, lib/ai/agent-prompt.ts, lib/knowledge/search.ts or the agent chat route, and when an answer is thin or wrong.
---

# PULSE internals (verified against code, 4 Nov 2026)

## Path
`app/api/agent/chat/route.ts` → `getCurrentClientOrThrow()` (Clerk) → intent
(`greeting`/`vague_or_empty`/`help_request` get canned replies, no model call) →
`buildAgentContext()` (`lib/ai/agent-context.ts`, ~4,300 lines) → `buildSystemPrompt()`
(`lib/ai/agent-prompt.ts`) → `lib/ai/pulse-provider.ts`: **DeepSeek-V4.1-Flash** primary,
Gemini fallback → buffered, memory tags stripped, streamed as SSE.

## Context assembly (what gets fetched)
- Keyword extraction: `lib/knowledge/extract-keywords.ts` via DeepSeek (`purpose: 'keywords'`,
  ~4.5 s on 4 Nov — the slowest context stage); falls back to a simplified question.
- Entity registry matches (`load_entity_query_context_v2`), current articles (time window
  from the question: 24h / 48h / 7d / latest; up to 50 candidates plus a relevance leg),
  historical articles (180 days via `entity_mentions` containment), alerts, narratives,
  proxy-risk candidates, watchlist, client memory.
- Knowledge: `searchKnowledgeBaseHybrid(query, limit, keywords)` on **every** query
  (`lib/knowledge/search.ts`): `match_knowledge_chunks` (HNSW vector + FTS on extracted
  keywords, RRF fusion) plus Constitution chapter 9 and manifesto priority paths and
  keyword/title fallbacks. 10 results for general questions; document-grounded questions
  (`isDocumentKnowledgeQuery`) use different limits and a document-only prompt.
- PMG: `searchPmgContent` (6 records).

## Prompt budget and trimming — the current defect
- Soft target `SYSTEM_PROMPT_TOKEN_TARGET = 5000`; hard ceiling
  `FINAL_INPUT_TOKEN_BUDGET = 14_000`. Trimming starts at the soft target.
- Order: (1) supporting material — knowledge chunks and PMG — keeping at most two chunks
  that pass a lexical relevance test; (2) article excerpts; (3) whole articles.
- Effect (4 Nov, both diagnosed requests): ten retrieved Madlanga Commission documents and
  six PMG records removed, `knowledge_chunk_count: 0`, while the final request was ~8,500
  tokens of the 14,000 allowed; the model was given no evidence for the question.
  Evidence: `~/openpulse-evidence/pulse-diagnosis-20261104/`.
- Direction agreed for the retrieval work: question-specific evidence first, ambient
  context fills what remains; budget against the real ceiling.

## Grounding contracts (keep)
- Every claim traces to a labelled context section; the exact refusal string is
  "Insufficient OpenPulse context to answer this question."
- Plain text, hyphen bullets, no markdown; no infrastructure words (pipeline, ingestion,
  circuit breaker, feed status) in answers; proxy risk only from PROXY RISK CANDIDATES
  ("PROXY RISK READ, NOT A FORMAL RISK SCORE").
- Confidence shown only on request, from precomputed `entity_confidence_signals`.
- `[REMEMBER: key = value]` notation is stripped before display; never fabricate memories.
- Morning brief: five fixed sections; weekly summary its own structure.

## Debugging an answer
Read the request's `AppServiceConsoleLogs` lines: `[agent/context] knowledge retrieval`
(found), `[agent-prompt] prompt budget` and `knowledge selection` (kept),
`excerpt selection` (articles rendered or omitted), `[deepseek] generation` (calls).
Find the first stage where the right evidence disappears before touching prompts or models.

## Classification and sentiment (pipeline side)
Keyword stage (`lib/ai/keyword-classifier.ts`, confidence 0.30) → DeepSeek classifier
(`lib/ai/classifier.ts`) when keyword confidence is below 0.35 → AFINN + SA lexicon
sentiment (`lib/ai/sentiment.ts`, no model call), per-entity `entity_mentions`, daily
aggregates in `sentiment_scores`. Embeddings: OpenAI `text-embedding-3-small` (1536).
