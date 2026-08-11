import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { Redis } from '@upstash/redis';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { youtubeGet, resolveHandle } from '@/lib/youtube/client';
import { classifyArticle, loadEntities } from '@/lib/ai/keyword-classifier';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

const DEDUP_TTL = 72 * 3600;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const channelHandle = request.nextUrl.searchParams.get('channel_handle');
  if (!channelHandle) {
    return NextResponse.json({ error: 'channel_handle required' }, { status: 400 });
  }

  const maxResults = Math.min(
    parseInt(request.nextUrl.searchParams.get('max_results') ?? '50', 10),
    200
  );
  const publishedAfter = request.nextUrl.searchParams.get('published_after');

  const db = createServiceClient();
  const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  });

  let quotaUsed = 0;

  // Resolve handle
  const channelId = await resolveHandle(channelHandle);
  quotaUsed += 1;

  if (!channelId) {
    return NextResponse.json({ error: `Could not resolve handle: ${channelHandle}` }, { status: 404 });
  }

  const entities = await loadEntities(db);

  // Fetch videos
  const searchParams: Record<string, string> = {
    part: 'snippet',
    channelId,
    order: 'date',
    maxResults: String(maxResults),
    type: 'video',
  };
  if (publishedAfter) {
    searchParams.publishedAfter = publishedAfter;
  }

  let searchData: { items?: Array<{ id: { videoId: string }; snippet: { title: string; description: string; publishedAt: string } }> };
  try {
    searchData = await youtubeGet('search', searchParams) as typeof searchData;
    quotaUsed += 100;
  } catch (err) {
    return publicErrorResponse({
      scope: 'ingest/youtube/backfill',
      code: 'YOUTUBE_SEARCH_FAILED',
      status: 502,
      cause: err,
      extra: { quota_used: quotaUsed },
    });
  }

  const videos = searchData?.items ?? [];
  let videosProcessed = 0;
  let videosSaved = 0;

  for (const video of videos) {
    const videoId = video.id.videoId;
    if (!videoId) continue;

    videosProcessed++;

    // Redis dedup
    const dedupKey = `youtube:video:${videoId}`;
    try {
      const seen = await redis.get(dedupKey);
      if (seen) continue;
    } catch { /* proceed */ }

    const text = `${video.snippet.title} ${(video.snippet.description ?? '').slice(0, 500)}`;
    const entityMentions = classifyArticle(video.snippet.title, null, text, entities);

    if (entityMentions.length === 0) continue;

    // Fetch details
    let stats: { viewCount?: string; likeCount?: string; commentCount?: string } = {};
    try {
      const detailData = await youtubeGet('videos', {
        part: 'snippet,statistics',
        id: videoId,
      }) as { items?: Array<{ statistics?: typeof stats }> };
      quotaUsed += 1;
      stats = detailData?.items?.[0]?.statistics ?? {};
    } catch {
      // Non-fatal
    }

    const url = `https://youtube.com/watch?v=${videoId}`;
    const urlHash = createHash('sha256').update(url).digest('hex');

    const { error: insertErr } = await db.from('articles').upsert({
      url,
      url_hash: urlHash,
      title: video.snippet.title,
      content: (video.snippet.description ?? '').slice(0, 2000),
      summary: null,
      author: null,
      published_at: video.snippet.publishedAt ?? null,
      source_feed_id: null,
      source_name: channelHandle,
      source_tier: 2,
      entity_mentions: entityMentions,
      dominant_themes: [],
      issue_categories: [],
      classifier_stage: 'keyword',
      classifier_confidence: 0.3,
      model_used: 'keyword-v1',
      processing_error: null,
      retry_count: 0,
      last_retry_at: null,
      metadata: {
        videoId,
        channelId,
        channelHandle,
        viewCount: stats.viewCount ?? null,
        likeCount: stats.likeCount ?? null,
        commentCount: stats.commentCount ?? null,
      },
    }, { onConflict: 'url_hash' });

    if (insertErr) {
      console.error(`[youtube/backfill] Insert failed for ${videoId}:`, insertErr.message);
      continue;
    }

    try { await redis.set(dedupKey, '1', { ex: DEDUP_TTL }); } catch { /* non-fatal */ }
    videosSaved++;
  }

  return NextResponse.json({
    channel: channelHandle,
    channel_id: channelId,
    videos_processed: videosProcessed,
    videos_saved: videosSaved,
    quota_used: quotaUsed,
  });
}
