import Groq from 'groq-sdk';
import { createHash } from 'crypto';
import { getCachedSentiment, setCachedSentiment } from '@/lib/redis/cache';
import { createServiceClient } from '@/lib/supabase/server';
import type { EntityContext, SentimentResult, EntityMention, IssueCategory, NarrativeShift } from '@/types';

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

async function callClaude(
  content: string,
  contentType: string,
  entityContext: EntityContext[]
): Promise<SentimentResult | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn('[sentiment][claude] ANTHROPIC_API_KEY not set, skipping Claude');
    return null;
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        temperature: 0.1,
        system: buildSystemPrompt(),
        messages: [
          { role: 'user', content: buildUserPrompt(content, entityContext) },
        ],
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error('[sentiment][claude] Claude API error:', {
        status: response.status,
        statusText: response.statusText,
        body: errorBody,
      });
      return null;
    }

    const data = await response.json() as {
      content?: Array<{ type: string; text?: string }>;
    };
    const raw = data.content?.[0]?.text;
    if (!raw) {
      console.error('[sentiment][claude] Empty response from Claude. Full response:', JSON.stringify(data, null, 2));
      return null;
    }

    // Strip markdown fences if present
    const cleaned = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
    const result = parseResponse(cleaned, contentType, 'claude-sonnet-4-6');
    if (!result) {
      console.error('[sentiment][claude] Failed to parse Claude response. Raw:', raw);
    }
    return result;
  } catch (err: unknown) {
    const error = err as Error;
    console.error('[sentiment][claude] Claude fetch error:', {
      message: error.message,
      stack: error.stack,
    });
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

  // 2. Try Claude primary
  let result: SentimentResult | null = null;
  try {
    result = await callClaude(content, contentType, entityContext);
  } catch (err) {
    console.error(`[sentiment] Claude failed for ${cacheKey}:`, err instanceof Error ? err.message : err);
  }

  // 3. Fallback to Groq
  if (!result) {
    try {
      result = await callGroq(content, contentType, entityContext);
    } catch (err) {
      console.error(`[sentiment] Groq failed for ${cacheKey}:`, err instanceof Error ? err.message : err);
    }
  }

  // 4. Fallback to OpenRouter
  if (!result) {
    try {
      result = await callOpenRouter(content, contentType, entityContext);
    } catch (err) {
      console.error(`[sentiment] OpenRouter failed for ${cacheKey}:`, err instanceof Error ? err.message : err);
    }
  }

  // 5. All providers failed
  if (!result) {
    console.error(`[sentiment] All providers failed for content hash ${cacheKey}`);
    return null;
  }

  // 6. Cache successful result
  try {
    await setCachedSentiment(cacheKey, result);
  } catch {
    // Non-fatal — result still valid
  }

  return result;
}

export interface WeightedSentimentResult {
  weighted_score: number;
  raw_score: number;
  sample_count: number;
  top_sources: string[];
}

export async function getWeightedSentiment(
  entityId: string,
  days: number
): Promise<WeightedSentimentResult> {
  const supabase = createServiceClient();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from('sentiment_scores')
    .select('avg_sentiment, weight, sample_count, source')
    .eq('entity_id', entityId)
    .gte('period_start', since);

  if (error) throw error;

  const rows = data ?? [];
  if (rows.length === 0) {
    return { weighted_score: 0, raw_score: 0, sample_count: 0, top_sources: [] };
  }

  let weightedSum = 0;
  let totalWeight = 0;
  let rawSum = 0;
  let totalSamples = 0;
  const sourceCounts = new Map<string, number>();

  for (const row of rows) {
    const w = Number(row.weight) || 1.0;
    const score = Number(row.avg_sentiment);
    const count = Number(row.sample_count);

    weightedSum += score * w;
    totalWeight += w;
    rawSum += score;
    totalSamples += count;

    sourceCounts.set(row.source, (sourceCounts.get(row.source) ?? 0) + count);
  }

  const topSources = [...sourceCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([source]) => source);

  return {
    weighted_score: totalWeight > 0 ? weightedSum / totalWeight : 0,
    raw_score: rows.length > 0 ? rawSum / rows.length : 0,
    sample_count: totalSamples,
    top_sources: topSources,
  };
}

export interface SentimentTrajectory {
  dates: string[];
  weighted_scores: number[];
  raw_scores: number[];
  baseline: number;
  stddev: number;
  active_shifts: NarrativeShift[];
}

export async function getSentimentTrajectory(
  entityId: string,
  days: number
): Promise<SentimentTrajectory> {
  const supabase = createServiceClient();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  // Get daily scores
  const { data: scores } = await supabase
    .from('sentiment_scores')
    .select('period_start, avg_sentiment, weight')
    .eq('entity_id', entityId)
    .gte('period_start', since)
    .order('period_start', { ascending: true });

  const dates: string[] = [];
  const weightedScores: number[] = [];
  const rawScores: number[] = [];

  for (const row of scores ?? []) {
    dates.push(row.period_start.split('T')[0]);
    rawScores.push(Number(row.avg_sentiment));
    const w = Number(row.weight) || 1.0;
    weightedScores.push(Number(row.avg_sentiment) * w);
  }

  // Get 7-day baseline
  const { data: baseline } = await supabase
    .from('temporal_baselines')
    .select('avg_sentiment, stddev_score, std_sentiment')
    .eq('entity_id', entityId)
    .eq('baseline_window_days', 7)
    .eq('source', 'rss')
    .single();

  // Get active shifts
  const { data: shifts } = await supabase
    .from('narrative_shifts')
    .select('*')
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .order('detected_at', { ascending: false });

  return {
    dates,
    weighted_scores: weightedScores,
    raw_scores: rawScores,
    baseline: Number(baseline?.avg_sentiment ?? 0),
    stddev: Number(baseline?.stddev_score ?? baseline?.std_sentiment ?? 0),
    active_shifts: (shifts ?? []) as NarrativeShift[],
  };
}
