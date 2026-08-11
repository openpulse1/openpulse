import { NextRequest, NextResponse } from 'next/server';
import { checkStatusAbuse, getTrustedClientIp } from '@/lib/redis/public-abuse-guard';
import { createServiceClient } from '@/lib/supabase/server';

const STATUS_CACHE_HEADERS = {
  'Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'public, max-age=60, stale-while-revalidate=300, stale-if-error=600',
  'X-Robots-Tag': 'noindex, nofollow',
};

export async function GET(request: NextRequest) {
  if (new URL(request.url).search) {
    return NextResponse.json(
      { success: false, error: 'QUERY_PARAMETERS_NOT_ALLOWED' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const abuse = await checkStatusAbuse({ ip: getTrustedClientIp(request.headers) });
  if (!abuse.ok) {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (abuse.status === 429) headers['Retry-After'] = String(abuse.retryAfterSeconds);
    return NextResponse.json(
      { success: false, error: abuse.error },
      { status: abuse.status, headers }
    );
  }

  const db = createServiceClient();
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const [
    totalResult,
    feedResult,
    lastIngestResult,
    articles24hResult,
    articles7dResult,
    activeShiftsResult,
    youtube24hResult,
  ] = await Promise.all([
    db.from('articles').select('id', { count: 'exact', head: true }),
    db.from('rss_feeds').select('id', { count: 'exact', head: true }).eq('active', true),
    db.from('rss_feeds')
      .select('last_fetched_at')
      .not('last_fetched_at', 'is', null)
      .order('last_fetched_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    db.from('articles')
      .select('id', { count: 'exact', head: true })
      .gte('published_at', since24h)
      .neq('platform', 'bluesky'),
    db.from('articles')
      .select('id', { count: 'exact', head: true })
      .gte('published_at', since7d)
      .neq('platform', 'bluesky'),
    db.from('narrative_shifts')
      .select('id', { count: 'exact', head: true })
      .eq('is_active', true),
    db.from('articles')
      .select('id', { count: 'exact', head: true })
      .gte('published_at', since24h)
      .eq('platform', 'youtube'),
  ]);

  return NextResponse.json(
    {
      total_articles: totalResult.count ?? 0,
      active_feed_count: feedResult.count ?? 0,
      last_rss_ingest_time: lastIngestResult.data?.last_fetched_at ?? null,
      articles_24h: articles24hResult.count ?? 0,
      articles_7d: articles7dResult.count ?? 0,
      active_shifts: activeShiftsResult.count ?? 0,
      youtube_videos_24h: youtube24hResult.count ?? 0,
    },
    { headers: STATUS_CACHE_HEADERS }
  );
}
