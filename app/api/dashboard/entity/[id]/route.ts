import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { createRequestConnectionRepository } from '@/lib/entities/request-connection-repository';
import { loadEntityDetailEvidence, type DashboardEntityEvidence } from '@/lib/entities/dashboard-evidence';
import { entityDiscoveryEnabled } from '@/lib/entities/runtime';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return NextResponse.json({ error: 'Invalid entity ID' }, { status: 400 });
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

  const evidenceReader = entityDiscoveryEnabled() ? createRequestConnectionRepository(db, [id]) : null;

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

  // Current score and trend
  const latestScore = sentiment_history.length > 0
    ? sentiment_history[sentiment_history.length - 1].score
    : 0;

  // Get score from ~7 days ago for trend
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: prevScoreRow } = await db
    .from('sentiment_scores')
    .select('avg_sentiment')
    .eq('entity_id', id)
    .lte('period_end', sevenDaysAgo)
    .order('period_end', { ascending: false })
    .limit(1)
    .maybeSingle();

  let trend = 'stable';
  if (prevScoreRow) {
    const delta = latestScore - Number(prevScoreRow.avg_sentiment);
    if (delta > 0.1) trend = 'rising';
    else if (delta < -0.1) trend = 'falling';
  }

  // Active narrative shifts
  const { data: narratives } = await db
    .from('narrative_shifts')
    .select('id, narrative_tag, shift_type, magnitude, detected_at, source_count')
    .eq('entity_id', id)
    .eq('is_active', true)
    .order('detected_at', { ascending: false })
    .limit(5);

  // Top articles: query articles where entity_mentions JSONB contains this entity_id
  const { data: topArticlesRaw } = await db
    .from('articles')
    .select('id, title, source_name, published_at, url, entity_mentions')
    .neq('platform', 'bluesky')
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: id }]))
    .order('published_at', { ascending: false })
    .limit(10);

  const top_articles = (topArticlesRaw ?? []).map((a) => {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    const mention = mentions.find((m) => m.entity_id === id);
    return {
      id: a.id,
      title: a.title ?? '',
      source: a.source_name ?? 'Unknown',
      published_at: a.published_at ?? a.published_at,
      sentiment: mention?.sentiment_score ?? 0,
      url: a.url ?? null,
    };
  });

  const headers = { 'Cache-Control': 'private, no-store' };

  // Attributable evidence via the shared validated reader.
  // Never bypasses source-freshness checks or introduces a new identity matcher.
  let evidence: DashboardEntityEvidence | null = null;
  if (evidenceReader) {
    try {
      evidence = await loadEntityDetailEvidence(evidenceReader, id);
    } catch {
      evidence = null;
    }
  }

  return NextResponse.json({
    entity,
    sentiment_history,
    narratives: (narratives ?? []).map((n) => ({
      id: n.id,
      label: n.narrative_tag ?? n.shift_type,
      type: n.shift_type,
      magnitude: Number(n.magnitude),
      detected_at: n.detected_at,
      source_count: n.source_count ?? 0,
    })),
    top_articles,
    current_score: Math.round(latestScore * 100) / 100,
    trend,
    evidence,
  }, { headers });
}
