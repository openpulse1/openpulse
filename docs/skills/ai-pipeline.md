# AI Pipeline Skill

## Model-Agnostic Service Layer
Always implement at `lib/ai/sentiment.ts`. Single exported function:
```typescript
export async function analyseSentiment(
  content: string,
  contentType: 'article' | 'social_post' | 'youtube_transcript',
  entityContext: EntityContext[]
): Promise<SentimentResult>
```

## Output Schema (always this shape)
```typescript
interface SentimentResult {
  entity_mentions: Array<{
    entity_id: string
    sentiment_score: number  // -1 to 1
    confidence: number       // 0 to 1
  }>
  dominant_themes: string[]  // max 5
  issue_categories: string[] // electricity|water|crime|housing|land|unemployment|economy
  classifier_confidence: number
  model_used: string
  cached: boolean
}
```

## Groq Prompt Pattern
System: You are a South African political sentiment analyst. Return only valid JSON.
User: Analyse sentiment toward each mentioned entity in this content. Content: {content}. Known entities: {entityContext}

## Redis Cache Key
`sentiment:{url_hash}` — TTL 86400 (24 hours)
Always check before calling any model. Always write after successful model call.

## Fallback Chain
1. Check Redis cache
2. Try Groq (llama-3.1-70b-versatile)
3. On Groq error/rate limit — try OpenRouter (meta-llama/llama-3.1-70b-instruct:free)
4. On both fail — log error, mark article for retry, do not crash pipeline

## Batch Processing for Social Posts
Group 25 posts per LLM call. Never process social posts individually.
