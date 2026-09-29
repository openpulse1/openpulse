import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { updateBaseline, detectShifts, loadNarrativeArticles } from '@/lib/ai/narrative-shift';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';
import { acquireCronExecution, completeCronExecution, CRON_JOB_KEYS } from '@/lib/cron/execution';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { runResumableEntities } from '@/lib/cron/resumable-entities';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const started = Date.now();
  const azure = process.env.OPENPULSE_AZURE_BACKEND === 'true';
  const ledger = createServiceClient(boundedFetch(started + (azure ? 225_000 : 280_000)));
  try {
    const acquired = await acquireCronExecution(ledger, CRON_JOB_KEYS.narrative, {
      windowSeconds: 7200, leaseTtl: '6 minutes', callerTag: 'narrative-route',
    });
    if (!acquired.proceed) {
      const exhausted = acquired.skip.reason === 'retry_exhausted';
      return NextResponse.json(exhausted ? { error: 'EXECUTION_RETRY_EXHAUSTED' } : acquired.skip,
        { status: exhausted ? 503 : 200 });
    }
    try {
      const windowEnd = Date.parse(acquired.handle.scheduledWindow) + 7_200_000;
      const db = createServiceClient(boundedFetch(Math.min(started + (azure ? 210_000 : 240_000), windowEnd - 5_000)));
      const entities: { id: string }[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await db.from('entities').select('id').eq('active', true)
          .order('id').range(offset, offset + 499);
        if (error) throw error;
        entities.push(...(data ?? []));
        if (!data || data.length < 500) break;
      }
      const snapshot = { rows: await loadNarrativeArticles(db, started), now: started };
      const summary = await runResumableEntities({
        entities, ledger, deadline: started + (azure ? 200_000 : 220_000), window: acquired.handle.scheduledWindow,
        work: async (id) => {
          await updateBaseline(id, db);
          return (await detectShifts(id, db, snapshot)).length;
        },
      });
      const success = summary.entities_remaining === 0;
      const completion = await completeCronExecution(ledger, acquired.handle, success, 'INCOMPLETE');
      const healthy = success && completion.confirmed;
      const result = { ...summary, shifts_detected: summary.work_items,
        health: healthy ? 'healthy' : 'degraded', duration_ms: Date.now() - started };
      console.log(JSON.stringify({ event: 'narrative_run', ...result }));
      return NextResponse.json(result, { status: healthy ? 200 : 503 });
    } catch (error) {
      await completeCronExecution(ledger, acquired.handle, false, 'NARRATIVE_FAILED');
      throw error;
    }
  } catch (error) {
    return publicErrorResponse({ scope: 'narrative/detect', code: 'NARRATIVE_RUN_FAILED', cause: error });
  }
}

export const POST = GET;
