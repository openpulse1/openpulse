import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const db = createServiceClient();

  // Entity info
  const { data: entity } = await db
    .from('entities')
    .select('id, name, type')
    .eq('id', id)
    .single();

  if (!entity) {
    return NextResponse.json({ error: 'Entity not found' }, { status: 404 });
  }

  // Sentiment scores last 30 days
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: scores } = await db
    .from('sentiment_scores')
    .select('period_start, avg_sentiment')
    .eq('entity_id', id)
    .gte('period_start', thirtyDaysAgo)
    .order('period_start', { ascending: true });

  const sentiment_history = (scores ?? []).map((s) => ({
    date: s.period_start.split('T')[0],
    score: Number(s.avg_sentiment),
  }));

  // Active narrative shifts
  const { data: shifts } = await db
    .from('narrative_shifts')
    .select('id, narrative_tag, shift_type, magnitude, detected_at')
    .eq('entity_id', id)
    .eq('is_active', true)
    .order('detected_at', { ascending: false });

  // Source breakdown: articles mentioning this entity grouped by source
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const { data: articles } = await db
    .from('articles')
    .select('source_name, source_feed_id')
    .eq('classifier_stage', 'llm')
    .gte('created_at', twoDaysAgo)
    .contains('entity_mentions', JSON.stringify([{ entity_id: id }]));

  const sourceCounts = new Map<string, number>();
  for (const a of articles ?? []) {
    const src = a.source_name ?? 'Unknown';
    sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + 1);
  }

  // Get feed credibility tiers
  const feedIds = [...new Set((articles ?? []).map((a) => a.source_feed_id).filter(Boolean))];
  const { data: feeds } = await db
    .from('rss_feeds')
    .select('id, name, credibility_tier')
    .in('id', feedIds.length > 0 ? feedIds : ['none']);

  const feedMap = new Map((feeds ?? []).map((f) => [f.name, f.credibility_tier]));

  const source_breakdown = [...sourceCounts.entries()]
    .map(([source, volume]) => ({
      source,
      volume,
      credibility_tier: feedMap.get(source) ?? 2,
    }))
    .sort((a, b) => b.volume - a.volume);

  // Recent articles
  const { data: recentArticles } = await db
    .from('articles')
    .select('id, title, source_name, entity_mentions')
    .eq('classifier_stage', 'llm')
    .contains('entity_mentions', JSON.stringify([{ entity_id: id }]))
    .order('created_at', { ascending: false })
    .limit(10);

  const recent_articles = (recentArticles ?? []).map((a) => {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    const mention = mentions.find((m) => m.entity_id === id);
    return {
      id: a.id,
      title: a.title ?? '',
      source_name: a.source_name ?? 'Unknown',
      sentiment_score: mention?.sentiment_score ?? 0,
    };
  });

  return NextResponse.json({
    entity,
    sentiment_history,
    narrative_shifts: shifts ?? [],
    source_breakdown,
    recent_articles,
  });
}
