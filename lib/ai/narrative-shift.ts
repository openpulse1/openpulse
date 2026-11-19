import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';
import type { NarrativeShift, ShiftType } from '@/types';

const BASELINE_WINDOWS = [7, 14, 30];
const DEFAULT_SHIFT_THRESHOLD = 1.5;
const MAX_SAMPLE_ARTICLES = 5;
const MIN_ARTICLES_FOR_SHIFT = 3;
const MIN_DISTINCT_SOURCES = 2;
const WINDOW_DAYS = 7;
const SENTIMENT_DELTA_THRESHOLD = 0.3;
const VOLUME_SPIKE_MULTIPLIER = 2;
const SUSTAINED_ATTENTION_FLOOR = 10;

type NarrativeArticleRow = {
  id: string;
  title: string | null;
  source_name: string | null;
  published_at: string | null;
  created_at: string | null;
  entity_mentions: unknown;
  platform: string | null;
};

type MentionRow = {
  entity_id?: string | null;
  sentiment_score?: number | null;
};

type ShiftSignal = {
  shiftType: ShiftType;
  narrativeTag: string;
  magnitude: number;
};

function getMentions(value: unknown): MentionRow[] {
  return Array.isArray(value) ? value as MentionRow[] : [];
}

function effectiveArticleTime(article: NarrativeArticleRow): string | null {
  return article.published_at ?? article.created_at ?? null;
}

function effectiveArticleTimeMs(article: NarrativeArticleRow): number {
  const time = effectiveArticleTime(article);
  return time ? Date.parse(time) || 0 : 0;
}

function articleMentionsEntity(article: NarrativeArticleRow, entityId: string): boolean {
  return getMentions(article.entity_mentions).some((mention) => mention.entity_id === entityId);
}

function sentimentScoresForEntity(articles: NarrativeArticleRow[], entityId: string): number[] {
  return articles.flatMap((article) =>
    getMentions(article.entity_mentions)
      .filter((mention) => mention.entity_id === entityId && typeof mention.sentiment_score === 'number')
      .map((mention) => Number(mention.sentiment_score))
  );
}

function average(values: number[]): number {
  return values.length > 0
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
}

function countSources(articles: NarrativeArticleRow[]): number {
  return new Set(articles.map((article) => article.source_name).filter(Boolean)).size;
}

function rounded(value: number): number {
  return Math.min(99.99, Math.round(value * 100) / 100);
}

function pickSampleArticleIds(articles: NarrativeArticleRow[]): string[] {
  return articles
    .sort((a, b) => effectiveArticleTimeMs(b) - effectiveArticleTimeMs(a))
    .slice(0, MAX_SAMPLE_ARTICLES)
    .map((article) => article.id);
}

// ============================================================
// Function 1: updateBaseline
// ============================================================

export async function updateBaseline(
  entityId: string,
  supabase?: SupabaseClient
): Promise<void> {
  const db = supabase ?? createServiceClient();

  for (const days of BASELINE_WINDOWS) {
    const result = await getWeightedSentiment(entityId, days, db);

    if (result.sample_count === 0) continue;

    // Calculate stddev from daily sentiment_scores
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const { data: scores, error: scoresError } = await db
      .from('sentiment_scores')
      .select('avg_sentiment')
      .eq('entity_id', entityId)
      .gte('period_start', since);

    if (scoresError) throw scoresError;

    const values = (scores ?? []).map((s) => Number(s.avg_sentiment));
    const mean = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    const variance = values.length > 1
      ? values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1)
      : 0;
    const stddev = Math.sqrt(variance);

    // Upsert baseline
    const { data: existing, error: lookupError } = await db
      .from('temporal_baselines')
      .select('id')
      .eq('entity_id', entityId)
      .eq('baseline_window_days', days)
      .eq('source', 'rss')
      .maybeSingle();

    if (lookupError) throw lookupError;

    if (existing) {
      const { error: writeError } = await db.from('temporal_baselines').update({
        avg_sentiment: result.weighted_score,
        std_sentiment: stddev,
        avg_volume: result.sample_count / days,
        std_volume: 0,
        stddev_score: stddev,
        computed_at: new Date().toISOString(),
      }).eq('id', existing.id);
      if (writeError) throw writeError;
    } else {
      const { error: writeError } = await db.from('temporal_baselines').insert({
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
      if (writeError) throw writeError;
    }
  }
}

// ============================================================
// Function 2: detectShifts
// ============================================================

export async function loadNarrativeArticles(db: SupabaseClient, now = Date.now()): Promise<NarrativeArticleRow[]> {
  const previousStart = new Date(now - WINDOW_DAYS * 2 * 86400_000).toISOString();
  const { data: articleRows, error } = await db
    .from('articles')
    .select('id, title, source_name, published_at, created_at, entity_mentions, platform')
    .gte('created_at', previousStart)
    .neq('platform', 'bluesky')
    .order('created_at', { ascending: false })
    .limit(500);

  if (error) throw error;

  return (articleRows ?? []) as NarrativeArticleRow[];
}

export async function detectShifts(
  entityId: string,
  supabase?: SupabaseClient,
  snapshot?: { rows: NarrativeArticleRow[]; now: number }
): Promise<NarrativeShift[]> {
  const db = supabase ?? createServiceClient();
  const detectedShifts: NarrativeShift[] = [];

  const now = snapshot?.now ?? Date.now();
  const currentStart = new Date(now - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const previousStart = new Date(now - WINDOW_DAYS * 2 * 24 * 60 * 60 * 1000).toISOString();
  const currentStartMs = Date.parse(currentStart);
  const previousStartMs = Date.parse(previousStart);

  const articleRows = snapshot?.rows ?? await loadNarrativeArticles(db, now);

  const entityArticles = ((articleRows ?? []) as NarrativeArticleRow[])
    .filter((article) => articleMentionsEntity(article, entityId))
    .filter((article) => effectiveArticleTimeMs(article) >= previousStartMs)
    .sort((a, b) => effectiveArticleTimeMs(b) - effectiveArticleTimeMs(a));

  const currentArticles = entityArticles.filter((article) => effectiveArticleTimeMs(article) >= currentStartMs);
  const previousArticles = entityArticles.filter((article) => {
    const time = effectiveArticleTimeMs(article);
    return time >= previousStartMs && time < currentStartMs;
  });

  const currentVolume = currentArticles.length;
  const previousVolume = previousArticles.length;
  const currentSourceCount = countSources(currentArticles);
  const previousSourceCount = countSources(previousArticles);

  if (currentVolume < MIN_ARTICLES_FOR_SHIFT || currentSourceCount < MIN_DISTINCT_SOURCES) {
    await resolveActiveShifts(entityId, db);
    return [];
  }

  const currentScore = average(sentimentScoresForEntity(currentArticles, entityId));
  const previousScore = average(sentimentScoresForEntity(previousArticles, entityId));
  const sentimentDelta = currentScore - previousScore;
  const volumeRatio = previousVolume > 0 ? currentVolume / previousVolume : currentVolume;
  const sourceRatio = previousSourceCount > 0 ? currentSourceCount / previousSourceCount : currentSourceCount;

  const sentimentShift = Math.abs(sentimentDelta) >= SENTIMENT_DELTA_THRESHOLD;
  const volumeSpike = previousVolume > 0
    ? volumeRatio >= VOLUME_SPIKE_MULTIPLIER
    : currentVolume >= MIN_ARTICLES_FOR_SHIFT;
  const sourceIncrease = previousSourceCount > 0
    ? sourceRatio >= VOLUME_SPIKE_MULTIPLIER
    : currentSourceCount >= MIN_DISTINCT_SOURCES;
  const sustainedHighAttention = currentVolume >= SUSTAINED_ATTENTION_FLOOR && currentSourceCount >= MIN_DISTINCT_SOURCES;

  if (!sentimentShift && !volumeSpike && !sourceIncrease && !sustainedHighAttention) {
    await resolveActiveShifts(entityId, db);
    return [];
  }

  const shift = buildShiftSignal({
    sentimentShift,
    volumeSpike,
    sourceIncrease,
    sustainedHighAttention,
    sentimentDelta,
    currentScore,
    previousScore,
    currentVolume,
    previousVolume,
    currentSourceCount,
    previousSourceCount,
    volumeRatio,
    sourceRatio,
  });

  // limit(1), not maybeSingle(): two active rows must mean "already active", never a failure.
  // From 3 November 2026 four entities with two active shifts failed every run this way.
  const { data: activeShifts, error: activeError } = await db
    .from('narrative_shifts')
    .select('id')
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .limit(1);

  if (activeError) throw activeError;
  if ((activeShifts ?? []).length > 0) return [];

  const { data: inserted, error: insertError } = await db
    .from('narrative_shifts')
    .insert({
      entity_id: entityId,
      shift_type: shift.shiftType,
      magnitude: shift.magnitude,
      baseline_score: rounded(previousScore),
      current_score: rounded(currentScore),
      narrative_tag: shift.narrativeTag,
      source_count: currentSourceCount,
      sample_article_ids: pickSampleArticleIds(currentArticles),
    })
    .select()
    .single();

  // A concurrent run inserted first; the one-active-shift index refused this copy.
  if (insertError?.code === '23505' && insertError.message.includes('narrative_shifts_one_active_per_entity')) return [];
  if (insertError) throw insertError;
  if (inserted) {
    detectedShifts.push(inserted as NarrativeShift);
  }

  return detectedShifts;
}

function buildShiftSignal(input: {
  sentimentShift: boolean;
  volumeSpike: boolean;
  sourceIncrease: boolean;
  sustainedHighAttention: boolean;
  sentimentDelta: number;
  currentScore: number;
  previousScore: number;
  currentVolume: number;
  previousVolume: number;
  currentSourceCount: number;
  previousSourceCount: number;
  volumeRatio: number;
  sourceRatio: number;
}): ShiftSignal {
  const negative = input.sentimentDelta < -0.05 || input.currentScore < -0.15;
  const shiftType: ShiftType = negative ? 'spike_negative' : 'spike_positive';

  if (input.sentimentShift) {
    return {
      shiftType,
      magnitude: rounded(Math.abs(input.sentimentDelta)),
      narrativeTag: classifyNarrativeLabel(
        negative ? 'negative sentiment shift' : 'positive sentiment shift',
        input.currentVolume,
        input.previousVolume
      ),
    };
  }

  if (input.volumeSpike) {
    return {
      shiftType,
      magnitude: rounded(input.volumeRatio),
      narrativeTag: classifyNarrativeLabel(
        negative ? 'negative volume spike' : 'volume spike',
        input.currentVolume,
        input.previousVolume
      ),
    };
  }

  if (input.sourceIncrease) {
    return {
      shiftType,
      magnitude: rounded(input.sourceRatio),
      narrativeTag: classifyNarrativeLabel(
        `source count increase ${input.previousSourceCount}->${input.currentSourceCount}`,
        input.currentVolume,
        input.previousVolume
      ),
    };
  }

  return {
    shiftType,
    magnitude: rounded(input.currentVolume / Math.max(MIN_ARTICLES_FOR_SHIFT, 1)),
    narrativeTag: classifyNarrativeLabel(
      input.sustainedHighAttention ? 'sustained high attention' : 'attention shift',
      input.currentVolume,
      input.previousVolume
    ),
  };
}

function classifyNarrativeLabel(signal: string, currentVolume: number, previousVolume: number): string {
  return `${signal} (${currentVolume} vs ${previousVolume} articles)`.slice(0, 50);
}

async function resolveActiveShifts(
  entityId: string,
  db: SupabaseClient
): Promise<number> {
  const { data, error } = await db
    .from('narrative_shifts')
    .update({
      is_active: false,
      resolved_at: new Date().toISOString(),
    })
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .select('id');

  if (error) throw error;
  return data?.length ?? 0;
}

// ============================================================
// Function 3: classifyNarrative
// ============================================================

export async function classifyNarrative(
  _entityName: string,
  _recentArticleTitles: string[],
  shiftType: string,
  sentimentDelta: number
): Promise<string> {
  const direction = sentimentDelta > 0.3
    ? 'positive'
    : sentimentDelta < -0.3
      ? 'negative'
      : 'stable';
  const tag = `${shiftType.replace(/_/g, ' ')} ${direction}`;
  return tag.slice(0, 50);
}
