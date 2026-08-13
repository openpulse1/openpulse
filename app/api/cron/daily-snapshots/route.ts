import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Scheduled retention deletes expired client data irreversibly, so it stays
  // inert until the server-only flag is set deliberately. Deploying this route
  // therefore cannot begin deleting on its own. Once enabled it runs ahead of
  // any snapshot work and fails closed, so a retention error stops the job
  // rather than letting it continue against unpurged data.
  let retention: unknown = null;

  if (process.env.AGENT_RETENTION_PURGE_ENABLED === 'true') {
    const { data, error } = await db.rpc('purge_expired_agent_data');
    if (error) {
      console.error('[SNAPSHOTS] Agent-data retention failed', {
        code: error.code ?? 'unknown',
      });
      return NextResponse.json({ error: 'Retention failed' }, { status: 500 });
    }
    retention = data;
  }

  const today = new Date().toISOString().split('T')[0];
  const todayStart = new Date(`${today}T00:00:00Z`).toISOString();
  const todayEnd = new Date(`${today}T23:59:59Z`).toISOString();

  // Load all active entities
  const { data: entities } = await db
    .from('entities')
    .select('id, name')
    .eq('active', true);

  if (!entities || entities.length === 0) {
    return NextResponse.json({ message: 'No active entities', snapshots: 0, retention });
  }

  console.log(`[SNAPSHOTS] Processing ${entities.length} entities for ${today}`);

  let snapshotsCreated = 0;
  let narrativesUpdated = 0;

  for (const entity of entities) {
    // Count articles mentioning this entity today
    const { data: articles } = await db
      .from('articles')
      .select('entity_mentions')
      .gte('published_at', todayStart)
      .lte('published_at', todayEnd);

    const articleCount = (articles ?? []).filter((a) => {
      const mentions = a.entity_mentions as Array<{ entity_id: string }> | null;
      return mentions?.some((m) => m.entity_id === entity.id);
    }).length;

    // Get average sentiment from sentiment_scores for today
    const { data: scores } = await db
      .from('sentiment_scores')
      .select('avg_sentiment')
      .eq('entity_id', entity.id)
      .gte('period_start', todayStart)
      .lte('period_end', todayEnd);

    const avgSentiment = scores && scores.length > 0
      ? scores.reduce((sum, s) => sum + Number(s.avg_sentiment), 0) / scores.length
      : null;

    // Count active narrative shifts
    const { count: activeNarratives } = await db
      .from('narrative_shifts')
      .select('id', { count: 'exact', head: true })
      .eq('entity_id', entity.id)
      .eq('is_active', true);

    // Upsert daily snapshot
    const { error: snapshotErr } = await db
      .from('entity_daily_snapshots')
      .upsert({
        entity_id: entity.id,
        snapshot_date: today,
        avg_sentiment: avgSentiment !== null ? Math.round(avgSentiment * 1000) / 1000 : null,
        article_count: articleCount,
        active_narrative_count: activeNarratives ?? 0,
      }, { onConflict: 'entity_id,snapshot_date' });

    if (!snapshotErr) snapshotsCreated++;

    // Update narrative_history for active shifts
    const { data: activeShifts } = await db
      .from('narrative_shifts')
      .select('entity_id, narrative_tag, magnitude')
      .eq('entity_id', entity.id)
      .eq('is_active', true);

    for (const shift of activeShifts ?? []) {
      if (!shift.narrative_tag) continue;

      const { error: histErr } = await db
        .from('narrative_history')
        .upsert({
          entity_id: shift.entity_id,
          narrative_tag: shift.narrative_tag,
          last_seen: new Date().toISOString(),
          total_mentions: 1,
          peak_magnitude: shift.magnitude,
        }, { onConflict: 'entity_id,narrative_tag' });

      if (!histErr) {
        // Update last_seen timestamp
        await db.from('narrative_history')
          .update({ last_seen: new Date().toISOString() })
          .eq('entity_id', shift.entity_id)
          .eq('narrative_tag', shift.narrative_tag);
        narrativesUpdated++;
      }
    }
  }

  console.log(`[SNAPSHOTS] Wrote ${snapshotsCreated} snapshot rows, updated ${narrativesUpdated} narratives`);

  return NextResponse.json({
    date: today,
    entities_processed: entities.length,
    snapshots_created: snapshotsCreated,
    narratives_updated: narrativesUpdated,
    retention,
  });
}

export const POST = GET;
