import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const supabase = createServiceClient();

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const [
    lastIngestResult,
    totalArticlesResult,
    processedTodayResult,
    pendingResult,
    failedResult,
    activeFeedsResult,
    errorFeedsResult,
  ] = await Promise.all([
    supabase
      .from('rss_feeds')
      .select('last_fetched_at')
      .not('last_fetched_at', 'is', null)
      .order('last_fetched_at', { ascending: false })
      .limit(1)
      .single(),

    supabase
      .from('articles')
      .select('*', { count: 'exact', head: true }),

    supabase
      .from('articles')
      .select('*', { count: 'exact', head: true })
      .eq('classifier_stage', 'llm')
      .gte('updated_at', todayStart.toISOString()),

    supabase
      .from('articles')
      .select('*', { count: 'exact', head: true })
      .in('classifier_stage', ['unprocessed', 'keyword']),

    supabase
      .from('articles')
      .select('*', { count: 'exact', head: true })
      .gte('retry_count', 3),

    supabase
      .from('rss_feeds')
      .select('*', { count: 'exact', head: true })
      .eq('active', true)
      .lt('error_count', 5),

    supabase
      .from('rss_feeds')
      .select('*', { count: 'exact', head: true })
      .or('error_count.gte.5,active.eq.false'),
  ]);

  return NextResponse.json({
    timestamp: new Date().toISOString(),
    last_rss_ingest_time: lastIngestResult.data?.last_fetched_at ?? null,
    total_articles: totalArticlesResult.count ?? 0,
    articles_processed_today: processedTodayResult.count ?? 0,
    articles_pending: pendingResult.count ?? 0,
    articles_failed: failedResult.count ?? 0,
    active_feed_count: activeFeedsResult.count ?? 0,
    error_feed_count: errorFeedsResult.count ?? 0,
  });
}
