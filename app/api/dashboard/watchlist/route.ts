import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Get entity IDs from client_watchlist
  const { data: watchlistRows } = await db
    .from('client_watchlist')
    .select('entity_id')
    .eq('client_id', authed.clientId);

  // Also get entity IDs from alerts (for backward compat)
  const { data: alertRows } = await db
    .from('alerts')
    .select('entity_id')
    .eq('client_id', authed.clientId)
    .eq('is_active', true);

  const entityIds = [
    ...new Set([
      ...(watchlistRows ?? []).map((r) => r.entity_id),
      ...(alertRows ?? []).map((r) => r.entity_id),
    ]),
  ];

  // If no watchlist/alert entities, fall back to all entities with recent sentiment data
  if (entityIds.length === 0) {
    // Get most recently scored entity IDs from sentiment_scores
    const { data: scoredRows } = await db
      .from('sentiment_scores')
      .select('entity_id, period_start')
      .order('period_start', { ascending: false })
      .limit(200);

    // Deduplicate, keeping first occurrence (most recent period_start)
    const seen = new Set<string>();
    const uniqueScoredIds: string[] = [];
    for (const row of scoredRows ?? []) {
      if (!seen.has(row.entity_id)) {
        seen.add(row.entity_id);
        uniqueScoredIds.push(row.entity_id);
      }
      if (uniqueScoredIds.length >= 20) break;
    }

    if (uniqueScoredIds.length === 0) {
      // Last resort: show all active entities
      const { data: allEntities } = await db
        .from('entities')
        .select('id, name, type')
        .eq('active', true)
        .order('name')
        .limit(20);

      const fallbackWatchlist = (allEntities ?? []).map((entity) => ({
        entity_id: entity.id,
        entity_name: entity.name,
        entity_type: entity.type,
        weighted_score: 0,
        trend: 'stable' as const,
      }));

      return NextResponse.json({
        watchlist: fallbackWatchlist,
        pipeline_stats: await getPipelineStats(db),
      });
    }

    entityIds.push(...uniqueScoredIds);
  }

  // Load entity details
  const { data: entities } = await db
    .from('entities')
    .select('id, name, type')
    .in('id', entityIds);

  // Get sentiment + trend for each entity
  const watchlist = await Promise.all(
    (entities ?? []).map(async (entity) => {
      const sentiment = await getWeightedSentiment(entity.id, 7);
      const prevSentiment = await getWeightedSentiment(entity.id, 14);

      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      if (sentiment.sample_count > 0 && prevSentiment.sample_count > 0) {
        const delta = sentiment.weighted_score - prevSentiment.weighted_score;
        if (delta > 0.1) trend = 'rising';
        else if (delta < -0.1) trend = 'falling';
      }

      return {
        entity_id: entity.id,
        entity_name: entity.name,
        entity_type: entity.type,
        weighted_score: Math.round(sentiment.weighted_score * 100) / 100,
        trend,
      };
    })
  );

  return NextResponse.json({
    watchlist,
    pipeline_stats: await getPipelineStats(db),
  });
}

async function getPipelineStats(db: ReturnType<typeof createServiceClient>) {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [totalResult, articles24hResult, feedResult] = await Promise.all([
    db.from('articles').select('id', { count: 'exact', head: true }),
    db.from('articles').select('id', { count: 'exact', head: true }).gte('created_at', oneDayAgo),
    db.from('rss_feeds').select('id', { count: 'exact', head: true }).eq('active', true),
  ]);

  return {
    total_articles: totalResult.count ?? 0,
    articles_last_24h: articles24hResult.count ?? 0,
    active_feeds: feedResult.count ?? 0,
  };
}
