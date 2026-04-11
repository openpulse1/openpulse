import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';

export const maxDuration = 300;

// Aggregates entity_daily_snapshots from sentiment_scores for every (entity_id, day)
// that has a sentiment_scores row but no matching entity_daily_snapshots row.
export async function POST(request: NextRequest) {
  return handle(request);
}

export async function GET(request: NextRequest) {
  return handle(request);
}

async function handle(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Pull all sentiment_scores rows — schema is (entity_id, source, period_start, period_end, avg_sentiment, sample_count)
  const { data: scores } = await db
    .from('sentiment_scores')
    .select('entity_id, period_start, avg_sentiment, sample_count');

  if (!scores || scores.length === 0) {
    return NextResponse.json({ snapshots_created: 0, message: 'No sentiment_scores to aggregate' });
  }

  // Group by (entity_id, date)
  const bucketKey = (e: string, d: string) => `${e}|${d}`;
  const buckets = new Map<string, { entity_id: string; date: string; sum: number; count: number; articles: number }>();

  for (const row of scores) {
    const date = (row.period_start as string).split('T')[0];
    const key = bucketKey(row.entity_id as string, date);
    const avg = Number(row.avg_sentiment);
    const samples = Number(row.sample_count) || 0;
    const b = buckets.get(key);
    if (b) {
      b.sum += avg * samples;
      b.count += samples;
      b.articles += samples;
    } else {
      buckets.set(key, { entity_id: row.entity_id as string, date, sum: avg * samples, count: samples, articles: samples });
    }
  }

  // Fetch existing snapshot (entity_id, snapshot_date) pairs so we can skip them
  const { data: existing } = await db
    .from('entity_daily_snapshots')
    .select('entity_id, snapshot_date');
  const existingSet = new Set((existing ?? []).map((r) => `${r.entity_id}|${r.snapshot_date}`));

  let created = 0;
  let failed = 0;

  for (const b of buckets.values()) {
    if (existingSet.has(`${b.entity_id}|${b.date}`)) continue;

    const avgSentiment = b.count > 0 ? Math.round((b.sum / b.count) * 1000) / 1000 : null;

    const { error } = await db
      .from('entity_daily_snapshots')
      .upsert({
        entity_id: b.entity_id,
        snapshot_date: b.date,
        avg_sentiment: avgSentiment,
        article_count: b.articles,
        active_narrative_count: 0,
      }, { onConflict: 'entity_id,snapshot_date' });

    if (error) { failed++; console.error(`[backfill/snapshots] upsert failed ${b.entity_id} ${b.date}:`, error.message); }
    else created++;
  }

  console.log(`[backfill/snapshots] buckets=${buckets.size} created=${created} failed=${failed}`);

  return NextResponse.json({
    buckets_total: buckets.size,
    snapshots_created: created,
    failed,
  });
}
