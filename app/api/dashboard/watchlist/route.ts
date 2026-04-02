import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Step 1: Try client_watchlist for this client
  const { data: watchlistRows } = await db
    .from('client_watchlist')
    .select('entity_id')
    .eq('client_id', authed.clientId);

  let entityIds = (watchlistRows ?? []).map((r) => r.entity_id);

  // Step 2: If watchlist is empty, fall back to all active entities (limit 20)
  if (entityIds.length === 0) {
    const { data: allEntities } = await db
      .from('entities')
      .select('id, name, type')
      .eq('active', true)
      .order('name', { ascending: true })
      .limit(20);

    const watchlist = await Promise.all(
      (allEntities ?? []).map(async (entity) => {
        // Get latest sentiment score
        const { data: latestScore } = await db
          .from('sentiment_scores')
          .select('avg_sentiment, period_end')
          .eq('entity_id', entity.id)
          .order('period_end', { ascending: false })
          .limit(1)
          .maybeSingle();

        // Get score from 7 days ago for trend
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const { data: prevScore } = await db
          .from('sentiment_scores')
          .select('avg_sentiment')
          .eq('entity_id', entity.id)
          .lte('period_end', sevenDaysAgo)
          .order('period_end', { ascending: false })
          .limit(1)
          .maybeSingle();

        let trend: 'rising' | 'falling' | 'stable' = 'stable';
        if (latestScore && prevScore) {
          const delta = Number(latestScore.avg_sentiment) - Number(prevScore.avg_sentiment);
          if (delta > 0.1) trend = 'rising';
          else if (delta < -0.1) trend = 'falling';
        }

        return {
          entity_id: entity.id,
          entity_name: entity.name,
          entity_type: entity.type,
          current_score: latestScore ? Math.round(Number(latestScore.avg_sentiment) * 100) / 100 : null,
          trend,
          last_updated: latestScore?.period_end ?? null,
        };
      })
    );

    return NextResponse.json({
      watchlist,
      pipeline_stats: await getPipelineStats(db),
    });
  }

  // Step 3: Load entity details for watchlist IDs
  const { data: entities } = await db
    .from('entities')
    .select('id, name, type')
    .in('id', entityIds);

  const watchlist = await Promise.all(
    (entities ?? []).map(async (entity) => {
      const { data: latestScore } = await db
        .from('sentiment_scores')
        .select('avg_sentiment, period_end')
        .eq('entity_id', entity.id)
        .order('period_end', { ascending: false })
        .limit(1)
        .maybeSingle();

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: prevScore } = await db
        .from('sentiment_scores')
        .select('avg_sentiment')
        .eq('entity_id', entity.id)
        .lte('period_end', sevenDaysAgo)
        .order('period_end', { ascending: false })
        .limit(1)
        .maybeSingle();

      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      if (latestScore && prevScore) {
        const delta = Number(latestScore.avg_sentiment) - Number(prevScore.avg_sentiment);
        if (delta > 0.1) trend = 'rising';
        else if (delta < -0.1) trend = 'falling';
      }

      return {
        entity_id: entity.id,
        entity_name: entity.name,
        entity_type: entity.type,
        current_score: latestScore ? Math.round(Number(latestScore.avg_sentiment) * 100) / 100 : null,
        trend,
        last_updated: latestScore?.period_end ?? null,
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
