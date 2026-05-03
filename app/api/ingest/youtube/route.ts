import { NextRequest, NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { YOUTUBE_CHANNELS } from '@/lib/youtube/channels';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import { processChannel, type IngestResult } from '@/lib/youtube/process-channel';

export const maxDuration = 300;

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
    videos_classified: 0,
    videos_classification_failed: 0,
    comments_saved: 0,
    quota_used_estimate: 0,
    quota_exceeded: false,
    duration_ms: 0,
  };

  // Process channels in parallel batches of 5 to cut wall-clock time.
  const BATCH_SIZE = 5;
  for (let i = 0; i < YOUTUBE_CHANNELS.length; i += BATCH_SIZE) {
    if (result.quota_exceeded) break;
    const batch = YOUTUBE_CHANNELS.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map((channel) =>
        processChannel(channel, entities, redis, db, quota, result).catch((err) => {
          console.error(`[youtube] Channel ${channel.name} failed:`, err instanceof Error ? err.message : err);
          result.channels_failed.push(channel.handle);
        })
      )
    );
  }

  result.quota_used_estimate = quota.used;
  result.duration_ms = Date.now() - startTime;

  return NextResponse.json(result);
}

export const POST = GET;
