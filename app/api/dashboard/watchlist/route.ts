import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

type ScoreRow = {
  entity_id: string;
  period_start: string;
  period_end: string;
  avg_sentiment: number;
  sample_count: number | null;
};

export async function GET() {
  try {
    const client = await getCurrentClientOrThrow();
    const db = createServiceClient();
    const entityLimit = client.entity_limit ?? 20;

    // Query client_watchlist
    const { data: watchlistRows } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', client.id);

    const entityIds = (watchlistRows ?? []).map((r) => r.entity_id);

    // If empty — return empty array, no fallback
    if (entityIds.length === 0) {
      return NextResponse.json({
        watchlist: [],
        total: 0,
        entity_limit: entityLimit,
        pipeline_stats: await getPipelineStats(db),
      });
    }

    // Load entity details for watchlist IDs
    const { data: entities } = await db
      .from('entities')
      .select('id, name, type')
      .in('id', entityIds);

    const nowMs = Date.now();
    const sevenDaysAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const fourteenDaysAgoMs = nowMs - 14 * 24 * 60 * 60 * 1000;
    const sevenDaysAgoIso = new Date(sevenDaysAgoMs).toISOString();
    const fourteenDaysAgoIso = new Date(fourteenDaysAgoMs).toISOString();
    const thirtyDaysAgoIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

    // One batched query replaces the former two-per-entity score lookups and also
    // feeds the 14-day sparklines and the detail view's 30-day volume bars
    const { data: scoreRows } = await db
      .from('sentiment_scores')
      .select('entity_id, period_start, period_end, avg_sentiment, sample_count')
      .in('entity_id', entityIds)
      .gte('period_start', thirtyDaysAgoIso)
      .order('period_start', { ascending: true });

    const scoresByEntity = new Map<string, ScoreRow[]>();
    for (const row of (scoreRows ?? []) as ScoreRow[]) {
      const list = scoresByEntity.get(row.entity_id);
      if (list) list.push(row);
      else scoresByEntity.set(row.entity_id, [row]);
    }

    const watchlist = await Promise.all(
      (entities ?? []).map(async (entity) => {
        const [
          count7dRes,
          count30dRes,
          countPrev7dRes,
        ] = await Promise.all([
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

        const history = scoresByEntity.get(entity.id) ?? [];
        const latestScore = history.length > 0 ? history[history.length - 1] : null;
        let prevScore: ScoreRow | null = null;
        for (let i = history.length - 1; i >= 0; i--) {
          if (new Date(history[i].period_end).getTime() <= sevenDaysAgoMs) {
            prevScore = history[i];
            break;
          }
        }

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

        const sparkline_data = history
          .filter((row) => new Date(row.period_start).getTime() >= fourteenDaysAgoMs)
          .map((row) => ({
            date: row.period_start.split('T')[0],
            score: Math.round(Number(row.avg_sentiment) * 100) / 100,
          }));

        const volume_history = history.map((row) => ({
          date: row.period_start.split('T')[0],
          volume: row.sample_count ?? 0,
        }));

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
          sparkline_data,
          volume_history,
        };
      })
    );

    return NextResponse.json({
      watchlist,
      total: watchlist.length,
      entity_limit: entityLimit,
      pipeline_stats: await getPipelineStats(db),
    });
  } catch (err) {
    return handleAuthError(err);
  }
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
