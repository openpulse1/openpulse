import { createHash } from 'crypto';
import type { Redis } from '@upstash/redis';
import type { SupabaseClient } from '@supabase/supabase-js';
import { youtubeGet, resolveHandle } from '@/lib/youtube/client';
import { classifyArticle } from '@/lib/ai/keyword-classifier';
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
  channels_attempted: number;
  channels_resolved: number;
  channels_failed: string[];
  videos_seen: number;
  videos_matched: number;
  videos_saved: number;
  videos_classified: number;
  videos_classification_failed: number;
  comments_saved: number;
  quota_used_estimate: number;
  quota_exceeded: boolean;
  duration_ms: number;
}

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

export async function processChannel(
  channel: { handle: string; name: string; tier: number },
  entities: Entity[],
  redis: Redis,
  db: SupabaseClient,
  quota: { used: number },
  result: IngestResult
): Promise<void> {
  const channelId = await resolveHandle(channel.handle);
  quota.used += 1;

  if (!channelId) {
    result.channels_failed.push(channel.handle);
    console.warn(`[youtube] Could not resolve ${channel.handle}`);
    return;
  }

  result.channels_resolved++;

  if (quota.used >= QUOTA_LIMIT) return;

  let searchData: { items?: Array<{ id: { videoId: string }; snippet: VideoSnippet }> };
  try {
    searchData = await youtubeGet('search', {
      part: 'snippet',
      channelId,
      order: 'date',
      maxResults: '50',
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
  console.log(`[youtube][${channel.name}] API returned ${videos.length} videos`);

  // Channels coming from YOUTUBE_CHANNELS are pre-vetted SA political sources.
  // Every video from them is relevant by definition — bypass keyword gate.
  const isRegisteredChannel = true;

  let gatePassed = 0;
  let newCount = 0;
  let savedCount = 0;

  for (const video of videos) {
    const videoId = video.id.videoId;
    if (!videoId) continue;

    result.videos_seen++;

    if (quota.used >= QUOTA_LIMIT) {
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

    const dedupKey = `youtube:video:${videoId}`;
    let alreadyExists = false;
    try {
      const seen = await redis.get(dedupKey);
      alreadyExists = !!seen;
    } catch { /* proceed if Redis fails */ }
    console.log(`[youtube][${channel.name}] Dedup: ${alreadyExists ? 'DUPLICATE SKIP' : 'NEW — will save'} — ${videoId}`);
    if (alreadyExists) continue;
    newCount++;

    // Decode HTML entities in YouTube titles (e.g. &amp; → &, &#39; → ')
    const cleanTitle = decodeHtmlEntities(video.snippet.title);

    // Step 1: Save video immediately — classification runs as best-effort after
    const url = `https://youtube.com/watch?v=${videoId}`;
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
      entity_mentions: null,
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
    }, { onConflict: 'url_hash' });

    if (insertErr) {
      console.error(`[youtube][${channel.name}] Insert FAILED: ${videoId} — ${insertErr?.message}`);
      continue;
    }

    try { await redis.set(dedupKey, '1', { ex: DEDUP_TTL }); } catch { /* non-fatal */ }
    result.videos_saved++;
    savedCount++;
    console.log(`[youtube][${channel.name}] Saved: ${videoId} "${cleanTitle}"`);

    // Step 2: Best-effort classification — failure does NOT remove the saved row
    const text = `${cleanTitle} ${description.slice(0, 500)}`;
    let entityMentions = classifyArticle(cleanTitle, null, text, entities);
    let classified = entityMentions.length > 0;

    if (classified) {
      try {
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
      } catch (llmErr) {
        console.error(`[youtube] LLM classification failed for ${videoId}:`, llmErr instanceof Error ? llmErr.message : llmErr);
      }

      result.videos_matched++;
      await db.from('articles')
        .update({
          entity_mentions: entityMentions,
          classifier_stage: 'keyword',
          classifier_confidence: 0.3,
          model_used: 'keyword-v1',
        })
        .eq('url_hash', urlHash);
      result.videos_classified++;
    } else {
      result.videos_classification_failed++;
    }

    console.log(`[youtube] Classification result for ${videoId}: ${classified ? 'tagged' : 'skipped (no entity match)'}`);

    // Step 3: Fetch stats + comments (best-effort, after save)
    let stats: VideoStats = {};
    try {
      const detailData = await youtubeGet('videos', {
        part: 'snippet,statistics',
        id: videoId,
      }) as { items?: Array<{ statistics?: VideoStats }> };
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
        result.quota_exceeded = true;
        return;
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
            videoTitle: cleanTitle,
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
    // Satisfy linter: `classified` reassignment is intentional
    void classified;
  }

  console.log(
    `[youtube][${channel.name}] Summary: fetched=${videos.length} gate_passed=${gatePassed} new=${newCount} saved=${savedCount}`
  );
}
