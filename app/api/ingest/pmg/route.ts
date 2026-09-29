import { CRON_JOB_KEYS } from '@/lib/cron/execution';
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

  return scheduledWork(CRON_JOB_KEYS.pmg, 86400, async (supabase, deadline) => {

  const results: PmgIngestResult[] = [];
  const errors: Array<{ content_type: string; error: string }> = [];

  for (const contentType of PMG_CONTENT_TYPES) {
    try {
      const result = await ingestPmgContentType(contentType, supabase, 3, deadline);
      results.push(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[pmg] Ingestion failed for ${contentType}:`, message);
      errors.push({ content_type: contentType, error: 'INGEST_FAILED' });
    }
  }

  const summary = {
    health: errors.length > 0 ? 'degraded' : 'healthy',
    timestamp: new Date().toISOString(),
    content_types_processed: results.length,
    content_types_errored: errors.length,
    total_items_upserted: results.reduce((sum, r) => sum + r.items_upserted, 0),
    total_items_skipped_premium: results.reduce((sum, r) => sum + r.items_skipped_premium, 0),
    details: results,
    errors,
  };

  // Total failure (every content type errored) must surface as a failed cron
  // run; partial success still returns 200.
  const status = results.length === 0 && errors.length > 0 ? 500 : 200;

  return NextResponse.json(summary, { status });
  });
}

export const POST = GET;
