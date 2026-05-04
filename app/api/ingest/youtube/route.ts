import { NextRequest, NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { YOUTUBE_CHANNELS } from '@/lib/youtube/channels';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import { processChannel, type ChannelIngestResult, type IngestResult } from '@/lib/youtube/process-channel';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startTime = Date.now();
  const searchParams = request.nextUrl.searchParams;
  const shardParam = searchParams.get('shard');
  const shardsParam = searchParams.get('shards');
  const shard = shardParam === null ? 0 : Number(shardParam);
  const shards = shardsParam === null ? 1 : Number(shardsParam);

  if (
    !Number.isInteger(shards) ||
    shards < 1 ||
    shards > 10 ||
    !Number.isInteger(shard) ||
    shard < 0 ||
    shard >= shards
  ) {
    return NextResponse.json({
      success: false,
      error: 'INVALID_SHARD_PARAMS',
    }, { status: 400 });
  }

  const selectedChannels = YOUTUBE_CHANNELS.filter((_, index) => index % shards === shard);

  if (!process.env.YOUTUBE_API_KEY) {
    return NextResponse.json({
      success: false,
      error: 'YOUTUBE_API_KEY_MISSING',
      shard,
      shards,
      channels_total: YOUTUBE_CHANNELS.length,
      channels_selected: selectedChannels.length,
      channels_processed: 0,
      channels_failed: 0,
      videos_fetched: 0,
      videos_saved: 0,
      duplicates_skipped: 0,
      insert_failed: 0,
      quota_exceeded: false,
      channel_results: [],
      duration_ms: Date.now() - startTime,
    }, { status: 500 });
  }

  const db = createServiceClient();
  const redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  });

  const entities = await loadEntities(db);
  const quota = { used: 0 };

  const result = {
    success: false as boolean,
    shard,
    shards,
    channels_total: YOUTUBE_CHANNELS.length,
    channels_selected: selectedChannels.length,
    channels_attempted: selectedChannels.length,
    channels_processed: 0,
    channels_failed: 0,
    channels_resolved: 0,
    failed_channels: [] as string[],
    videos_fetched: 0,
    videos_seen: 0,
    videos_matched: 0,
    videos_saved: 0,
    videos_classified: 0,
    videos_classification_failed: 0,
    duplicates_skipped: 0,
    insert_failed: 0,
    comments_saved: 0,
    quota_used_estimate: 0,
    quota_exceeded: false,
    channel_results: [] as ChannelIngestResult[],
    duration_ms: 0,
  } satisfies IngestResult;

  // Process channels in parallel batches of 5 to cut wall-clock time.
  const BATCH_SIZE = 5;
  for (let i = 0; i < selectedChannels.length; i += BATCH_SIZE) {
    if (result.quota_exceeded) break;
    const batch = selectedChannels.slice(i, i + BATCH_SIZE);
    const channelResults = await Promise.all(
      batch.map((channel) =>
        processChannel(channel, entities, redis, db, quota, result).catch((err) => {
          console.error(`[youtube] Channel ${channel.name} failed:`, err instanceof Error ? err.message : err);
          return {
            channel_handle: channel.handle,
            channel_name: channel.name,
            channel_id: null,
            videos_fetched: 0,
            videos_saved: 0,
            duplicates_skipped: 0,
            insert_failed: 0,
            failed_reason: err instanceof Error ? err.message : 'Unknown channel failure',
            quota_exceeded: false,
            insert_errors: [],
          } satisfies ChannelIngestResult;
        })
      )
    );

    for (const channelResult of channelResults) {
      result.channel_results.push(channelResult);
      if (channelResult.failed_reason) {
        result.channels_failed++;
        result.failed_channels.push(channelResult.channel_handle);
      } else {
        result.channels_processed++;
      }
    }
  }

  result.quota_used_estimate = quota.used;
  result.duration_ms = Date.now() - startTime;
  result.success = (
    result.channels_processed > 0 &&
    result.channels_failed < result.channels_selected &&
    !result.quota_exceeded &&
    !(result.videos_saved === 0 && result.insert_failed > 0)
  );

  const status = result.quota_exceeded ? 429 : 200;
  return NextResponse.json(result, { status });
}

export const POST = GET;
