import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { Redis } from '@upstash/redis';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { YOUTUBE_CHANNELS } from '@/lib/youtube/channels';
import { youtubeGet, resolveHandle } from '@/lib/youtube/client';
import { classifyArticle, loadEntities } from '@/lib/ai/keyword-classifier';
import { classifyWithLLM } from '@/lib/ai/classifier';
import type { Entity } from '@/types';
import type { SupabaseClient } from '@supabase/supabase-js';

async function matchEntitiesToIds(
  entityNames: string[],
  db: SupabaseClient
): Promise<Array<{ entity_id: string; sentiment_score: number; confidence: number }>> {
  if (!entityNames.length) return [];

  const { data: entities } = await db
    .from('entities')
    .select('id, name, keywords')
    .eq('active', true);

  return entityNames.flatMap((name) => {
    const match = (entities ?? []).find((e) =>
      e.name.toLowerCase().includes(name.toLowerCase()) ||
      name.toLowerCase().includes(e.name.toLowerCase().split(' ')[0])
    );
    if (match) return [{ entity_id: match.id, sentiment_score: 0, confidence: 0.8 }];
    return [];
  });
}

export const maxDuration = 300;

const DEDUP_TTL = 72 * 3600; // 72 hours
const QUOTA_LIMIT = 8000;

interface VideoSnippet {
  title: string;
  description: string;
  publishedAt: string;
  channelId: string;
}

interface VideoStats {
  viewCount?: string;
  likeCount?: string;
  commentCount?: string;
}

interface IngestResult {
  success: boolean;
  channels_attempted: number;
  channels_resolved: number;
  channels_failed: string[];
  videos_seen: number;
  videos_matched: number;
  videos_saved: number;
  comments_saved: number;
  quota_used_estimate: number;
  quota_exceeded: boolean;
  duration_ms: number;
}

export async function processChannel(
  channel: { handle: string; name: string; tier: number },
  entities: Entity[],
  redis: Redis,
  db: ReturnType<typeof createServiceClient>,
  quota: { used: number },
  result: IngestResult
): Promise<void> {
  // Step A — Resolve handle
  const channelId = await resolveHandle(channel.handle);
  quota.used += 1;

  if (!channelId) {
    result.channels_failed.push(channel.handle);
    console.warn(`[youtube] Could not resolve ${channel.handle}`);
    return;
  }

  result.channels_resolved++;

  if (quota.used >= QUOTA_LIMIT) return;

  // Step B — Fetch latest 10 videos
  let searchData: { items?: Array<{ id: { videoId: string }; snippet: VideoSnippet }> };
  try {
    searchData = await youtubeGet('search', {
      part: 'snippet',
      channelId,
      order: 'date',
      maxResults: '10',
      type: 'video',
    }) as typeof searchData;
    quota.used += 100;
  } catch (err) {
    if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
      result.quota_exceeded = true;
      return;
    }
    console.error(`[youtube] Search failed for ${channel.name}:`, err instanceof Error ? err.message : err);
    result.channels_failed.push(channel.handle);
    return;
  }

  const videos = searchData?.items ?? [];

  for (const video of videos) {
    const videoId = video.id.videoId;
    if (!videoId) continue;

    result.videos_seen++;

    if (quota.used >= QUOTA_LIMIT) {
      result.quota_exceeded = true;
      return;
    }

    // Redis dedup
    const dedupKey = `youtube:video:${videoId}`;
    try {
      const seen = await redis.get(dedupKey);
      if (seen) continue;
    } catch { /* proceed if Redis fails */ }

    // Classify
    const text = `${video.snippet.title} ${(video.snippet.description ?? '').slice(0, 500)}`;
    const entityMentions = classifyArticle(video.snippet.title, null, text, entities);

    if (entityMentions.length === 0) continue;

    result.videos_matched++;

    // LLM classification for richer entity tagging
    try {
      const llmResult = await classifyWithLLM(video.snippet.title, (video.snippet.description ?? '').slice(0, 1500));
      if (llmResult.entities.length > 0) {
        const llmMentions = await matchEntitiesToIds(llmResult.entities, db);
        // Merge LLM mentions with keyword mentions, deduplicating by entity_id
        const existingIds = new Set(entityMentions.map((m: { entity_id: string }) => m.entity_id));
        for (const m of llmMentions) {
          if (!existingIds.has(m.entity_id)) {
            entityMentions.push({ ...m, sentiment_score: llmResult.sentiment });
            existingIds.add(m.entity_id);
          }
        }
        // Update sentiment on existing mentions from LLM
        for (const m of entityMentions) {
          if (m.sentiment_score === 0) {
            m.sentiment_score = llmResult.sentiment;
          }
        }
      }
    } catch (llmErr) {
      console.error(`[youtube] LLM classification failed for ${videoId}:`, llmErr instanceof Error ? llmErr.message : llmErr);
    }

    // Fetch video details
    let stats: VideoStats = {};
    try {
      const detailData = await youtubeGet('videos', {
        part: 'snippet,statistics',
        id: videoId,
      }) as { items?: Array<{ statistics?: VideoStats }> };
      quota.used += 1;
      stats = detailData?.items?.[0]?.statistics ?? {};
    } catch (err) {
      if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
        result.quota_exceeded = true;
        return;
      }
      console.error(`[youtube] Video detail failed for ${videoId}:`, err instanceof Error ? err.message : err);
    }

    // Insert into articles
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
      source_name: channel.name,
      source_tier: channel.tier,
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
        channelHandle: channel.handle,
        channelName: channel.name,
        channelTier: channel.tier,
        viewCount: stats.viewCount ?? null,
        likeCount: stats.likeCount ?? null,
        commentCount: stats.commentCount ?? null,
      },
    }, { onConflict: 'url_hash' });

    if (insertErr) {
      console.error(`[youtube] Article insert failed for ${videoId}:`, insertErr.message);
      continue;
    }

    // Set Redis dedup
    try { await redis.set(dedupKey, '1', { ex: DEDUP_TTL }); } catch { /* non-fatal */ }
    result.videos_saved++;

    // Step C — Fetch comments for matched videos
    const commentCount = parseInt(stats.commentCount ?? '0', 10);
    if (commentCount <= 5 || quota.used >= QUOTA_LIMIT) continue;

    try {
      const commentsData = await youtubeGet('commentThreads', {
        part: 'snippet',
        videoId,
        order: 'relevance',
        maxResults: '20',
      }) as {
        items?: Array<{
          snippet: {
            topLevelComment: {
              id: string;
              snippet: {
                textDisplay: string;
                authorDisplayName: string;
                likeCount: number;
              };
            };
          };
        }>;
      };
      quota.used += 1;

      for (const thread of commentsData?.items ?? []) {
        const comment = thread.snippet.topLevelComment;
        const commentId = comment.id;
        const commentText = comment.snippet.textDisplay;

        if (commentText.length < 30) continue;

        // Redis dedup
        const commentDedupKey = `youtube:comment:${commentId}`;
        try {
          const seen = await redis.get(commentDedupKey);
          if (seen) continue;
        } catch { /* proceed */ }

        const commentMentions = classifyArticle(null, null, commentText, entities);
        if (commentMentions.length === 0) continue;

        await db.from('social_posts').upsert({
          platform: 'youtube',
          platform_id: commentId,
          url,
          content: commentText.slice(0, 500),
          author_handle: comment.snippet.authorDisplayName ?? null,
          author_display_name: comment.snippet.authorDisplayName ?? null,
          author_bio: null,
          author_location: null,
          engagement_metrics: { likeCount: comment.snippet.likeCount },
          entity_mentions: commentMentions,
          dominant_themes: [],
          issue_categories: [],
          classifier_stage: 'keyword',
          classifier_confidence: 0.3,
          model_used: 'keyword-v1',
          processing_error: null,
          retry_count: 0,
          last_retry_at: null,
          posted_at: null,
          metadata: {
            videoId,
            videoTitle: video.snippet.title,
            channelName: channel.name,
            likeCount: comment.snippet.likeCount,
          },
        }, { onConflict: 'platform_id' });

        try { await redis.set(commentDedupKey, '1', { ex: DEDUP_TTL }); } catch { /* non-fatal */ }
        result.comments_saved++;
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
        result.quota_exceeded = true;
        return;
      }
      console.error(`[youtube] Comments failed for ${videoId}:`, err instanceof Error ? err.message : err);
    }
  }
}

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startTime = Date.now();
  const db = createServiceClient();
  const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  });

  const entities = await loadEntities(db);
  const quota = { used: 0 };

  const result: IngestResult = {
    success: true,
    channels_attempted: YOUTUBE_CHANNELS.length,
    channels_resolved: 0,
    channels_failed: [],
    videos_seen: 0,
    videos_matched: 0,
    videos_saved: 0,
    comments_saved: 0,
    quota_used_estimate: 0,
    quota_exceeded: false,
    duration_ms: 0,
  };

  for (const channel of YOUTUBE_CHANNELS) {
    if (result.quota_exceeded) break;

    try {
      await processChannel(channel, entities, redis, db, quota, result);
    } catch (err) {
      console.error(`[youtube] Channel ${channel.name} failed:`, err instanceof Error ? err.message : err);
      result.channels_failed.push(channel.handle);
    }
  }

  result.quota_used_estimate = quota.used;
  result.duration_ms = Date.now() - startTime;

  return NextResponse.json(result);
}
