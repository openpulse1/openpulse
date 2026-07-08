# Agent Prompt Patterns Skill

**Purpose:** How the Pulse agent turns a user query into a grounded answer, and how to modify prompts without breaking the grounding contracts.

## When to apply
- Editing `lib/ai/agent-prompt.ts`, `lib/ai/agent-context.ts`, or `app/api/agent/*`
- Adding a new request type or context section
- Debugging hallucinated claims, wrong time windows, or leaked internals

## End-to-end flow (`app/api/agent/chat/route.ts`)
1. `getCurrentClientOrThrow()` — Clerk-backed client auth.
2. `classifyQueryIntent(message)` → one of:
   `greeting` | `vague_or_empty` | `help_request` (all three get canned responses,
   **no LLM call, no context build**) | `morning_brief_request` | `intelligence_query`.
   Entity-lookup prefixes ("tell me about ...", "compare X", "relationship between ...")
   force `intelligence_query`.
3. `buildAgentContext(clientId, messageText, undefined, { pinnedArticleId })`.
4. `buildSystemPrompt(context, [], requestType)` where requestType is
   `'query' | 'morning_brief' | 'weekly_summary'`.
5. Provider chain: **Gemini primary** (`callGemini`), **Groq fallback**
   (`callGroq`, `llama-3.3-70b-versatile`). Rate-limit and retryable errors map to
   fixed user-safe messages.
6. Response is buffered, memory tags stripped, then streamed as SSE.

## buildAgentContext (`lib/ai/agent-context.ts`) — what the prompt gets
- **Time window** from the query text: "today"/"brief" → 24h, "this week" → 7d,
  "latest" → no cutoff, default 48h (falls back to latest-available when <10 articles).
- **Entity registry matches**: top 5 `entities` rows scored against query terms
  (name > slug > aliases > description).
- **Province boost**: `tagProvinces(userQuery)` → `province_tags` overlap filter on
  articles, topped up when thin (see geo-tagging.md).
- **Historical fallback**: entity-specific queries pull up to 10 articles from the last
  180 days via `entity_mentions` containment, labeled as older context.
- **Proxy risk candidates**: derived only from alert events, negative narrative shifts,
  volume spikes, and negative mentions (< −0.2) — the model may not invent its own.
- **Knowledge chunks**: `searchKnowledgeBaseHybrid(userQuery)` — Groq keyword extraction
  feeds `match_knowledge_chunks(query_embedding, query_keywords, match_count)`; raw
  questions get zero FTS hits, which is why extraction is upstream (see retrieval.md).
- `entity_confidence_signals`, pinned article (allowlisted metadata), client memory.

## Prompt structure (`buildSystemPrompt` in `lib/ai/agent-prompt.ts`)
Two prompt shapes:
- **Document-grounded** (`is_document_grounded_query` + evidence): answers ONLY from
  KNOWLEDGE BASE EVIDENCE, cites document names, bans coverage-thin language, and
  bypasses session history.
- **Standard intelligence**: PULSE persona + labeled sections (PINNED SIGNAL, ENTITY
  REGISTRY MATCHES, ENTITY CONFIDENCE SIGNALS, CURRENT ARTICLES, RELEVANT HISTORICAL
  ARTICLES, WATCHLIST, RECENT ALERTS, RECENT NARRATIVES, PROXY RISK CANDIDATES,
  KNOWLEDGE BASE, DATA LIMITATIONS). Every claim must trace to a section; the exact
  refusal string is "Insufficient OpenPulse context to answer this question."

Word budgets: query 300 (650 when comparing multiple manifestos), briefs/summaries 500.
Token guard trims articles to 3, then compacts the watchlist, targeting ~5,000 tokens.

## Brief format
`morning_brief` appends a mandatory 5-section structure: 1. OVERNIGHT SUMMARY (cited),
2. PROXY RISK ENTITY (from PROXY RISK CANDIDATES only), 3. ACTIVE NARRATIVES,
4. ALERTS FIRED, 5. RECOMMENDED ACTIONS. `weekly_summary` has its own digest structure.
Saying "morning brief"/"brief me" in chat upgrades requestType automatically.

## Confidence display
Hidden by default. `wantsDetailedEvidence()` (regex for confidence/sources/evidence/
citations) gates whether the model may show it. Rules: HIGH requires an exact registry
match **plus** direct `entity_mentions` support; MEDIUM = exact match with thin coverage
or direct historical match; LOW = inferred/text-search-only. The model must use the
precomputed `entity_confidence_signals`, not judge directness itself.

## Common mistakes
- Adding a context section without a corresponding prompt rule saying when it may be
  used — the grounding rules are per-section, and unlabeled data invites hallucination.
- Weakening exact-string contracts ("Insufficient OpenPulse context...",
  "PROXY RISK READ, NOT A FORMAL RISK SCORE") — the UI and tests match on them.
- Letting infra language through: pipeline, ingestion, circuit breaker, feed status are
  banned in visible output (hard rules appended in the chat route).
- Markdown in responses — plain text only, hyphen bullets, no `**bold**`/`###`.
- Assuming Groq is primary — Gemini is; Groq is fallback plus keyword extraction.
- Forgetting the `[REMEMBER: key = value]` memory notation is stripped before display —
  never render it, never fabricate memories.
