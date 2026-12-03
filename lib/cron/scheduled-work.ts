import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { publicErrorResponse } from '@/lib/http/public-error';
import { boundedFetch } from './bounded-fetch';
import { acquireCronExecution, completeCronExecution, type CronJobKey } from './execution';

/** Called only after route authorization. A serviced partial pass is not replayed. */
export async function scheduledWork(job: CronJobKey, windowSeconds: number,
  work: (db: SupabaseClient, deadline: number, ledger: SupabaseClient) => Promise<Response>,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const start = Date.now();
  const ledger = createServiceClient(boundedFetch(start + 225_000, fetchImpl));
  try {
    const acquired = await acquireCronExecution(ledger, job, {
      windowSeconds, leaseTtl: '4 minutes', callerTag: job,
    });
    if (!acquired.proceed) {
      const exhausted = acquired.skip.reason === 'retry_exhausted';
      return NextResponse.json(exhausted ? { error: 'EXECUTION_RETRY_EXHAUSTED' } : acquired.skip,
        { status: exhausted ? 503 : 200 });
    }
    try {
      const deadline = Math.min(start + 200_000, Date.parse(acquired.handle.scheduledWindow) + windowSeconds * 1000 - 5000);
      if (deadline <= Date.now()) throw new Error('JOB_WINDOW_CLOSED');
      // Child claims must retain the completion allowance after data work stops.
      const response = await work(createServiceClient(boundedFetch(deadline, fetchImpl)), deadline, ledger);
      const body = await response.clone().json() as Record<string, unknown>;
      const serviced = response.status === 200 && ['healthy', 'healthy_no_items', 'warning', 'degraded'].includes(String(body.health));
      const completion = await completeCronExecution(ledger, acquired.handle, serviced, 'WORKLOAD_FAILED');
      if (!completion.confirmed) {
        return NextResponse.json({ health: 'systemic_failure', error: 'EXECUTION_COMPLETION_UNCERTAIN' }, { status: 503 });
      }
      return response;
    } catch (error) {
      await completeCronExecution(ledger, acquired.handle, false, 'WORKLOAD_FAILED');
      throw error;
    }
  } catch (error) {
    return publicErrorResponse({ scope: job, code: 'WORKLOAD_FAILED', cause: error });
  }
}
