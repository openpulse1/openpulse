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
  content?: string | null;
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

function asMentionArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object');
}

function getMatchedEntity(article: ArticleRow, entityId: string, entityName: string | null) {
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

function mapArticle(article: ArticleRow, entityId: string, entityName: string | null, textMatched = false) {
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

export async function GET(request: Request) {
  try {
    await getCurrentClientOrThrow();

    const { searchParams } = new URL(request.url);
    const entityId = searchParams.get('entity_id');
    if (!entityId) return NextResponse.json([]);

    const supabase = createServiceClient();
    const articleFields = 'id, title, url, source_name, published_at, created_at, platform, entity_mentions, content';
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const { data: entity } = await supabase
      .from('entities')
      .select('name')
      .eq('id', entityId)
      .maybeSingle();

    const entityName = entity?.name ?? null;

    const { data: structuredMatches } = await supabase
      .from('articles')
      .select(articleFields)
      .gte('published_at', thirtyDaysAgo)
      .neq('platform', 'bluesky')
      .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]))
      .order('published_at', { ascending: false })
      .limit(6);

    if (structuredMatches && structuredMatches.length > 0) {
      return NextResponse.json(
        (structuredMatches as ArticleRow[]).map((article) => mapArticle(article, entityId, entityName))
      );
    }

    const entityTerm = normalize(entityName);
    if (!entityTerm) return NextResponse.json([]);

    const { data: recentArticles } = await supabase
      .from('articles')
      .select(articleFields)
      .neq('platform', 'bluesky')
      .order('published_at', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(80);

    const fallback = ((recentArticles ?? []) as ArticleRow[])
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
        return searchableText.includes(entityTerm);
      })
      .slice(0, 6)
      .map((article) => mapArticle(article, entityId, entityName, true));

    return NextResponse.json(fallback);
  } catch (error) {
    return handleAuthError(error);
  }
}
