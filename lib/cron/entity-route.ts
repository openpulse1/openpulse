import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { publicErrorResponse } from '@/lib/http/public-error';
import { acquireCronExecution, completeCronExecution, CRON_JOB_KEYS } from './execution';
import { boundedFetch } from './bounded-fetch';
import { runResumableEntities } from './resumable-entities';

export function entityJobRoute(options: {
  job: 'alerts' | 'snapshots';
  prepare: (db: SupabaseClient, ledger: SupabaseClient, window: string, deadline: number) => Promise<{
    work: (id: string) => Promise<number>;
    metadata?: Record<string, unknown>;
  }>;
}) {
  return async (request: NextRequest) => {
    if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const started = Date.now();
    const windowSeconds = options.job === 'snapshots' ? 86400 : 7200;
    const azure = process.env.OPENPULSE_AZURE_BACKEND === 'true';
    const ledger = createServiceClient(boundedFetch(started + (azure ? 225_000 : 280_000)));
    try {
      const acquired = await acquireCronExecution(ledger, CRON_JOB_KEYS[options.job], {
        windowSeconds, leaseTtl: '6 minutes', callerTag: options.job,
      });
      if (!acquired.proceed) {
        const exhausted = acquired.skip.reason === 'retry_exhausted';
        return NextResponse.json(exhausted ? { error: 'EXECUTION_RETRY_EXHAUSTED' } : acquired.skip,
          { status: exhausted ? 503 : 200 });
      }
      try {
        const windowEnd = Date.parse(acquired.handle.scheduledWindow) + windowSeconds * 1000;
        const db = createServiceClient(boundedFetch(Math.min(started + (azure ? 210_000 : 240_000), windowEnd - 5000)));
        const deadline = Math.min(started + (azure ? 200_000 : 220_000), windowEnd - 30_000);
        const prepared = await options.prepare(db, ledger, acquired.handle.scheduledWindow, deadline);
        const entities: { id: string }[] = [];
        for (let offset = 0; ; offset += 500) {
          const { data, error } = await db.from('entities').select('id').eq('active', true).order('id').range(offset, offset + 499);
          if (error) throw error;
          entities.push(...(data ?? []));
          if (!data || data.length < 500) break;
        }
        const result = await runResumableEntities({ entities, ledger, deadline: started + (azure ? 200_000 : 220_000),
          window: acquired.handle.scheduledWindow, work: prepared.work, job: options.job, windowSeconds });
        const completion = await completeCronExecution(ledger, acquired.handle, result.entities_remaining === 0, 'INCOMPLETE');
        const success = result.entities_remaining === 0 && completion.confirmed;
        const body = { ...prepared.metadata, ...result,
          ...(options.job === 'snapshots' ? { snapshots_created: result.work_items } : { alerts_triggered: result.work_items }),
          health: success ? 'healthy' : 'degraded', duration_ms: Date.now() - started };
        console.log(JSON.stringify({ event: `${options.job}_run`, ...body }));
        return NextResponse.json(body, { status: success ? 200 : 503 });
      } catch (error) {
        await completeCronExecution(ledger, acquired.handle, false, 'JOB_FAILED');
        throw error;
      }
    } catch (error) {
      return publicErrorResponse({ scope: options.job, code: 'JOB_RUN_FAILED', cause: error });
    }
  };
}
