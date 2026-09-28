import { entityJobRoute } from '@/lib/cron/entity-route';
import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';

export const maxDuration = 300;
const run = entityJobRoute({
  job: 'snapshots',
  prepare: async (db, _ledger, window) => {
    let retention: unknown = null;
    if (process.env.AGENT_RETENTION_PURGE_ENABLED === 'true') {
      const { data, error } = await db.rpc('purge_expired_agent_data');
      if (error) throw error;
      retention = data;
    }
    const today = new Date(window).toISOString().slice(0, 10);
    const start = `${today}T00:00:00.000Z`;
    const end = new Date(Date.parse(start) + 86400_000).toISOString();
    const counts = new Map<string, number>();
    // Read today's articles once, with pagination, instead of once per entity.
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await db.from('articles').select('id, entity_mentions')
        .gte('published_at', start).lt('published_at', end).order('id').range(offset, offset + 499);
      if (error) throw error;
      for (const article of data ?? []) {
        const mentions = Array.isArray(article.entity_mentions) ? article.entity_mentions : [];
        const ids = new Set(mentions.map((mention: { entity_id?: string }) => mention?.entity_id).filter(Boolean));
        for (const id of ids) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      if (!data || data.length < 500) break;
    }
    return { metadata: { date: today, retention }, work: async (id) => {
      const { data: scores, error: scoreError } = await db.from('sentiment_scores').select('avg_sentiment')
        .eq('entity_id', id).gte('period_start', start).lt('period_end', end);
      if (scoreError) throw scoreError;
      const average = scores?.length ? scores.reduce((sum, row) => sum + Number(row.avg_sentiment), 0) / scores.length : null;
      const { data: shifts, error: shiftError } = await db.from('narrative_shifts').select('entity_id, narrative_tag')
        .eq('entity_id', id).eq('is_active', true);
      if (shiftError) throw shiftError;
      const { error: snapshotError } = await db.from('entity_daily_snapshots').upsert({
        entity_id: id, snapshot_date: today, avg_sentiment: average === null ? null : Math.round(average * 1000) / 1000,
        article_count: counts.get(id) ?? 0, active_narrative_count: shifts?.length ?? 0,
      }, { onConflict: 'entity_id,snapshot_date' });
      if (snapshotError) throw snapshotError;
      for (const shift of shifts ?? []) {
        if (!shift.narrative_tag) continue;
        const observedAt = new Date().toISOString();
        // Seed new history without resetting an existing first observation or counters.
        const { error: insertError } = await db.from('narrative_history').upsert({
          entity_id: id, narrative_tag: shift.narrative_tag,
          first_seen: observedAt, last_seen: observedAt, total_mentions: 1,
        }, { onConflict: 'entity_id,narrative_tag', ignoreDuplicates: true });
        if (insertError) throw insertError;
        const { error: updateError } = await db.from('narrative_history')
          .update({ last_seen: observedAt }).eq('entity_id', id).eq('narrative_tag', shift.narrative_tag);
        if (updateError) throw updateError;
      }
      return 1;
    } };
  },
});
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return run(request);
}
export const POST = GET;
