import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

type ArticleRow = {
  id: string;
  title: string | null;
  url: string | null;
  source_name: string | null;
  published_at: string | null;
  created_at: string | null;
  platform: string | null;
  entity_mentions?: unknown;
  issue_categories?: unknown;
  dominant_themes?: unknown;
  content?: string | null;
  summary?: string | null;
};

type EntityRow = {
  id: string;
  name: string;
  type: string;
  slug: string | null;
  keywords?: string[] | null;
  metadata?: unknown;
};

type EntitySignal = {
  entity_id: string;
  mention_count: number;
  sources: Set<string>;
  platforms: Set<string>;
  latest_seen_at: string | null;
  sentiment_scores: number[];
  related_topics: Map<string, number>;
  evidence: ArticleRow[];
};

type TopicSignal = {
  topic: string;
  label: string;
  article_count: number;
  articles: ArticleRow[];
  sources: Set<string>;
  latest_seen_at: string | null;
  related_entity_ids: Set<string>;
};

const TOPIC_BUCKETS = [
  {
    topic: 'illegal_immigration',
    label: 'Illegal immigration',
    terms: ['illegal immigration', 'immigration', 'foreign nationals', 'border', 'migrant', 'undocumented'],
  },
  {
    topic: 'coalition_politics',
    label: 'Coalition politics',
    terms: ['coalition', 'coalitions', 'power sharing', 'hung council', 'minority government'],
  },
  {
    topic: 'service_delivery',
    label: 'Service delivery',
    terms: ['service delivery', 'basic services', 'municipal services', 'electricity outage', 'water outage'],
  },
  {
    topic: 'crime_and_policing',
    label: 'Crime and policing',
    terms: ['crime', 'policing', 'police', 'shooting', 'murder', 'hijacking', 'law enforcement'],
  },
  {
    topic: 'corruption',
    label: 'Corruption',
    terms: ['corruption', 'fraud', 'bribery', 'graft', 'misappropriation'],
  },
  {
    topic: 'elections_lge_2026',
    label: 'Elections / LGE 2026',
    terms: ['election', 'elections', 'local government election', 'lge 2026', 'voter', 'iec'],
  },
  {
    topic: 'water_crisis',
    label: 'Water crisis',
    terms: ['water crisis', 'water shortage', 'water outage', 'water supply', 'rand water'],
  },
  {
    topic: 'energy_eskom',
    label: 'Energy / Eskom',
    terms: ['eskom', 'energy', 'electricity', 'load shedding', 'loadshed', 'power utility'],
  },
  {
    topic: 'municipal_governance',
    label: 'Municipal governance',
    terms: ['municipal governance', 'municipality', 'mayor', 'council', 'metro', 'speaker'],
  },
  {
    topic: 'public_procurement',
    label: 'Public procurement',
    terms: ['public procurement', 'tender', 'tenders', 'contract', 'contracts', 'supply chain'],
  },
  {
    topic: 'protests',
    label: 'Protests',
    terms: ['protest', 'protests', 'shutdown', 'march', 'demonstration', 'unrest'],
  },
  {
    topic: 'land_reform',
    label: 'Land reform',
    terms: ['land reform', 'land expropriation', 'expropriation', 'land claim', 'land redistribution'],
  },
];

function normalize(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0 ? [value] : [];
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function mentionRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object');
}

function mentionEntityId(mention: Record<string, unknown>): string | null {
  return typeof mention.entity_id === 'string' ? mention.entity_id : null;
}

function mentionSentiment(mention: Record<string, unknown>): number | null {
  const value = mention.sentiment_score;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function articleTimestamp(article: ArticleRow): string | null {
  return article.published_at ?? article.created_at ?? null;
}

function articleTime(article: ArticleRow): number {
  return new Date(articleTimestamp(article) ?? 0).getTime();
}

function evidenceArticle(article: ArticleRow) {
  return {
    id: article.id,
    title: article.title ?? 'Untitled article',
    source_name: article.source_name ?? 'Unknown source',
    platform: article.platform,
    published_at: article.published_at,
    created_at: article.created_at,
    url: article.url,
  };
}

function entityAliases(entity: EntityRow): string[] {
  const metadata = metadataRecord(entity.metadata);
  return [...new Set([
    ...stringArray(entity.keywords),
    ...stringArray(metadata.aliases),
    ...stringArray(metadata.alias),
  ].map((item) => item.trim()).filter(Boolean))].slice(0, 5);
}

function entityDescription(entity: EntityRow): string | null {
  const metadata = metadataRecord(entity.metadata);
  const description = metadata.description ?? metadata.summary ?? metadata.bio;
  return typeof description === 'string' && description.trim().length > 0
    ? description.trim().slice(0, 180)
    : null;
}

function pushEvidence(evidence: ArticleRow[], article: ArticleRow) {
  if (evidence.some((item) => item.id === article.id)) return;
  evidence.push(article);
  evidence.sort((a, b) => articleTime(b) - articleTime(a));
  if (evidence.length > 3) evidence.length = 3;
}

function setLatest(current: string | null, next: string | null): string | null {
  if (!next) return current;
  if (!current) return next;
  return new Date(next).getTime() > new Date(current).getTime() ? next : current;
}

function avg(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function topicText(article: ArticleRow): string {
  return normalize([
    article.title,
    article.summary,
    article.content,
    ...stringArray(article.issue_categories),
    ...stringArray(article.dominant_themes),
  ].filter(Boolean).join(' '));
}

function formatTopic(topic: string): string {
  return topic.replace(/_/g, ' ');
}

export async function GET() {
  try {
    const client = await getCurrentClientOrThrow();
    const db = createServiceClient();

    const now = Date.now();
    const currentStart = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
    const previousStart = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();

    const { data: watchlistRows, error: watchlistError } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', client.id);

    if (watchlistError) {
      console.error('[emerging-signals] watchlist lookup failed:', watchlistError);
      return NextResponse.json({ error: 'EMERGING_SIGNALS_FAILED' }, { status: 500 });
    }

    const watchlistEntityIds = new Set(
      (watchlistRows ?? [])
        .map((row) => row.entity_id)
        .filter((entityId): entityId is string => typeof entityId === 'string')
    );

    const articleFields =
      'id, title, url, source_name, published_at, created_at, platform, entity_mentions, issue_categories, dominant_themes, content, summary';

    const { data: candidateArticleRows, error: candidateArticlesError } = await db
      .from('articles')
      .select(articleFields)
      .gte('created_at', previousStart)
      .neq('platform', 'bluesky')
      .order('created_at', { ascending: false })
      .limit(600);

    if (candidateArticlesError) {
      console.error('[emerging-signals] article lookup failed:', candidateArticlesError);
      return NextResponse.json({ error: 'EMERGING_SIGNALS_FAILED' }, { status: 500 });
    }

    const candidateArticles = (candidateArticleRows ?? []) as ArticleRow[];
    const currentStartMs = new Date(currentStart).getTime();
    const previousStartMs = new Date(previousStart).getTime();
    const currentArticles = candidateArticles.filter((article) => articleTime(article) >= currentStartMs);
    const previousArticles = candidateArticles.filter((article) => {
      const time = articleTime(article);
      return time >= previousStartMs && time < currentStartMs;
    });

    console.log('[emerging-signals] candidate article count', candidateArticles.length);
    console.log('[emerging-signals] current window article count', currentArticles.length);
    console.log('[emerging-signals] previous window article count', previousArticles.length);

    const entitySignals = new Map<string, EntitySignal>();
    const previousMentions = new Map<string, number>();
    const allMentionEntityIds = new Set<string>();

    for (const article of previousArticles) {
      const seenInArticle = new Set<string>();
      for (const mention of mentionRows(article.entity_mentions)) {
        const entityId = mentionEntityId(mention);
        if (!entityId || seenInArticle.has(entityId)) continue;
        seenInArticle.add(entityId);
        previousMentions.set(entityId, (previousMentions.get(entityId) ?? 0) + 1);
      }
    }

    for (const article of currentArticles) {
      const seenInArticle = new Set<string>();
      for (const mention of mentionRows(article.entity_mentions)) {
        const entityId = mentionEntityId(mention);
        if (!entityId || seenInArticle.has(entityId)) continue;
        seenInArticle.add(entityId);
        allMentionEntityIds.add(entityId);

        const signal = entitySignals.get(entityId) ?? {
          entity_id: entityId,
          mention_count: 0,
          sources: new Set<string>(),
          platforms: new Set<string>(),
          latest_seen_at: null,
          sentiment_scores: [],
          related_topics: new Map<string, number>(),
          evidence: [],
        };

        signal.mention_count += 1;
        signal.sources.add(article.source_name ?? 'Unknown source');
        if (article.platform) signal.platforms.add(article.platform);
        signal.latest_seen_at = setLatest(signal.latest_seen_at, articleTimestamp(article));
        const sentiment = mentionSentiment(mention);
        if (sentiment !== null) signal.sentiment_scores.push(sentiment);
        for (const topic of [...stringArray(article.issue_categories), ...stringArray(article.dominant_themes)]) {
          const label = formatTopic(topic);
          signal.related_topics.set(label, (signal.related_topics.get(label) ?? 0) + 1);
        }
        pushEvidence(signal.evidence, article);

        entitySignals.set(entityId, signal);
      }
    }

    const allEntityIds = Array.from(allMentionEntityIds);
    let entityMap = new Map<string, EntityRow>();
    if (allEntityIds.length > 0) {
      const { data: entities, error: entityError } = await db
        .from('entities')
        .select('id, name, type, slug, keywords, metadata')
        .eq('active', true)
        .in('id', allEntityIds);

      if (entityError) {
        console.error('[emerging-signals] entity lookup failed:', entityError);
        return NextResponse.json({ error: 'EMERGING_SIGNALS_FAILED' }, { status: 500 });
      }

      entityMap = new Map(((entities ?? []) as EntityRow[]).map((entity) => [entity.id, entity]));
    }

    const untrackedEntityIds = allEntityIds.filter((entityId) => !watchlistEntityIds.has(entityId) && entityMap.has(entityId));
    let narrativeEntityIds = new Set<string>();
    if (untrackedEntityIds.length > 0) {
      const { data: narratives } = await db
        .from('narrative_shifts')
        .select('entity_id')
        .eq('is_active', true)
        .gte('detected_at', currentStart)
        .in('entity_id', untrackedEntityIds);

      narrativeEntityIds = new Set(
        (narratives ?? [])
          .map((row) => row.entity_id)
          .filter((entityId): entityId is string => typeof entityId === 'string')
      );
    }

    const suggestedEntities = untrackedEntityIds
      .map((entityId) => {
        const signal = entitySignals.get(entityId);
        const entity = entityMap.get(entityId);
        if (!signal || !entity) return null;

        const averageSentiment = avg(signal.sentiment_scores);
        const previousCount = previousMentions.get(entityId) ?? 0;
        const growth = Math.max(0, signal.mention_count - previousCount);
        const latestMs = new Date(signal.latest_seen_at ?? 0).getTime();
        const ageDays = latestMs > 0 ? Math.max(0, (now - latestMs) / (24 * 60 * 60 * 1000)) : 7;
        const recencyScore = Math.max(0, 7 - ageDays);
        const narrativeBonus = narrativeEntityIds.has(entityId) ? 8 : 0;
        const sentimentBonus = averageSentiment === null ? 0 : Math.abs(averageSentiment) * 4 + (averageSentiment < -0.2 ? 4 : 0);
        const platformBonus = signal.platforms.size > 1 ? 2 : 0;
        const score = signal.mention_count * 4
          + signal.sources.size * 3
          + growth * 2
          + recencyScore
          + narrativeBonus
          + sentimentBonus
          + platformBonus;

        const relatedTopics = Array.from(signal.related_topics.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([topic]) => topic)
          .slice(0, 4);

        let reason = `Appearing repeatedly in recent political coverage across ${signal.sources.size} source${signal.sources.size === 1 ? '' : 's'}.`;
        if (averageSentiment !== null && averageSentiment < -0.2) {
          reason = 'Untracked entity linked to negative movement in recent coverage.';
        } else if (narrativeEntityIds.has(entityId)) {
          reason = 'Rising alongside a topic already present in recent narratives.';
        }

        return {
          entity_id: entityId,
          name: entity.name,
          type: entity.type,
          slug: entity.slug,
          description: entityDescription(entity),
          aliases: entityAliases(entity),
          mention_count: signal.mention_count,
          source_count: signal.sources.size,
          latest_seen_at: signal.latest_seen_at,
          sentiment_summary: averageSentiment === null
            ? null
            : `Average mention sentiment ${averageSentiment.toFixed(2)} across ${signal.sentiment_scores.length} mention${signal.sentiment_scores.length === 1 ? '' : 's'}.`,
          related_topics: relatedTopics,
          reason,
          evidence: signal.evidence.map(evidenceArticle),
          already_tracked: false,
          score,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ score: _score, ...item }) => item);

    const topicSignals = new Map<string, TopicSignal>();
    for (const article of currentArticles) {
      const searchableText = topicText(article);
      if (!searchableText) continue;

      for (const bucket of TOPIC_BUCKETS) {
        const matched = bucket.terms.some((term) => searchableText.includes(normalize(term)));
        if (!matched) continue;

        const signal = topicSignals.get(bucket.topic) ?? {
          topic: bucket.topic,
          label: bucket.label,
          article_count: 0,
          articles: [],
          sources: new Set<string>(),
          latest_seen_at: null,
          related_entity_ids: new Set<string>(),
        };

        signal.article_count += 1;
        pushEvidence(signal.articles, article);
        signal.sources.add(article.source_name ?? 'Unknown source');
        signal.latest_seen_at = setLatest(signal.latest_seen_at, articleTimestamp(article));
        for (const mention of mentionRows(article.entity_mentions)) {
          const entityId = mentionEntityId(mention);
          if (entityId) signal.related_entity_ids.add(entityId);
        }
        topicSignals.set(bucket.topic, signal);
      }
    }

    const suggestedTopics = Array.from(topicSignals.values())
      .map((signal) => {
        const latestMs = new Date(signal.latest_seen_at ?? 0).getTime();
        const ageDays = latestMs > 0 ? Math.max(0, (now - latestMs) / (24 * 60 * 60 * 1000)) : 7;
        const recencyScore = Math.max(0, 7 - ageDays);
        const score = signal.article_count * 4 + signal.sources.size * 3 + recencyScore;
        const relatedEntities = Array.from(signal.related_entity_ids)
          .map((entityId) => entityMap.get(entityId)?.name)
          .filter((name): name is string => Boolean(name))
          .slice(0, 5);

        return {
          topic: signal.topic,
          label: signal.label,
          article_count: signal.article_count,
          source_count: signal.sources.size,
          latest_seen_at: signal.latest_seen_at,
          related_entities: relatedEntities,
          reason: `Appearing across ${signal.sources.size} recent source${signal.sources.size === 1 ? '' : 's'} in ${signal.article_count} article${signal.article_count === 1 ? '' : 's'}.`,
          evidence: signal.articles.map(evidenceArticle),
          score,
        };
      })
      .filter((topic) => topic.article_count >= 2 || topic.source_count >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(({ score: _score, ...item }) => item);

    return NextResponse.json({
      entities: suggestedEntities,
      topics: suggestedTopics,
      generated_at: new Date().toISOString(),
      windows: {
        current_start: currentStart,
        previous_start: previousStart,
      },
    });
  } catch (error) {
    return handleAuthError(error);
  }
}
