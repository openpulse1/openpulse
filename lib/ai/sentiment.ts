import Groq from 'groq-sdk';
import { createHash } from 'crypto';
import { getCachedSentiment, setCachedSentiment } from '@/lib/redis/cache';
import type { EntityContext, SentimentResult, EntityMention, IssueCategory } from '@/types';

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const VALID_ISSUES: IssueCategory[] = [
  'electricity', 'water', 'crime', 'housing', 'land', 'unemployment', 'economy',
];

const CONFIDENCE_CAPS: Record<string, number> = {
  article: 0.95,
  social_post: 0.80,
  youtube_transcript: 0.40,
};

function buildSystemPrompt(): string {
  return `You are a South African political sentiment analyst. Return only valid JSON. No markdown, no explanation, no code fences.

Your response must be a single JSON object with this exact structure:
{
  "entity_mentions": [{"entity_id": "string", "sentiment_score": number, "confidence": number}],
  "dominant_themes": ["string"],
  "issue_categories": ["string"],
  "classifier_confidence": number
}

Rules:
- entity_mentions: array of objects for each entity detected in the content. sentiment_score ranges from -1.0 (maximally negative) to 1.0 (maximally positive). confidence ranges from 0.0 to 1.0.
- dominant_themes: up to 5 key themes from the content.
- issue_categories: only from this list: electricity, water, crime, housing, land, unemployment, economy. Empty array if none apply.
- classifier_confidence: your overall confidence in this analysis, 0.0 to 1.0.
- Only include entities that are actually mentioned or clearly referenced in the content.`;
}

function buildUserPrompt(content: string, entityContext: EntityContext[]): string {
  const entities = entityContext.map((e) =>
    `{ id: "${e.entity_id}", name: "${e.name}", keywords: [${e.keywords.map((k) => `"${k}"`).join(', ')}] }`
  ).join('\n');

  return `Analyse sentiment toward each mentioned entity in this content.

Content:
${content.slice(0, 4000)}

Known entities:
${entities}`;
}

function contentHash(content: string): string {
  return createHash('md5').update(content).digest('hex');
}

function clampConfidence(mentions: EntityMention[], cap: number): EntityMention[] {
  return mentions.map((m) => ({
    ...m,
    confidence: Math.min(m.confidence, cap),
  }));
}

function validateIssues(issues: string[]): IssueCategory[] {
  return issues.filter((i): i is IssueCategory =>
    VALID_ISSUES.includes(i as IssueCategory)
  );
}

function parseResponse(
  raw: string,
  contentType: string,
  modelUsed: string
): SentimentResult | null {
  try {
    const parsed = JSON.parse(raw);
    const cap = CONFIDENCE_CAPS[contentType] ?? 0.95;

    return {
      entity_mentions: clampConfidence(parsed.entity_mentions ?? [], cap),
      dominant_themes: (parsed.dominant_themes ?? []).slice(0, 5),
      issue_categories: validateIssues(parsed.issue_categories ?? []),
      classifier_confidence: Math.min(parsed.classifier_confidence ?? 0, cap),
      model_used: modelUsed,
      cached: false,
    };
  } catch {
    return null;
  }
}

async function callGroq(
  content: string,
  contentType: string,
  entityContext: EntityContext[]
): Promise<SentimentResult | null> {
  try {
    const completion = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: buildSystemPrompt() },
        { role: 'user', content: buildUserPrompt(content, entityContext) },
      ],
      temperature: 0.1,
      response_format: { type: 'json_object' },
    });

    const raw = completion.choices[0]?.message?.content;
    if (!raw) {
      console.error('[sentiment][groq] Empty response from Groq. Full completion:', JSON.stringify(completion, null, 2));
      return null;
    }

    const result = parseResponse(raw, contentType, 'groq');
    if (!result) {
      console.error('[sentiment][groq] Failed to parse Groq response. Raw:', raw);
    }
    return result;
  } catch (err: unknown) {
    const error = err as Error & { status?: number; error?: unknown; response?: { status: number; statusText: string } };
    console.error('[sentiment][groq] Groq API error:', {
      message: error.message,
      status: error.status ?? error.response?.status,
      statusText: error.response?.statusText,
      errorBody: error.error,
      stack: error.stack,
    });
    throw err;
  }
}

async function callOpenRouter(
  content: string,
  contentType: string,
  entityContext: EntityContext[]
): Promise<SentimentResult | null> {
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'X-Title': 'OpenPulse',
      },
      body: JSON.stringify({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        messages: [
          { role: 'system', content: buildSystemPrompt() },
          { role: 'user', content: buildUserPrompt(content, entityContext) },
        ],
        temperature: 0.1,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error('[sentiment][openrouter] OpenRouter API error:', {
        status: response.status,
        statusText: response.statusText,
        body: errorBody,
      });
      return null;
    }

    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) {
      console.error('[sentiment][openrouter] Empty response from OpenRouter. Full response:', JSON.stringify(data, null, 2));
      return null;
    }

    // Strip markdown fences if present (some models wrap JSON)
    const cleaned = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
    const result = parseResponse(cleaned, contentType, 'openrouter');
    if (!result) {
      console.error('[sentiment][openrouter] Failed to parse OpenRouter response. Raw:', raw);
    }
    return result;
  } catch (err: unknown) {
    const error = err as Error;
    console.error('[sentiment][openrouter] OpenRouter fetch error:', {
      message: error.message,
      stack: error.stack,
    });
    throw err;
  }
}

export async function analyseSentiment(
  content: string,
  contentType: 'article' | 'social_post' | 'youtube_transcript',
  entityContext: EntityContext[],
  urlHash?: string
): Promise<SentimentResult | null> {
  const cacheKey = urlHash ?? contentHash(content);

  // 1. Check Redis cache
  try {
    const cached = await getCachedSentiment(cacheKey);
    if (cached) {
      return { ...cached, model_used: 'cached', cached: true };
    }
  } catch {
    // Cache miss or Redis error — continue to LLM
  }

  // 2. Try Groq primary
  let result: SentimentResult | null = null;
  try {
    result = await callGroq(content, contentType, entityContext);
  } catch (err) {
    console.error(`[sentiment] Groq failed for ${cacheKey}:`, err instanceof Error ? err.message : err);
  }

  // 3. Fallback to OpenRouter
  if (!result) {
    try {
      result = await callOpenRouter(content, contentType, entityContext);
    } catch (err) {
      console.error(`[sentiment] OpenRouter failed for ${cacheKey}:`, err instanceof Error ? err.message : err);
    }
  }

  // 4. Both failed
  if (!result) {
    console.error(`[sentiment] All providers failed for content hash ${cacheKey}`);
    return null;
  }

  // 5. Cache successful result
  try {
    await setCachedSentiment(cacheKey, result);
  } catch {
    // Non-fatal — result still valid
  }

  return result;
}
