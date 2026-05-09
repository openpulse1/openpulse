import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

type ServiceClient = ReturnType<typeof createServiceClient>;

type ArticleRow = {
  id: string;
  title: string | null;
  url: string | null;
  source_name: string | null;
  published_at: string | null;
  created_at: string | null;
  platform: string | null;
  entity_mentions?: unknown;
  content?: string | null;
};

type NarrativeRow = {
  id: string;
  entity_id: string;
  detected_at: string | null;
  shift_type: string | null;
  magnitude: number | string | null;
  baseline_score: number | string | null;
  current_score: number | string | null;
  narrative_tag: string | null;
  source_count: number | null;
  is_active: boolean | null;
  resolved_at?: string | null;
  sample_article_ids?: unknown;
};

function normalize(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function asMentionArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object');
}

function articleTime(article: ArticleRow): number {
  return new Date(article.published_at ?? article.created_at ?? 0).getTime();
}

function getMatchedEntity(article: ArticleRow, entityId: string, entityName: string): string | null {
  const normalizedEntityName = normalize(entityName);
  const mentions = asMentionArray(article.entity_mentions);

  for (const mention of mentions) {
    const mentionedId = typeof mention.entity_id === 'string' ? mention.entity_id : null;
    const mentionedName =
      typeof mention.entity_name === 'string'
        ? mention.entity_name
        : typeof mention.name === 'string'
          ? mention.name
          : null;

    if (mentionedId === entityId) return mentionedName ?? entityName;
    if (mentionedName && normalizedEntityName && normalize(mentionedName) === normalizedEntityName) {
      return mentionedName;
    }
  }

  return null;
}

function mapEvidenceArticle(article: ArticleRow, entityId: string, entityName: string, textMatched = false) {
  return {
    id: article.id,
    title: article.title ?? 'Untitled article',
    url: article.url,
    source_name: article.source_name ?? 'Unknown source',
    published_at: article.published_at,
    created_at: article.created_at,
    platform: article.platform,
    matched_entity: getMatchedEntity(article, entityId, entityName) ?? (textMatched ? entityName : null),
  };
}

function getLifecycle(detectedAt: string | null): 'New' | 'Active' | 'Historical' {
  if (!detectedAt) return 'Historical';

  const ageMs = Date.now() - new Date(detectedAt).getTime();
  if (ageMs <= 24 * 60 * 60 * 1000) return 'New';
  if (ageMs <= 7 * 24 * 60 * 60 * 1000) return 'Active';
  return 'Historical';
}

function isNegative(shiftType: string | null): boolean {
  const normalized = normalize(shiftType);
  return normalized.includes('negative') || normalized.includes('decline') || normalized.includes('risk');
}

function buildWhyThisMatters(narrative: NarrativeRow, entityName: string, isWatchlist: boolean): string {
  const magnitude = Math.abs(Number(narrative.magnitude ?? 0));
  const sourceCount = narrative.source_count ?? 0;

  if (isWatchlist && magnitude >= 1.5) {
    return `This entity is on your watchlist and has a high-magnitude narrative shift.`;
  }

  if (isWatchlist && isNegative(narrative.shift_type)) {
    return `Negative movement around ${entityName} may indicate reputational or political risk.`;
  }

  if (isWatchlist) {
    return `This shift involves a tracked entity and may affect sentiment, alerts, or briefings.`;
  }

  if (sourceCount >= 3) {
    return `This wider-environment shift is appearing across multiple sources.`;
  }

  return `This wider-environment shift may affect the operating context around tracked entities.`;
}

function buildWatchpoint(narrative: NarrativeRow): string {
  const sourceCount = narrative.source_count ?? 0;
  const magnitude = Math.abs(Number(narrative.magnitude ?? 0));

  if (sourceCount <= 1) {
    return `Check whether this narrative spreads from one source cluster to wider coverage.`;
  }

  if (magnitude >= 1.5) {
    return `Monitor whether this high-magnitude shift continues across more sources.`;
  }

  return `Monitor whether this shift continues across more sources.`;
}

async function loadEvidenceArticles(
  db: ServiceClient,
  narrative: NarrativeRow,
  entityName: string
) {
  const articleFields = 'id, title, url, source_name, published_at, created_at, platform, entity_mentions, content';
  const sampleArticleIds = asStringArray(narrative.sample_article_ids).slice(0, 10);

  if (sampleArticleIds.length > 0) {
    const { data } = await db
      .from('articles')
      .select(articleFields)
      .in('id', sampleArticleIds)
      .neq('platform', 'bluesky');

    const evidence = ((data ?? []) as ArticleRow[])
      .sort((a, b) => articleTime(b) - articleTime(a))
      .map((article) => mapEvidenceArticle(article, narrative.entity_id, entityName))
      .slice(0, 5);

    if (evidence.length > 0) return evidence;
  }

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: structuredMatches } = await db
    .from('articles')
    .select(articleFields)
    .gte('published_at', thirtyDaysAgo)
    .neq('platform', 'bluesky')
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: narrative.entity_id }]))
    .order('published_at', { ascending: false })
    .limit(5);

  if (structuredMatches && structuredMatches.length > 0) {
    return (structuredMatches as ArticleRow[]).map((article) =>
      mapEvidenceArticle(article, narrative.entity_id, entityName)
    );
  }

  const entityTerm = normalize(entityName);
  const narrativeTerm = normalize(narrative.narrative_tag);
  const searchTerms = [entityTerm, narrativeTerm].filter((term) => term.length >= 3);

  if (searchTerms.length === 0) return [];

  const { data: recentArticles } = await db
    .from('articles')
    .select(articleFields)
    .neq('platform', 'bluesky')
    .order('published_at', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(80);

  return ((recentArticles ?? []) as ArticleRow[])
    .filter((article) => {
      const mentionNames = asMentionArray(article.entity_mentions)
        .map((mention) => {
          if (typeof mention.entity_name === 'string') return mention.entity_name;
          if (typeof mention.name === 'string') return mention.name;
          return '';
        })
        .join(' ');
      const searchableText = normalize(
        [article.title, article.content, article.source_name, mentionNames].filter(Boolean).join(' ')
      );
      return searchTerms.some((term) => searchableText.includes(term));
    })
    .sort((a, b) => articleTime(b) - articleTime(a))
    .map((article) => mapEvidenceArticle(article, narrative.entity_id, entityName, true))
    .slice(0, 5);
}

export async function GET() {
  try {
    const client = await getCurrentClientOrThrow();
    const db = createServiceClient();

    const { data: watchlistRows, error: watchlistError } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', client.id);

    if (watchlistError) {
      return NextResponse.json({ error: 'Failed to load watchlist' }, { status: 500 });
    }

    const watchlistEntityIds = new Set(
      (watchlistRows ?? [])
        .map((row) => row.entity_id)
        .filter((entityId): entityId is string => typeof entityId === 'string')
    );

    const shiftSelect =
      'id, entity_id, detected_at, shift_type, magnitude, baseline_score, current_score, narrative_tag, source_count, is_active, resolved_at, sample_article_ids';
    const watchlistIds = Array.from(watchlistEntityIds);
    let shiftRows: NarrativeRow[] = [];

    if (watchlistIds.length > 0) {
      const { data: watchlistShifts, error: watchlistShiftError } = await db
        .from('narrative_shifts')
        .select(shiftSelect)
        .eq('is_active', true)
        .in('entity_id', watchlistIds)
        .order('detected_at', { ascending: false })
        .limit(20);

      if (watchlistShiftError) {
        return NextResponse.json({ error: 'Failed to load watchlist narratives' }, { status: 500 });
      }

      shiftRows = (watchlistShifts ?? []) as NarrativeRow[];
    }

    const { data: widerShifts, error: widerShiftError } = await db
      .from('narrative_shifts')
      .select(shiftSelect)
      .eq('is_active', true)
      .order('detected_at', { ascending: false })
      .limit(20);

    if (widerShiftError) {
      return NextResponse.json({ error: 'Failed to load narratives' }, { status: 500 });
    }

    const dedupedShiftMap = new Map<string, NarrativeRow>();
    for (const shift of [...shiftRows, ...((widerShifts ?? []) as NarrativeRow[])]) {
      dedupedShiftMap.set(shift.id, shift);
    }
    const shifts = Array.from(dedupedShiftMap.values());

    const entityIds = [...new Set(shifts.map((shift) => shift.entity_id))];
    let nameMap = new Map<string, string>();
    if (entityIds.length > 0) {
      const { data: entities } = await db.from('entities').select('id, name').in('id', entityIds);
      nameMap = new Map((entities ?? []).map((entity) => [entity.id, entity.name]));
    }

    const enriched = await Promise.all(
      shifts.map(async (shift) => {
        const entityName = nameMap.get(shift.entity_id) ?? 'Unknown';
        const isWatchlist = watchlistEntityIds.has(shift.entity_id);
        const evidence = await loadEvidenceArticles(db, shift, entityName);

        return {
          id: shift.id,
          entity_id: shift.entity_id,
          entity_name: entityName,
          detected_at: shift.detected_at,
          shift_type: shift.shift_type,
          magnitude: Number(shift.magnitude ?? 0),
          baseline_score: Number(shift.baseline_score ?? 0),
          current_score: Number(shift.current_score ?? 0),
          narrative_tag: shift.narrative_tag,
          source_count: shift.source_count ?? 0,
          sample_article_ids: asStringArray(shift.sample_article_ids),
          is_active: shift.is_active ?? true,
          status: shift.is_active ? 'active' : 'resolved',
          is_watchlist: isWatchlist,
          lifecycle: getLifecycle(shift.detected_at),
          why_this_matters: buildWhyThisMatters(shift, entityName, isWatchlist),
          watchpoint: buildWatchpoint(shift),
          evidence_articles: evidence,
        };
      })
    );

    const narratives = enriched.sort((a, b) => {
      if (a.is_watchlist !== b.is_watchlist) return a.is_watchlist ? -1 : 1;
      return new Date(b.detected_at ?? 0).getTime() - new Date(a.detected_at ?? 0).getTime();
    });

    return NextResponse.json({
      narratives,
      watchlist_narratives: narratives.filter((narrative) => narrative.is_watchlist),
      wider_environment: narratives.filter((narrative) => !narrative.is_watchlist),
      watchlist_entity_ids: Array.from(watchlistEntityIds),
    });
  } catch (error) {
    return handleAuthError(error);
  }
}
