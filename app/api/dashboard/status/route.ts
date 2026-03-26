import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const db = createServiceClient();

  const [totalResult, feedResult, lastIngestResult] = await Promise.all([
    db.from('articles').select('id', { count: 'exact', head: true }),
    db.from('rss_feeds').select('id', { count: 'exact', head: true }).eq('active', true),
    db.from('rss_feeds')
      .select('last_fetched_at')
      .not('last_fetched_at', 'is', null)
      .order('last_fetched_at', { ascending: false })
      .limit(1)
      .single(),
  ]);

  return NextResponse.json({
    total_articles: totalResult.count ?? 0,
    active_feed_count: feedResult.count ?? 0,
    last_rss_ingest_time: lastIngestResult.data?.last_fetched_at ?? null,
  });
}
