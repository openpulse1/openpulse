import { createHash } from 'crypto';
import type { Redis } from '@upstash/redis';
import type { SupabaseClient } from '@supabase/supabase-js';
import { youtubeGet, resolveHandle } from '@/lib/youtube/client';
import { classifyArticle } from '@/lib/ai/keyword-classifier';
import { matchEntityNames } from '@/lib/ai/entity-name-matcher';
import { classifyWithLLM } from '@/lib/ai/classifier';
import { decodeHtmlEntities } from '@/lib/utils/html';
import type { Entity } from '@/types';

const DEDUP_TTL = 72 * 3600;
const QUOTA_LIMIT = 8000;

// Defensive SA-content gate — video title + description must mention at least one term
const SA_POLITICAL_TERMS = [
  'anc', 'da ', 'democratic alliance', 'eff ', 'economic freedom',
  'mk party', 'mkhonto', 'ukhonto', 'ramaphosa', 'malema',
  'steenhuisen', 'zuma', 'saps', 'parliament', 'south africa',
  'south african', 'lge ', 'local government election',
  'mchunu', 'mkhwanazi', 'madlanga', 'eskom', 'load shedding',
  'load-shedding', 'gnu ', 'government of national unity',
  'joburg', 'johannesburg', 'tshwane', 'pretoria', 'cape town',
  'durban', 'gqeberha', 'port elizabeth', 'gauteng', 'kwazulu',
  'western cape', 'eastern cape', 'limpopo', 'mpumalanga',
  'minister', 'premier', 'mayor', 'municipality', 'metro',
  'ward', 'councillor', 'iec ', 'election',
];

function isSAContent(title: string, description: string): boolean {
  const text = `${title} ${description}`.toLowerCase();
  return SA_POLITICAL_TERMS.some((t) => text.includes(t));
}

interface VideoSnippet {
  title: string;
  description: string;
  publishedAt: string;
  channelId: string;
  thumbnails?: { default?: { url?: string }; medium?: { url?: string }; high?: { url?: string } };
}

interface VideoStats {
  viewCount?: string;
  likeCount?: string;
  commentCount?: string;
}

export interface IngestResult {
  success: boolean;
  shard?: number;
  shards?: number;
  channels_total?: number;
  channels_active?: number;
  channels_held?: number;
  held_channels?: Array<{ handle: string; reason?: string; verified_at?: string }>;
  channels_selected?: number;
  channels_processed?: number;
  channels_failed: number | string[];
  channels_resolved: number;
  videos_fetched?: number;
  duplicates_skipped?: number;
  insert_failed?: number;
  channel_results?: ChannelIngestResult[];
  error?: string;
  channels_attempted?: number;
  videos_seen: number;
  failed_channels?: string[];
  videos_matched: number;
  videos_saved: number;
  videos_classified: number;
  videos_classification_failed: number;
  videos_classification_pending?: number;
  comments_saved: number;
  quota_used_estimate: number;
  quota_exceeded: boolean;
  duration_ms: number;
}

export interface ChannelIngestResult {
  channel_handle: string;
  channel_name: string;
  channel_id: string | null;
  videos_fetched: number;
  videos_saved: number;
  duplicates_skipped: number;
  insert_failed: number;
  failed_reason: string | null;
  quota_exceeded: boolean;
  insert_errors: string[];
}

function safeErrorReason(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return String(err);
  }

  const record = err as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : null;
  const message = typeof record.message === 'string'
    ? record.message
    : err instanceof Error
      ? err.message
      : 'Unknown error';

  return code ? `${code}: ${message}` : message;
}

async function matchEntitiesToIds(
  entityNames: string[],
  db: SupabaseClient
): Promise<Array<{ entity_id: string; sentiment_score: number; confidence: number }>> {
  if (!entityNames.length) return [];

  const { data: entities } = await db
    .from('entities')
    .select('*')
    .eq('active', true);

  return matchEntityNames(entityNames, entities ?? []);
}

export async function processChannel(
  channel: { handle: string; name: string; tier: number },
  entities: Entity[],
  redis: Redis,
  db: SupabaseClient,
  quota: { used: number },
  result: IngestResult,
  options: { deadline?: number; inlineClassification?: boolean } = {}
): Promise<ChannelIngestResult> {
  const deadline = options.deadline ?? Date.now() + 200_000;
  const channelResult: ChannelIngestResult = {
    channel_handle: channel.handle,
    channel_name: channel.name,
    channel_id: null,
    videos_fetched: 0,
    videos_saved: 0,
    duplicates_skipped: 0,
    insert_failed: 0,
    failed_reason: null,
    quota_exceeded: false,
    insert_errors: [],
  };

  let channelId: string | null;
  try {
    channelId = await resolveHandle(channel.handle, deadline);
  } catch (err) {
    const reason = safeErrorReason(err);
    channelResult.failed_reason = reason;
    if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
      channelResult.quota_exceeded = true;
      result.quota_exceeded = true;
    }
    console.error(`[youtube] Failed to resolve ${channel.handle}:`, reason);
    return channelResult;
  }
  quota.used += 1;

  if (!channelId) {
    channelResult.failed_reason = 'CHANNEL_RESOLVE_FAILED';
    console.warn(`[youtube] Could not resolve ${channel.handle}`);
    return channelResult;
  }

  channelResult.channel_id = channelId;
  result.channels_resolved++;

  if (quota.used >= QUOTA_LIMIT) {
    channelResult.failed_reason = 'QUOTA_LIMIT_REACHED';
    channelResult.quota_exceeded = true;
    result.quota_exceeded = true;
    return channelResult;
  }

  let searchData: { items?: Array<{ id: { videoId: string }; snippet: VideoSnippet }> };
  try {
    searchData = await youtubeGet('search', {
      part: 'snippet',
      channelId,
      order: 'date',
      maxResults: '25',
      type: 'video',
    }, deadline) as typeof searchData;
    quota.used += 100;
  } catch (err) {
    if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
      channelResult.failed_reason = 'QUOTA_EXCEEDED';
      channelResult.quota_exceeded = true;
      result.quota_exceeded = true;
      return channelResult;
    }
    const reason = safeErrorReason(err);
    channelResult.failed_reason = reason;
    console.error(`[youtube] Search failed for ${channel.name}:`, reason);
    return channelResult;
  }

  const videos = searchData?.items ?? [];
  channelResult.videos_fetched = videos.length;
  result.videos_fetched = (result.videos_fetched ?? 0) + videos.length;
  console.log(`[youtube][${channel.name}] API returned ${videos.length} videos`);

  // Channels coming from YOUTUBE_CHANNELS are pre-vetted SA political sources.
  // Every video from them is relevant by definition — bypass keyword gate.
  const isRegisteredChannel = true;

  let gatePassed = 0;
  let newCount = 0;
  let savedCount = 0;

  for (const video of videos) {
    if (Date.now() >= deadline) { channelResult.failed_reason = 'JOB_DEADLINE'; break; }
    const videoId = video.id.videoId;
    if (!videoId) continue;

    result.videos_seen++;

    if (quota.used >= QUOTA_LIMIT) {
      channelResult.quota_exceeded = true;
      result.quota_exceeded = true;
      break;
    }

    console.log(`[youtube][${channel.name}] Checking video: "${video.snippet.title}" (${videoId})`);

    // SA gate — bypassed for registered channels (all channels in YOUTUBE_CHANNELS)
    const description = video.snippet.description ?? '';
    const passedGate = isRegisteredChannel || isSAContent(video.snippet.title, description);
    console.log(`[youtube][${channel.name}] SA gate: ${passedGate ? 'PASS' : 'FAIL'} — "${video.snippet.title}"`);
    if (!passedGate) continue;
    gatePassed++;

    // Decode HTML entities in YouTube titles (e.g. &amp; → &, &#39; → ')
    const cleanTitle = decodeHtmlEntities(video.snippet.title);

    // DB-only dedup: check articles table for existing YouTube row.
    // Redis dedup was removed — keys never expired and permanently blocked new videos.
    const url = `https://youtube.com/watch?v=${videoId}`;
    const { data: existing } = await db
      .from('articles')
      .select('id')
      .eq('platform', 'youtube')
      .eq('url', url)
      .maybeSingle();

    if (existing) {
      console.log(`[youtube][${channel.name}] skipped duplicate: ${cleanTitle}`);
      channelResult.duplicates_skipped++;
      result.duplicates_skipped = (result.duplicates_skipped ?? 0) + 1;
      continue;
    }
    newCount++;

    // Step 1: Save video immediately — classification runs as best-effort after
    const urlHash = createHash('sha256').update(url).digest('hex');
    const thumbnail = `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;

    const { error: insertErr } = await db.from('articles').upsert({
      url,
      url_hash: urlHash,
      title: cleanTitle,
      content: description.slice(0, 2000),
      summary: null,
      author: null,
      published_at: video.snippet.publishedAt ?? null,
      source_feed_id: null,
      source_name: channel.name,
      source_tier: channel.tier,
      platform: 'youtube',
      entity_mentions: [],
      dominant_themes: [],
      issue_categories: [],
      classifier_stage: 'unprocessed',
      classifier_confidence: null,
      model_used: null,
      processing_error: null,
      retry_count: 0,
      last_retry_at: null,
      metadata: {
        videoId,
        channelId,
        channelHandle: channel.handle,
        channelName: channel.name,
        channelTier: channel.tier,
        thumbnail,
      },
    }, { onConflict: 'url_hash', ignoreDuplicates: true });

    if (insertErr) {
      const reason = safeErrorReason(insertErr);
      channelResult.insert_failed++;
      result.insert_failed = (result.insert_failed ?? 0) + 1;
      channelResult.insert_errors.push(`${videoId}: ${reason}`);
      console.error(`[youtube][${channel.name}] Insert FAILED: ${videoId} — ${reason}`);
      continue;
    }

    result.videos_saved++;
    channelResult.videos_saved++;
    savedCount++;
    console.log(`[youtube][${channel.name}] new video saved: ${cleanTitle}`);

    // Step 2: Best-effort classification — failure does NOT remove the saved row
    const text = `${cleanTitle} ${description.slice(0, 500)}`;
    const entityMentions = classifyArticle(cleanTitle, null, text, entities);
    const classified = entityMentions.length > 0;

    if (classified) {
      try {
        if (options.inlineClassification !== false) {
        const llmResult = await classifyWithLLM(cleanTitle, description.slice(0, 1500), videoId);
        if (llmResult.entities.length > 0) {
          const llmMentions = await matchEntitiesToIds(llmResult.entities, db);
          const existingIds = new Set(entityMentions.map((m: { entity_id: string }) => m.entity_id));
          for (const m of llmMentions) {
            if (!existingIds.has(m.entity_id)) {
              entityMentions.push({ ...m, sentiment_score: llmResult.sentiment });
              existingIds.add(m.entity_id);
            }
          }
          for (const m of entityMentions) {
            if (m.sentiment_score === 0) {
              m.sentiment_score = llmResult.sentiment;
            }
          }
        }
        }
      } catch (llmErr) {
        console.error(`[youtube] LLM classification failed for ${videoId}:`, llmErr instanceof Error ? llmErr.message : llmErr);
      }

      result.videos_matched++;
      const { error: classificationError } = await db.from('articles')
        .update({
          entity_mentions: entityMentions,
          classifier_stage: 'keyword',
          classifier_confidence: 0.3,
          model_used: 'keyword-v1',
        })
        .eq('url_hash', urlHash);
      if (classificationError) {
        result.videos_classification_failed++;
        channelResult.failed_reason = 'CLASSIFICATION_WRITE_FAILED';
      } else {
        result.videos_classified++;
      }
    } else {
      result.videos_classification_pending = (result.videos_classification_pending ?? 0) + 1;
    }

    console.log(`[youtube] Classification result for ${videoId}: ${classified ? 'tagged' : 'skipped (no entity match)'}`);

    // Step 3: Fetch stats + comments (best-effort, after save)
    let stats: VideoStats = {};
    try {
      const detailData = await youtubeGet('videos', {
        part: 'snippet,statistics',
        id: videoId,
      }, deadline) as { items?: Array<{ statistics?: VideoStats }> };
      quota.used += 1;
      stats = detailData?.items?.[0]?.statistics ?? {};

      if (Object.keys(stats).length > 0) {
        await db.from('articles')
          .update({
            metadata: {
              videoId,
              channelId,
              channelHandle: channel.handle,
              channelName: channel.name,
              channelTier: channel.tier,
              thumbnail,
              viewCount: stats.viewCount ?? null,
              likeCount: stats.likeCount ?? null,
              commentCount: stats.commentCount ?? null,
            },
          })
          .eq('url_hash', urlHash);
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
        channelResult.quota_exceeded = true;
        result.quota_exceeded = true;
        return channelResult;
      }
      console.error(`[youtube] Video detail failed for ${videoId}:`, err instanceof Error ? err.message : err);
    }

    const commentCount = parseInt(stats.commentCount ?? '0', 10);
    if (commentCount <= 5 || quota.used >= QUOTA_LIMIT) continue;

    try {
      const commentsData = await youtubeGet('commentThreads', {
        part: 'snippet',
        videoId,
        order: 'relevance',
        maxResults: '20',
      }, deadline) as {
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

        const commentDedupKey = `youtube:comment:${commentId}`;
        try {
          const seen = await redis.get(commentDedupKey);
          if (seen) continue;
        } catch { /* proceed */ }

        const commentMentions = classifyArticle(null, null, commentText, entities);
        if (commentMentions.length === 0) continue;

        const { error: commentError } = await db.from('social_posts').upsert({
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
            videoTitle: cleanTitle,
            channelName: channel.name,
            likeCount: comment.snippet.likeCount,
          },
        }, { onConflict: 'platform,platform_id', ignoreDuplicates: true });
        if (commentError) { channelResult.failed_reason = 'COMMENT_WRITE_FAILED'; continue; }

        try { await redis.set(commentDedupKey, '1', { ex: DEDUP_TTL }); } catch { /* non-fatal */ }
        result.comments_saved++;
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
        channelResult.quota_exceeded = true;
        result.quota_exceeded = true;
        return channelResult;
      }
      console.error(`[youtube] Comments failed for ${videoId}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(
    `[youtube][${channel.name}] Summary: fetched=${videos.length} gate_passed=${gatePassed} new=${newCount} saved=${savedCount}`
  );
  return channelResult;
}
