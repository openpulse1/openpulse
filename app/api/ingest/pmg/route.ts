import { CRON_JOB_KEYS, withCronExecution } from '@/lib/cron/execution';
import { NextRequest, NextResponse } from 'next/server';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import { PMG_CONTENT_TYPES, ingestPmgContentType } from '@/lib/ingestion/pmg';
import type { PmgIngestResult } from '@/lib/ingestion/pmg';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, resetAt } = await checkRateLimit(
    getClientIp(request),
    'ingest-pmg',
    { failureMode: 'open' }
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  return scheduledWork(CRON_JOB_KEYS.pmg, 86400, async (supabase, deadline, ledger) => {

  const results: PmgIngestResult[] = [];
  const errors: Array<{ content_type: string; error: string }> = [];
  let previouslyCompleted = 0;

  async function processType(contentType: typeof PMG_CONTENT_TYPES[number]) {
    try {
      const entry = await withCronExecution(ledger, `pmg:${contentType}`, {
        windowSeconds: 86400, leaseTtl: '4 minutes', callerTag: 'pmg-type',
      }, () => ingestPmgContentType(contentType, supabase, 3, deadline));
      if (!entry.ran) {
        if (entry.skip.reason !== 'already_succeeded') throw new Error('PMG_TYPE_NOT_COMPLETED');
        previouslyCompleted++;
      } else {
        if (!entry.completion.confirmed) throw new Error('PMG_TYPE_COMPLETION_UNCERTAIN');
        results.push(entry.result);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[pmg] Ingestion failed for ${contentType}:`, message);
      errors.push({ content_type: contentType, error: 'INGEST_FAILED' });
    }
  }
  // Keep database load bounded while allowing independent source types to make progress.
  for (let offset = 0; offset < PMG_CONTENT_TYPES.length; offset += 2) {
    await Promise.all(PMG_CONTENT_TYPES.slice(offset, offset + 2).map(processType));
  }

  const summary = {
    health: errors.length > 0 ? 'degraded' : 'healthy',
    timestamp: new Date().toISOString(),
    content_types_processed: results.length,
    content_types_previously_completed: previouslyCompleted,
    content_types_errored: errors.length,
    total_items_upserted: results.reduce((sum, r) => sum + r.items_upserted, 0),
    total_items_skipped_premium: results.reduce((sum, r) => sum + r.items_skipped_premium, 0),
    details: results,
    errors,
  };

  // Successful types retain their own completion. A retry runs only unfinished types.
  const status = errors.length > 0 ? 503 : 200;

  return NextResponse.json(summary, { status });
  });
}

export const POST = GET;
