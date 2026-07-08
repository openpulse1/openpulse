# AI Pipeline Skill

**Purpose:** How the two-stage classification and sentiment pipeline actually works today, and how to modify it without breaking its contracts.

## When to apply
- Changing anything in `lib/ai/` (classifiers, sentiment, providers)
- Adding a new content source that must flow through classification
- Debugging articles stuck in a `classifier_stage`
- Swapping or adding an AI provider

## Current provider map (verify before assuming)
| Job | File | Provider / model |
|---|---|---|
| Stage 1 classification | `lib/ai/keyword-classifier.ts` | None — keyword arrays, free, sync |
| Stage 2 relevance classification | `lib/ai/classifier.ts` (`classifyWithLLM`) | OpenRouter `google/gemma-4-31b-it:free` |
| Sentiment scoring | `lib/ai/sentiment.ts` (`analyseSentiment`) | **AFINN-165 + SA lexicon extras — no LLM call** |
| Agent chat (primary) | `lib/ai/gemini.ts` (`callGemini`) | Gemini |
| Agent chat (fallback) + keyword extraction | `lib/ai/groq.ts` (`callGroq`) | Groq `llama-3.3-70b-versatile` (exported as `GROQ_MODEL`) |
| Embeddings | `lib/knowledge/embed.ts` (`embedText`) | OpenAI `text-embedding-3-small` (1536 dims) |

Do NOT write new code assuming sentiment goes through Groq. `analyseSentiment` runs the
`sentiment` npm package with `SA_EXTRAS` (SA political vocabulary: corruption −5,
loadshedding −3, tenderpreneur −4, etc.) and returns `model_used: 'afinn'`.

## Pipeline flow
1. Ingestion writes articles with `classifier_stage: 'unprocessed'`.
2. Stage 1: keyword classifier matches entity keyword arrays, writes `entity_mentions`
   with `confidence: 0.3` (`KEYWORD_CONFIDENCE` in `lib/ai/keyword-classifier.ts`),
   sets `classifier_stage: 'keyword'`.
3. Stage 2: `classifyWithLLM` in `lib/ai/classifier.ts` — skipped entirely when
   `keywordConfidence >= 0.35` (`KEYWORD_CONFIDENCE_THRESHOLD`).
4. Sentiment: `lib/ai/llm-processor.ts` `processArticle()`:
   - fetches via `getKeywordClassifiedArticles()` — `classifier_stage='keyword'`,
     `retry_count < 3` (`MAX_RETRIES`), 15-min retry cooldown (`RETRY_COOLDOWN_MINUTES`)
   - calls `analyseSentiment(content, 'article', entityContext, url_hash)`
   - merges mentions (`mergeEntityMentions` — LLM/AFINN mentions override keyword ones)
   - sets `classifier_stage: 'llm'` on success, `'failed'` when retries exhausted
   - updates daily aggregates in `sentiment_scores` via `updateSentimentScores()`,
     weighted by `rss_feeds.source_weight`.

## Output contract (unchanged — always this shape)
```typescript
interface SentimentResult {
  entity_mentions: Array<{ entity_id: string; sentiment_score: number; confidence: number }>
  dominant_themes: string[]
  issue_categories: string[]
  classifier_confidence: number
  model_used: string
  cached: boolean
}
```

## Confidence caps (`CONFIDENCE_CAPS` in `lib/ai/sentiment.ts`)
- `article`: 0.95
- `social_post`: 0.80
- `youtube_transcript`: 0.40 (code-switching degrades auto-captions — surface in UI)
- keyword-only stage: 0.30

## Redis cache
`lib/redis/cache.ts` exposes `getCachedSentiment(urlHash)` / `setCachedSentiment(urlHash, result)`
— key `sentiment:{url_hash}`, TTL 86400s. **Currently unwired**: the AFINN path is free so
nothing calls these helpers. If you reintroduce an LLM sentiment path, wire the cache check
back in BEFORE the model call (CLAUDE.md non-negotiable).

## Common mistakes
- Assuming this skill's old content: previous versions documented a Groq
  `llama-3.1-70b-versatile` sentiment layer with OpenRouter fallback. That code is gone.
  Read `lib/ai/sentiment.ts` before every change.
- Writing a single sentiment score per article. Always per-entity JSONB `entity_mentions`.
- Forgetting the `'failed'` terminal stage — retry loops must move exhausted articles there.
- Raising confidence above the content-type cap.
- Calling providers directly from routes — go through the service functions above so a
  provider swap stays a one-file change.
