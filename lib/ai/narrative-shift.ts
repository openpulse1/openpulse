import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import { Redis } from '@upstash/redis';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';
import { groq } from '@/lib/ai/glm';
import type { NarrativeShift, ShiftType } from '@/types';

const BASELINE_WINDOWS = [7, 14, 30];
const DEFAULT_SHIFT_THRESHOLD = 1.5;
const SPIKE_THRESHOLD_MULTIPLIER = 2.0;
const SUSTAINED_DAYS = 3;
const REVERSAL_MIN_DAYS = 7;
const NARRATIVE_CACHE_TTL = 6 * 60 * 60; // 6 hours in seconds
const MAX_SAMPLE_ARTICLES = 5;
const MIN_ARTICLES_FOR_SHIFT = 3;
const MIN_DISTINCT_SOURCES = 2;
const CURRENT_WINDOW_HOURS = 12;

// ============================================================
// Function 1: updateBaseline
// ============================================================

export async function updateBaseline(
  entityId: string,
  supabase?: SupabaseClient
): Promise<void> {
  const db = supabase ?? createServiceClient();

  for (const days of BASELINE_WINDOWS) {
    const result = await getWeightedSentiment(entityId, days);

    if (result.sample_count === 0) continue;

    // Calculate stddev from daily sentiment_scores
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const { data: scores } = await db
      .from('sentiment_scores')
      .select('avg_sentiment')
      .eq('entity_id', entityId)
      .gte('period_start', since);

    const values = (scores ?? []).map((s) => Number(s.avg_sentiment));
    const mean = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    const variance = values.length > 1
      ? values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1)
      : 0;
    const stddev = Math.sqrt(variance);

    // Upsert baseline
    const { data: existing } = await db
      .from('temporal_baselines')
      .select('id')
      .eq('entity_id', entityId)
      .eq('baseline_window_days', days)
      .eq('source', 'rss')
      .single();

    if (existing) {
      await db.from('temporal_baselines').update({
        avg_sentiment: result.weighted_score,
        std_sentiment: stddev,
        avg_volume: result.sample_count / days,
        std_volume: 0,
        stddev_score: stddev,
        computed_at: new Date().toISOString(),
      }).eq('id', existing.id);
    } else {
      await db.from('temporal_baselines').insert({
        entity_id: entityId,
        source: 'rss',
        baseline_window_days: days,
        avg_sentiment: result.weighted_score,
        std_sentiment: stddev,
        avg_volume: result.sample_count / days,
        std_volume: 0,
        stddev_score: stddev,
        shift_threshold: DEFAULT_SHIFT_THRESHOLD,
      });
    }
  }
}

// ============================================================
// Function 2: detectShifts
// ============================================================

export async function detectShifts(
  entityId: string,
  supabase?: SupabaseClient
): Promise<NarrativeShift[]> {
  const db = supabase ?? createServiceClient();
  const detectedShifts: NarrativeShift[] = [];

  // Get 7-day baseline
  const { data: baseline } = await db
    .from('temporal_baselines')
    .select('*')
    .eq('entity_id', entityId)
    .eq('baseline_window_days', 7)
    .eq('source', 'rss')
    .single();

  if (!baseline) return [];

  const baselineScore = Number(baseline.avg_sentiment);
  const stddev = Number(baseline.stddev_score ?? baseline.std_sentiment ?? 0);
  const threshold = Number(baseline.shift_threshold ?? DEFAULT_SHIFT_THRESHOLD);

  if (stddev === 0) return []; // Not enough variance to detect shifts

  // Get current 12h sentiment
  const current = await getWeightedSentiment(entityId, CURRENT_WINDOW_HOURS / 24);
  if (current.sample_count === 0) return [];

  // Enforce minimum article volume and distinct source diversity in the 12h window
  const windowStart = new Date(Date.now() - CURRENT_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
  const { data: windowArticles } = await db
    .from('articles')
    .select('source_name')
    .gte('published_at', windowStart)
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]));
  const articleCount = (windowArticles ?? []).length;
  const distinctSources = new Set((windowArticles ?? []).map((a) => a.source_name).filter(Boolean));
  if (articleCount < MIN_ARTICLES_FOR_SHIFT) return [];
  if (distinctSources.size < MIN_DISTINCT_SOURCES) return [];

  const currentScore = current.weighted_score;
  const deviation = currentScore - baselineScore;
  const deviationStddevs = Math.abs(deviation) / stddev;

  // Check if deviation exceeds threshold
  if (deviationStddevs < threshold) {
    // No shift — resolve any active shifts for this entity
    await resolveActiveShifts(entityId, db);
    return [];
  }

  // Classify the shift
  const shiftType = await classifyShiftType(entityId, deviation, deviationStddevs, db);

  // Check if there's already an active shift for this entity
  const { data: activeShift } = await db
    .from('narrative_shifts')
    .select('id')
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .single();

  if (activeShift) return []; // Already tracking this shift

  // Get recent article titles for narrative classification
  const { data: recentArticles } = await db
    .from('articles')
    .select('id, title')
    .eq('classifier_stage', 'llm')
    .order('created_at', { ascending: false })
    .limit(MAX_SAMPLE_ARTICLES);

  // Filter articles that mention this entity
  const { data: entityArticles } = await db
    .from('articles')
    .select('id, title, entity_mentions')
    .eq('classifier_stage', 'llm')
    .order('created_at', { ascending: false })
    .limit(50);

  const relevantArticles = (entityArticles ?? [])
    .filter((a) => {
      const mentions = a.entity_mentions as Array<{ entity_id: string }>;
      return mentions?.some((m) => m.entity_id === entityId);
    })
    .slice(0, MAX_SAMPLE_ARTICLES);

  const articleTitles = relevantArticles.map((a) => a.title).filter(Boolean);
  const sampleIds = relevantArticles.map((a) => a.id);

  // Get entity name for narrative classification
  const { data: entity } = await db
    .from('entities')
    .select('name')
    .eq('id', entityId)
    .single();

  const entityName = entity?.name ?? 'Unknown Entity';

  // Classify the narrative
  const narrativeTag = await classifyNarrative(
    entityName,
    articleTitles,
    shiftType,
    deviation
  );

  // Insert shift
  const { data: inserted } = await db
    .from('narrative_shifts')
    .insert({
      entity_id: entityId,
      shift_type: shiftType,
      magnitude: Math.round(deviationStddevs * 100) / 100,
      baseline_score: Math.round(baselineScore * 100) / 100,
      current_score: Math.round(currentScore * 100) / 100,
      narrative_tag: narrativeTag,
      source_count: current.sample_count,
      sample_article_ids: sampleIds,
    })
    .select()
    .single();

  if (inserted) {
    detectedShifts.push(inserted as NarrativeShift);
  }

  return detectedShifts;
}

async function classifyShiftType(
  entityId: string,
  deviation: number,
  deviationStddevs: number,
  db: SupabaseClient
): Promise<ShiftType> {
  const isPositive = deviation > 0;

  // Spike: > 2.0 stddev in single day
  if (deviationStddevs >= SPIKE_THRESHOLD_MULTIPLIER) {
    return isPositive ? 'spike_positive' : 'spike_negative';
  }

  // Check for sustained pattern (3+ consecutive days)
  const threeDaysAgo = new Date(Date.now() - SUSTAINED_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data: recentScores } = await db
    .from('sentiment_scores')
    .select('avg_sentiment, period_start')
    .eq('entity_id', entityId)
    .gte('period_start', threeDaysAgo)
    .order('period_start', { ascending: true });

  const scores = (recentScores ?? []).map((s) => Number(s.avg_sentiment));

  // Check for reversal: was trending in opposite direction for 7+ days
  const sevenDaysAgo = new Date(Date.now() - REVERSAL_MIN_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data: weekScores } = await db
    .from('sentiment_scores')
    .select('avg_sentiment')
    .eq('entity_id', entityId)
    .gte('period_start', sevenDaysAgo)
    .order('period_start', { ascending: true });

  const weekValues = (weekScores ?? []).map((s) => Number(s.avg_sentiment));
  if (weekValues.length >= REVERSAL_MIN_DAYS) {
    const firstHalf = weekValues.slice(0, Math.floor(weekValues.length / 2));
    const secondHalf = weekValues.slice(Math.floor(weekValues.length / 2));
    const firstAvg = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const secondAvg = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;

    // Direction change
    if ((firstAvg < 0 && secondAvg > 0) || (firstAvg > 0 && secondAvg < 0)) {
      return isPositive ? 'reversal_positive' : 'reversal_negative';
    }
  }

  // Sustained: same direction for 3+ days
  if (scores.length >= SUSTAINED_DAYS) {
    const allSameDirection = scores.every((s) => isPositive ? s > 0 : s < 0);
    if (allSameDirection) {
      return isPositive ? 'sustained_recovery' : 'sustained_decline';
    }
  }

  // Default to spike
  return isPositive ? 'spike_positive' : 'spike_negative';
}

async function resolveActiveShifts(
  entityId: string,
  db: SupabaseClient
): Promise<number> {
  const { data } = await db
    .from('narrative_shifts')
    .update({
      is_active: false,
      resolved_at: new Date().toISOString(),
    })
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .select('id');

  return data?.length ?? 0;
}

// ============================================================
// Function 3: classifyNarrative
// ============================================================

export async function classifyNarrative(
  entityName: string,
  recentArticleTitles: string[],
  shiftType: string,
  sentimentDelta: number
): Promise<string> {
  const cacheKey = narrativeCacheKey(entityName, recentArticleTitles);

  // Check Redis cache
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    const cached = await redis.get<string>(`narrative:${cacheKey}`);
    if (cached) return cached;
  } catch {
    // Cache miss or unavailable
  }

  const prompt = `Given this South African political entity and recent news, provide a 2-4 word narrative tag.

Entity: ${entityName}
Shift type: ${shiftType}
Sentiment change: ${sentimentDelta > 0 ? '+' : ''}${sentimentDelta.toFixed(2)}

Recent article titles:
${recentArticleTitles.slice(0, 5).map((t) => `- ${t}`).join('\n')}

Respond with ONLY a 2-4 word narrative tag. No quotes, no explanation. Examples: "Corruption scandal", "Coalition pressure", "Electoral momentum", "Budget fallout"`;

  // Try Groq primary
  let tag: string | null = null;
  if (process.env.GROQ_API_KEY) {
    try {
      const completion = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 50,
      });
      tag = completion.choices[0]?.message?.content?.trim() ?? null;
    } catch (err) {
      console.error('[narrative-shift][groq] Groq tag generation failed, falling back to OpenRouter:', err instanceof Error ? err.message : err);
    }
  }

  // Fallback to OpenRouter
  if (!tag && process.env.OPENROUTER_API_KEY) {
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'X-Title': 'OpenPulse',
        },
        body: JSON.stringify({
          model: 'google/gemma-4-31b-it:free',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3,
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const raw = data.choices?.[0]?.message?.content?.trim();
        if (raw) {
          tag = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
        }
      }
    } catch {
      // Both failed
    }
  }

  // Fallback to generic tag
  if (!tag) {
    const direction = sentimentDelta > 0 ? 'positive' : 'negative';
    tag = `${shiftType.replace('_', ' ')} ${direction}`;
  }

  // Truncate to reasonable length
  tag = tag.replace(/["']/g, '').slice(0, 50);

  // Cache the result
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    await redis.set(`narrative:${cacheKey}`, tag, { ex: NARRATIVE_CACHE_TTL });
  } catch {
    // Non-fatal
  }

  return tag;
}

function narrativeCacheKey(entityName: string, titles: string[]): string {
  const content = `${entityName}:${titles.slice(0, 5).join('|')}`;
  return createHash('md5').update(content).digest('hex');
}
