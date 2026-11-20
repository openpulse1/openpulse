import { sourceFailureCount } from '@/lib/cron/source-health';
import { failedSources as safeSources } from '@/azure/scheduler/src/lib/failed-sources';
import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { scrapeSource } from '@/lib/scrapers/base-scraper';
import { SCRAPER_CONFIGS as CONFIGS } from '@/lib/scrapers/configs';
import type { ScrapeResult } from '@/types';
import { createServiceClient } from '@/lib/supabase/server';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { acquireCronExecution, completeCronExecution, CRON_JOB_KEYS, type CronExecutionHandle } from '@/lib/cron/execution';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;


export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const start = Date.now();
  const ledger = createServiceClient(boundedFetch(start + 225_000));
  let execution: CronExecutionHandle | undefined;
  try {
    const acquired = await acquireCronExecution(ledger, CRON_JOB_KEYS.ingestScrapers, {
      windowSeconds: 21_600, leaseTtl: '6 minutes', callerTag: 'scrapers',
    });
    if (!acquired.proceed) {
      const exhausted = acquired.skip.reason === 'retry_exhausted';
      return NextResponse.json(exhausted ? { error: 'EXECUTION_RETRY_EXHAUSTED' } : acquired.skip,
        { status: exhausted ? 503 : 200 });
    }
    execution = acquired.handle;
    const deadline = Math.min(start + 200_000,
      Date.parse(acquired.handle.scheduledWindow) + 21_600_000 - 5000);
    const db = createServiceClient(boundedFetch(deadline));

    const settled = await Promise.allSettled(
      CONFIGS.map((config) => scrapeSource(config, db, deadline))
    );

    const results: ScrapeResult[] = settled.map((s, i) => {
      if (s.status === 'fulfilled') {
        return s.value;
      }
      return {
        source: CONFIGS[i].name,
        articles_found: 0,
        articles_matched: 0,
        articles_saved: 0,
        errors: ['SCRAPER_SOURCE_FAILED'],
        duration_ms: 0,
      };
    });

    const sourcesFailed = results.filter((result) => result.errors.length > 0).length;
    // A serviced window is terminal even when a publisher failed. Immediate
    // full-fleet replays would repeat successful source work; health still fails.
    const counts = await Promise.allSettled(results.map(r => sourceFailureCount(ledger, r.source, r.errors.length > 0)));
    const healthWritesFailed = counts.filter(c => c.status === 'rejected').length;
    const hardFailure = settled.some(s => s.status === 'rejected') || counts.some(c => c.status === 'fulfilled' && c.value >= 3)
      || results.some(r => r.errors.some(e => /^SCRAPER_DEADLINE$|^Fetch failed:|^Empty content:|PUBLISHER_DEDUP_LOOKUP_FAILED|failed to load entities|DB (insert )?(error|failed)/i.test(e)));
    const completion = await completeCronExecution(ledger, acquired.handle, true);
    const health = !completion.confirmed || healthWritesFailed ? 'systemic_failure' :
      settled.every(s => s.status === 'rejected') ? 'fleet_failed' : hardFailure ? 'degraded' : sourcesFailed ? 'warning' : 'healthy';
    return NextResponse.json({
      success: health === 'healthy',
      health,
      sources_configured: CONFIGS.length,
      sources_succeeded: CONFIGS.length - sourcesFailed,
      sources_failed: sourcesFailed,
      health_write_failures: healthWritesFailed + Number(!completion.confirmed),
      failedSources: safeSources([...results.flatMap((r,i) => r.errors.map(error => {
          const source = CONFIGS[i].name;
          const candidate = error.replace(/^Failed to fetch listing: /, '');
          return safeSources([{source, code: candidate}])[0] ?? {source, code: 'SCRAPER_SOURCE_FAILED'};
        })),
        ...counts.flatMap((c,i) => c.status === 'rejected' ? [{source: CONFIGS[i].name, code: 'SOURCE_HEALTH_WRITE_FAILED'}] : [])]),
      results,
      total_saved: results.reduce((sum, r) => sum + r.articles_saved, 0),
      total_matched: results.reduce((sum, r) => sum + r.articles_matched, 0),
      duration_ms: Date.now() - start,
    });
  } catch (error) {
    if (execution) await completeCronExecution(ledger, execution, false, 'SCRAPER_RUN_FAILED');
    return publicErrorResponse({ scope: 'scrapers', code: 'SCRAPER_RUN_FAILED', cause: error });
  }
}

export const POST = GET;
