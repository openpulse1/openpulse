import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Look up client by clerk_user_id
  const { data: client } = await db
    .from('clients')
    .select('id, entity_limit')
    .eq('clerk_user_id', userId)
    .single();

  if (!client) {
    return NextResponse.json({ watchlist: [], total: 0, entity_limit: 20 });
  }

  const clientId = client.id;

  // Query client_watchlist
  const { data: watchlistRows } = await db
    .from('client_watchlist')
    .select('entity_id')
    .eq('client_id', clientId);

  const entityIds = (watchlistRows ?? []).map((r) => r.entity_id);

  // If empty — return empty array, no fallback
  if (entityIds.length === 0) {
    return NextResponse.json({
      watchlist: [],
      total: 0,
      entity_limit: client.entity_limit,
      pipeline_stats: await getPipelineStats(db),
    });
  }

  // Load entity details for watchlist IDs
  const { data: entities } = await db
    .from('entities')
    .select('id, name, type')
    .in('id', entityIds);

  const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const fourteenDaysAgoIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgoIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const watchlist = await Promise.all(
    (entities ?? []).map(async (entity) => {
      const [
        latestScoreRes,
        prevScoreRes,
        count7dRes,
        count30dRes,
        countPrev7dRes,
      ] = await Promise.all([
        db
          .from('sentiment_scores')
          .select('avg_sentiment, period_end')
          .eq('entity_id', entity.id)
          .order('period_end', { ascending: false })
          .limit(1)
          .maybeSingle(),
        db
          .from('sentiment_scores')
          .select('avg_sentiment')
          .eq('entity_id', entity.id)
          .lte('period_end', sevenDaysAgoIso)
          .order('period_end', { ascending: false })
          .limit(1)
          .maybeSingle(),
        db
          .from('articles')
          .select('id', { count: 'exact', head: true })
          .gte('published_at', sevenDaysAgoIso)
          .neq('platform', 'bluesky')
          .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }])),
        db
          .from('articles')
          .select('id', { count: 'exact', head: true })
          .gte('published_at', thirtyDaysAgoIso)
          .neq('platform', 'bluesky')
          .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }])),
        db
          .from('articles')
          .select('id', { count: 'exact', head: true })
          .gte('published_at', fourteenDaysAgoIso)
          .lt('published_at', sevenDaysAgoIso)
          .neq('platform', 'bluesky')
          .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }])),
      ]);

      const latestScore = latestScoreRes.data;
      const prevScore = prevScoreRes.data;

      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      if (latestScore && prevScore) {
        const delta = Number(latestScore.avg_sentiment) - Number(prevScore.avg_sentiment);
        if (delta > 0.1) trend = 'rising';
        else if (delta < -0.1) trend = 'falling';
      }

      const count7d = count7dRes.count ?? 0;
      const count30d = count30dRes.count ?? 0;
      const countPrev7d = countPrev7dRes.count ?? 0;

      let volume_trend: 'rising' | 'falling' | 'stable' = 'stable';
      if (countPrev7d > 0) {
        const pctChange = (count7d - countPrev7d) / countPrev7d;
        if (pctChange > 0.25) volume_trend = 'rising';
        else if (pctChange < -0.25) volume_trend = 'falling';
      } else if (count7d > 0) {
        volume_trend = 'rising';
      }

      return {
        entity_id: entity.id,
        entity_name: entity.name,
        entity_type: entity.type,
        current_score: latestScore ? Math.round(Number(latestScore.avg_sentiment) * 100) / 100 : null,
        trend,
        last_updated: latestScore?.period_end ?? null,
        article_count_7d: count7d,
        article_count_30d: count30d,
        volume_trend,
      };
    })
  );

  return NextResponse.json({
    watchlist,
    total: watchlist.length,
    entity_limit: client.entity_limit,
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
