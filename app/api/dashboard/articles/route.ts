import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

function classifySignal(score: number): string {
  if (score > 0.5) return 'BULLISH SENTIMENT';
  if (score > 0) return 'INFORMATION';
  if (score > -0.3) return 'NEUTRAL';
  if (score > -0.6) return 'CAUTIONARY SIGNAL';
  return 'CRITICAL ALERT';
}

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  // Query articles with LLM classification from the last 48 hours
  const { data: articles, error } = await db
    .from('articles')
    .select('id, title, content, url, source_name, published_at, entity_mentions, dominant_themes')
    .eq('classifier_stage', 'llm')
    .gte('created_at', twoDaysAgo)
    .order('published_at', { ascending: false })
    .limit(20);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Get entity names for enrichment
  const allEntityIds = new Set<string>();
  for (const a of articles ?? []) {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    for (const m of mentions) {
      allEntityIds.add(m.entity_id);
    }
  }

  const entityIds = [...allEntityIds];
  let nameMap = new Map<string, string>();
  if (entityIds.length > 0) {
    const { data: entities } = await db
      .from('entities')
      .select('id, name')
      .in('id', entityIds);
    nameMap = new Map((entities ?? []).map((e) => [e.id, e.name]));
  }

  // Filter: only articles with at least 1 matched entity mention
  const articlesWithMentions = (articles ?? []).filter((a) => {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    return mentions.length > 0;
  });

  const formatted = articlesWithMentions.map((a) => {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    const avgSentiment = mentions.reduce((sum, m) => sum + m.sentiment_score, 0) / mentions.length;

    const entityNames = mentions
      .map((m) => nameMap.get(m.entity_id))
      .filter(Boolean) as string[];

    return {
      id: a.id,
      title: a.title ?? '',
      url: a.url,
      source_name: a.source_name ?? 'Unknown',
      published_at: a.published_at,
      sentiment_score: Math.round(avgSentiment * 100) / 100,
      signal_type: classifySignal(avgSentiment),
      body_preview: (a.content ?? '').slice(0, 200),
      tags: (a.dominant_themes ?? []).slice(0, 4),
      entity_names: entityNames,
    };
  });

  return NextResponse.json({ articles: formatted });
}
