import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

type SignalType = 'alert' | 'narrative' | 'emerging' | 'evidence' | 'youtube' | 'watchlist';
type Severity = 'low' | 'medium' | 'high' | 'critical';

type SignalItem = {
  id: string;
  type: SignalType;
  title: string;
  summary: string;
  entity_name?: string;
  topic?: string;
  source_name?: string;
  created_at?: string | null;
  detected_at?: string | null;
  severity: Severity;
  status?: 'open';
  evidence_url?: string | null;
  articleId?: string;
  prompt: string;
};

type EntityRow = {
  id: string;
  name: string | null;
  type?: string | null;
};

type AlertRuleRow = {
  id: string;
  alert_name: string | null;
  entity_id: string | null;
  condition_type: string | null;
  threshold_value: number | string | null;
  severity: string | null;
};

type AlertEventRow = {
  id: string;
  alert_id: string | null;
  entity_id: string | null;
  condition_type: string | null;
  threshold_value: number | string | null;
  actual_value: number | string | null;
  triggered_at: string | null;
};

type NarrativeRow = {
  id: string;
  entity_id: string | null;
  detected_at: string | null;
  shift_type: string | null;
  magnitude: number | string | null;
  narrative_tag: string | null;
  source_count: number | null;
};

type ArticleRow = {
  id: string;
  title: string | null;
  url: string | null;
  source_name: string | null;
  published_at: string | null;
  created_at: string | null;
  platform: string | null;
  entity_mentions?: unknown;
};

type SentimentRow = {
  entity_id: string | null;
  avg_sentiment: number | string | null;
  sample_count: number | string | null;
  period_end: string | null;
};

function asMentionArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object');
}

function mentionEntityId(mention: Record<string, unknown>): string | null {
  return typeof mention.entity_id === 'string' ? mention.entity_id : null;
}

function mentionEntityName(mention: Record<string, unknown>): string | null {
  if (typeof mention.entity_name === 'string') return mention.entity_name;
  if (typeof mention.name === 'string') return mention.name;
  return null;
}

function mentionSentiment(mention: Record<string, unknown>): number | null {
  const value = mention.sentiment_score;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function articleTimestamp(article: ArticleRow): string | null {
  return article.published_at ?? article.created_at ?? null;
}

function conditionLabel(value: string | null | undefined): string {
  return (value ?? 'signal').replace(/_/g, ' ');
}

function severityFromValue(value: string | null | undefined): Severity {
  if (value === 'critical' || value === 'high' || value === 'medium' || value === 'low') return value;
  return 'medium';
}

function narrativeSeverity(row: NarrativeRow): Severity {
  const magnitude = Math.abs(Number(row.magnitude ?? 0));
  if (magnitude >= 2.5) return 'high';
  if (magnitude >= 1.5) return 'medium';
  return 'low';
}

function evidenceSeverity(score: number): Severity {
  const absolute = Math.abs(score);
  if (absolute >= 0.7) return 'high';
  if (absolute >= 0.35) return 'medium';
  return 'low';
}

function signalTime(item: SignalItem): number {
  return new Date(item.created_at ?? item.detected_at ?? 0).getTime();
}

function severityRank(severity: Severity): number {
  if (severity === 'critical') return 4;
  if (severity === 'high') return 3;
  if (severity === 'medium') return 2;
  return 1;
}

function averageMentionSentiment(article: ArticleRow): number {
  const scores = asMentionArray(article.entity_mentions)
    .map(mentionSentiment)
    .filter((score): score is number => typeof score === 'number');

  if (scores.length === 0) return 0;
  return scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

function mentionsWatchlist(article: ArticleRow, watchlistIds: Set<string>): boolean {
  return asMentionArray(article.entity_mentions).some((mention) => {
    const entityId = mentionEntityId(mention);
    return entityId ? watchlistIds.has(entityId) : false;
  });
}

function firstWatchlistMention(article: ArticleRow, watchlistIds: Set<string>, entityNames: Map<string, string>): string | null {
  for (const mention of asMentionArray(article.entity_mentions)) {
    const entityId = mentionEntityId(mention);
    if (entityId && watchlistIds.has(entityId)) {
      return mentionEntityName(mention) ?? entityNames.get(entityId) ?? null;
    }
  }
  return null;
}

export async function GET() {
  try {
    const client = await getCurrentClientOrThrow();
    const db = createServiceClient();
    const signals: SignalItem[] = [];
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const { data: watchlistRows, error: watchlistError } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', client.id);

    if (watchlistError) {
      console.error('[signals] watchlist failed:', watchlistError.message);
      return NextResponse.json({ error: 'SIGNALS_LOAD_FAILED' }, { status: 500 });
    }

    const watchlistIds = new Set(
      (watchlistRows ?? [])
        .map((row) => row.entity_id)
        .filter((entityId): entityId is string => typeof entityId === 'string')
    );

    const allEntityIds = new Set<string>(watchlistIds);
    const entityNames = new Map<string, string>();

    if (watchlistIds.size > 0) {
      const { data: entities } = await db
        .from('entities')
        .select('id, name, type')
        .in('id', Array.from(watchlistIds));

      for (const entity of (entities ?? []) as EntityRow[]) {
        if (entity.id) entityNames.set(entity.id, entity.name ?? 'Unknown entity');
      }
    }

    const { data: alertRules, error: alertRulesError } = await db
      .from('alerts')
      .select('id, alert_name, entity_id, condition_type, threshold_value, severity')
      .eq('client_id', client.id)
      .order('created_at', { ascending: false });

    if (alertRulesError) {
      console.error('[signals] alert rules failed:', alertRulesError.message);
    }

    const rules = (alertRules ?? []) as AlertRuleRow[];
    const alertRuleIds = rules.map((rule) => rule.id).filter(Boolean);
    const alertRuleMap = new Map(rules.map((rule) => [rule.id, rule]));

    for (const rule of rules) {
      if (rule.entity_id) allEntityIds.add(rule.entity_id);
    }

    if (alertRuleIds.length > 0) {
      const { data: events, error: eventsError } = await db
        .from('alert_events')
        .select('id, alert_id, entity_id, condition_type, threshold_value, actual_value, triggered_at')
        .in('alert_id', alertRuleIds)
        .gte('triggered_at', sevenDaysAgo)
        .order('triggered_at', { ascending: false })
        .limit(12);

      if (eventsError) {
        console.error('[signals] alert events failed:', eventsError.message);
      }

      for (const event of (events ?? []) as AlertEventRow[]) {
        const rule = event.alert_id ? alertRuleMap.get(event.alert_id) : null;
        const entityId = event.entity_id ?? rule?.entity_id ?? null;
        const entityName = entityId ? entityNames.get(entityId) ?? 'Tracked entity' : 'Tracked entity';
        const actualValue = event.actual_value !== null && event.actual_value !== undefined ? ` actual ${event.actual_value}` : '';
        const threshold = event.threshold_value !== null && event.threshold_value !== undefined ? ` threshold ${event.threshold_value}` : '';

        signals.push({
          id: `alert-${event.id}`,
          type: 'alert',
          title: rule?.alert_name ?? `${entityName} alert triggered`,
          summary: `${conditionLabel(event.condition_type ?? rule?.condition_type)} triggered.${actualValue}${threshold}`,
          entity_name: entityName,
          created_at: event.triggered_at,
          severity: severityFromValue(rule?.severity),
          status: 'open',
          prompt: `Why does this alert matter for my watchlist? Explain the ${conditionLabel(event.condition_type ?? rule?.condition_type)} signal around ${entityName} using OpenPulse evidence.`,
        });
      }
    }

    if (allEntityIds.size > entityNames.size) {
      const missingIds = Array.from(allEntityIds).filter((entityId) => !entityNames.has(entityId));
      if (missingIds.length > 0) {
        const { data: entities } = await db
          .from('entities')
          .select('id, name, type')
          .in('id', missingIds);

        for (const entity of (entities ?? []) as EntityRow[]) {
          if (entity.id) entityNames.set(entity.id, entity.name ?? 'Unknown entity');
        }
      }
    }

    if (watchlistIds.size > 0) {
      const watchlistIdList = Array.from(watchlistIds);
      const { data: narrativeRows, error: narrativeError } = await db
        .from('narrative_shifts')
        .select('id, entity_id, detected_at, shift_type, magnitude, narrative_tag, source_count')
        .eq('is_active', true)
        .in('entity_id', watchlistIdList)
        .order('detected_at', { ascending: false })
        .limit(10);

      if (narrativeError) {
        console.error('[signals] narratives failed:', narrativeError.message);
      }

      for (const narrative of (narrativeRows ?? []) as NarrativeRow[]) {
        const entityName = narrative.entity_id ? entityNames.get(narrative.entity_id) ?? 'Tracked entity' : 'Tracked entity';
        const label = narrative.narrative_tag ?? conditionLabel(narrative.shift_type);
        signals.push({
          id: `narrative-${narrative.id}`,
          type: 'narrative',
          title: `${entityName}: ${label}`,
          summary: `Narrative shift detected with magnitude ${Number(narrative.magnitude ?? 0).toFixed(2)} across ${narrative.source_count ?? 0} sources.`,
          entity_name: entityName,
          detected_at: narrative.detected_at,
          severity: narrativeSeverity(narrative),
          status: 'open',
          prompt: `Summarise this narrative shift around ${entityName} and its risk using OpenPulse evidence.`,
        });
      }

      const { data: sentimentRows, error: sentimentError } = await db
        .from('sentiment_scores')
        .select('entity_id, avg_sentiment, sample_count, period_end')
        .in('entity_id', watchlistIdList)
        .gte('period_end', sevenDaysAgo)
        .order('period_end', { ascending: false })
        .limit(80);

      if (sentimentError) {
        console.error('[signals] sentiment failed:', sentimentError.message);
      }

      const latestSentiment = new Map<string, SentimentRow>();
      for (const row of (sentimentRows ?? []) as SentimentRow[]) {
        if (row.entity_id && !latestSentiment.has(row.entity_id)) latestSentiment.set(row.entity_id, row);
      }

      for (const [entityId, row] of latestSentiment.entries()) {
        const avgSentiment = Number(row.avg_sentiment ?? 0);
        const sampleCount = Number(row.sample_count ?? 0);
        if (avgSentiment > -0.25 && sampleCount < 10) continue;

        const entityName = entityNames.get(entityId) ?? 'Tracked entity';
        signals.push({
          id: `watchlist-${entityId}`,
          type: 'watchlist',
          title: `${entityName} watchlist movement`,
          summary: `Latest sentiment ${avgSentiment.toFixed(2)} from ${sampleCount} recent samples.`,
          entity_name: entityName,
          created_at: row.period_end,
          severity: avgSentiment <= -0.5 ? 'high' : 'medium',
          status: 'open',
          prompt: `Explain what changed around ${entityName} using OpenPulse evidence.`,
        });
      }
    }

    const { data: recentArticles, error: articleError } = await db
      .from('articles')
      .select('id, title, url, source_name, published_at, created_at, platform, entity_mentions')
      .gte('created_at', sevenDaysAgo)
      .neq('platform', 'bluesky')
      .order('published_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(160);

    if (articleError) {
      console.error('[signals] articles failed:', articleError.message);
    }

    const articles = (recentArticles ?? []) as ArticleRow[];
    const emerging = new Map<string, {
      entityName: string;
      mentionCount: number;
      sources: Set<string>;
      latest: string | null;
      sentimentScores: number[];
    }>();

    for (const article of articles) {
      for (const mention of asMentionArray(article.entity_mentions)) {
        const entityId = mentionEntityId(mention);
        if (!entityId || watchlistIds.has(entityId)) continue;

        const current = emerging.get(entityId) ?? {
          entityName: mentionEntityName(mention) ?? entityNames.get(entityId) ?? 'Untracked entity',
          mentionCount: 0,
          sources: new Set<string>(),
          latest: null,
          sentimentScores: [],
        };
        current.mentionCount += 1;
        if (article.source_name) current.sources.add(article.source_name);
        const timestamp = articleTimestamp(article);
        if (timestamp && (!current.latest || new Date(timestamp).getTime() > new Date(current.latest).getTime())) {
          current.latest = timestamp;
        }
        const sentiment = mentionSentiment(mention);
        if (sentiment !== null) current.sentimentScores.push(sentiment);
        emerging.set(entityId, current);
      }
    }

    Array.from(emerging.entries())
      .map(([entityId, signal]) => {
        const averageSentiment = signal.sentimentScores.length > 0
          ? signal.sentimentScores.reduce((sum, score) => sum + score, 0) / signal.sentimentScores.length
          : 0;
        const rank = signal.mentionCount + signal.sources.size * 2 + Math.abs(averageSentiment) * 4;
        return { entityId, signal, averageSentiment, rank };
      })
      .filter(({ signal }) => signal.mentionCount >= 2 || signal.sources.size >= 2)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, 5)
      .forEach(({ entityId, signal, averageSentiment }) => {
        signals.push({
          id: `emerging-${entityId}`,
          type: 'emerging',
          title: `${signal.entityName} is emerging outside the watchlist`,
          summary: `Appearing in ${signal.mentionCount} recent mentions across ${signal.sources.size} sources.`,
          entity_name: signal.entityName,
          created_at: signal.latest,
          severity: averageSentiment <= -0.35 || signal.sources.size >= 4 ? 'medium' : 'low',
          status: 'open',
          prompt: `Why is ${signal.entityName} emerging in recent OpenPulse coverage?`,
        });
      });

    articles
      .filter((article) => article.platform !== 'youtube' && mentionsWatchlist(article, watchlistIds))
      .map((article) => ({ article, score: averageMentionSentiment(article) }))
      .filter(({ score }) => Math.abs(score) >= 0.35)
      .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
      .slice(0, 5)
      .forEach(({ article, score }) => {
        const entityName = firstWatchlistMention(article, watchlistIds, entityNames);
        signals.push({
          id: `evidence-${article.id}`,
          type: 'evidence',
          title: article.title ?? 'High-signal evidence',
          summary: `High-signal evidence from ${article.source_name ?? 'OpenPulse'} with sentiment ${score.toFixed(2)}.`,
          entity_name: entityName ?? undefined,
          source_name: article.source_name ?? undefined,
          created_at: articleTimestamp(article),
          severity: evidenceSeverity(score),
          status: 'open',
          evidence_url: article.url,
          articleId: article.id,
          prompt: `Explain this signal using OpenPulse evidence.`,
        });
      });

    articles
      .filter((article) => article.platform === 'youtube')
      .slice(0, 6)
      .forEach((article) => {
        const entityName = firstWatchlistMention(article, watchlistIds, entityNames);
        signals.push({
          id: `youtube-${article.id}`,
          type: 'youtube',
          title: article.title ?? 'YouTube signal',
          summary: `YouTube signal from ${article.source_name ?? 'OpenPulse video source'}.`,
          entity_name: entityName ?? undefined,
          source_name: article.source_name ?? undefined,
          created_at: articleTimestamp(article),
          severity: entityName ? 'medium' : 'low',
          status: 'open',
          evidence_url: article.url,
          articleId: article.id,
          prompt: `Explain this YouTube signal using OpenPulse evidence.`,
        });
      });

    const ordered = signals
      .sort((a, b) => {
        const severityDelta = severityRank(b.severity) - severityRank(a.severity);
        if (severityDelta !== 0) return severityDelta;
        return signalTime(b) - signalTime(a);
      })
      .slice(0, 40);

    const counts = ordered.reduce<Record<string, number>>((acc, item) => {
      acc[item.type] = (acc[item.type] ?? 0) + 1;
      return acc;
    }, {});

    return NextResponse.json({
      signals: ordered,
      total: ordered.length,
      counts,
    });
  } catch (err) {
    return handleAuthError(err);
  }
}
