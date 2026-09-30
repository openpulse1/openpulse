import Sentiment from 'sentiment';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import type { EntityContext, SentimentResult, NarrativeShift } from '@/types';

const analyzer = new Sentiment();

// SA political vocabulary extras layered on top of AFINN-165
const SA_EXTRAS: Record<string, number> = {
  corrupt: -4,
  corruption: -5,
  corrupted: -4,
  looting: -4,
  looted: -4,
  'state capture': -5,
  loadshedding: -3,
  'load-shedding': -3,
  'load shedding': -3,
  blackout: -3,
  blackouts: -3,
  grift: -3,
  gangsterism: -4,
  cadre: -2,
  cadres: -2,
  tenderpreneur: -4,
  kleptocracy: -5,
  unaccountable: -3,
  xenophobia: -4,
  xenophobic: -4,
  mismanagement: -3,
  sabotage: -4,
  collapse: -3,
  crisis: -3,
  scandal: -4,
  allegation: -2,
  allegations: -2,
  implicated: -3,
  arrested: -2,
  convicted: -3,
  fraud: -4,
  bribery: -4,
  embezzlement: -4,
  assassination: -5,
  killed: -3,
  murdered: -4,
  protest: -1,
  protests: -1,
  riot: -3,
  riots: -3,
  unrest: -3,
  reformed: 2,
  reform: 2,
  reforms: 2,
  transparent: 3,
  transparency: 3,
  accountable: 3,
  accountability: 3,
  growth: 2,
  stability: 3,
  stable: 2,
  delivered: 2,
  delivery: 2,
  investment: 2,
  investing: 1,
  breakthrough: 3,
  cooperation: 2,
  unity: 2,
  progress: 2,
};

const CONFIDENCE_CAPS: Record<string, number> = {
  article: 0.95,
  social_post: 0.80,
  youtube_transcript: 0.40,
};

function scoreText(text: string): number {
  const result = analyzer.analyze(text, { extras: SA_EXTRAS });
  // Clamp comparative score to [-1, 1]; boost by 5 so typical political text spans a realistic range
  const boosted = result.comparative * 5;
  return Math.max(-1, Math.min(1, boosted));
}

function labelFor(score: number): 'positive' | 'negative' | 'neutral' {
  if (score > 0.1) return 'positive';
  if (score < -0.1) return 'negative';
  return 'neutral';
}

function confidenceFor(score: number, cap: number): number {
  return Math.min(cap, 0.5 + Math.abs(score) * 0.5);
}

export interface AfinnResult {
  score: number;
  label: 'positive' | 'negative' | 'neutral';
  confidence: number;
}

export function analyzeSentiment(headline: string, content?: string): AfinnResult {
  const text = [headline, content].filter(Boolean).join(' ').trim();
  const score = text ? scoreText(text) : 0;
  return {
    score,
    label: labelFor(score),
    confidence: confidenceFor(score, 0.95),
  };
}

export async function scoreSentiment(headline: string, content?: string): Promise<AfinnResult> {
  return analyzeSentiment(headline, content);
}

export async function scoreSentimentBatch(
  items: Array<{ headline: string; content?: string }>
): Promise<AfinnResult[]> {
  return items.map((i) => analyzeSentiment(i.headline, i.content));
}

// Backward-compat wrapper — preserves llm-processor.ts contract.
// Applies AFINN score uniformly to every entity already matched by the keyword stage.
export async function analyseSentiment(
  content: string,
  contentType: 'article' | 'social_post' | 'youtube_transcript',
  entityContext: EntityContext[],
  _urlHash?: string
): Promise<SentimentResult | null> {
  const cap = CONFIDENCE_CAPS[contentType] ?? 0.95;
  const score = content ? scoreText(content) : 0;
  const confidence = confidenceFor(score, cap);

  const entity_mentions = entityContext.map((e) => ({
    entity_id: e.entity_id,
    sentiment_score: score,
    confidence,
  }));

  return {
    entity_mentions,
    dominant_themes: [],
    issue_categories: [],
    classifier_confidence: confidence,
    model_used: 'afinn',
    cached: false,
  };
}

export interface WeightedSentimentResult {
  weighted_score: number;
  raw_score: number;
  sample_count: number;
  top_sources: string[];
}

export async function getWeightedSentiment(
  entityId: string,
  days: number,
  client?: SupabaseClient
): Promise<WeightedSentimentResult> {
  const supabase = client ?? createServiceClient();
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
  days: number,
  client?: SupabaseClient
): Promise<SentimentTrajectory> {
  const supabase = client ?? createServiceClient();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const { data: scores, error: scoresError } = await supabase
    .from('sentiment_scores')
    .select('period_start, avg_sentiment, weight')
    .eq('entity_id', entityId)
    .gte('period_start', since)
    .order('period_start', { ascending: true });
  if (scoresError) throw scoresError;

  const dates: string[] = [];
  const weightedScores: number[] = [];
  const rawScores: number[] = [];

  for (const row of scores ?? []) {
    dates.push(row.period_start.split('T')[0]);
    rawScores.push(Number(row.avg_sentiment));
    const w = Number(row.weight) || 1.0;
    weightedScores.push(Number(row.avg_sentiment) * w);
  }

  const { data: baseline, error: baselineError } = await supabase
    .from('temporal_baselines')
    .select('avg_sentiment, stddev_score, std_sentiment')
    .eq('entity_id', entityId)
    .eq('baseline_window_days', 7)
    .eq('source', 'rss')
    .maybeSingle();
  if (baselineError) throw baselineError;

  const { data: shifts, error: shiftsError } = await supabase
    .from('narrative_shifts')
    .select('*')
    .eq('entity_id', entityId)
    .eq('is_active', true)
    .order('detected_at', { ascending: false });
  if (shiftsError) throw shiftsError;

  return {
    dates,
    weighted_scores: weightedScores,
    raw_scores: rawScores,
    baseline: Number(baseline?.avg_sentiment ?? 0),
    stddev: Number(baseline?.stddev_score ?? baseline?.std_sentiment ?? 0),
    active_shifts: (shifts ?? []) as NarrativeShift[],
  };
}
