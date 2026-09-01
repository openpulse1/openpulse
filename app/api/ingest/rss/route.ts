import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { fetchFeed, saveArticle, updateFeedStatus } from '@/lib/ingestion/rss';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import { classifyWithLLM } from '@/lib/ai/classifier';
import type { RssFeed } from '@/types';
import { publicErrorResponse } from '@/lib/http/public-error';
import {
  acquireCronExecution,
  completeCronExecution,
  CRON_JOB_KEYS,
  RSS_WINDOW_SECONDS,
  RSS_LEASE_TTL,
} from '@/lib/cron/execution';

const CIRCUIT_BREAKER_THRESHOLD = 10;
const CIRCUIT_BREAKER_RESET_HOURS = 6;
const MAX_RESET_CYCLES = 3;

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Durable once-per-window guard. Sits after authentication and BEFORE rate
  // limiting, feed loading and ingestion: a duplicate call in an already-served
  // window must cost nothing, not a Redis round trip and a feed query.
  //
  // The per-IP rate limit below cannot do this job — it is failureMode 'open'
  // and sees Vercel, GitHub and Azure as three unrelated callers.
  const supabase = createServiceClient();

  let execution;
  try {
    const acquired = await acquireCronExecution(supabase, CRON_JOB_KEYS.ingestRss, {
      windowSeconds: RSS_WINDOW_SECONDS,
      leaseTtl: RSS_LEASE_TTL,
      callerTag: 'http',
    });
    if (!acquired.proceed) {
      // retry_exhausted is NOT a duplicate. lease_held and already_succeeded
      // both mean "someone else has this window covered" — nothing is wrong and
      // nobody needs to act. retry_exhausted means the window consumed its
      // whole attempt budget and this job did NOT run. Returning 200 for that
      // would report a silent, permanent ingestion gap as normal operation,
      // which is precisely the alert this route owes its operator.
      if (acquired.skip.reason === 'retry_exhausted') {
        return publicErrorResponse({
          scope: 'ingest/rss',
          code: 'EXECUTION_RETRY_EXHAUSTED',
          status: 503,
          extra: { job: acquired.skip.job, scheduled_window: acquired.skip.scheduledWindow },
        });
      }
      // A duplicate IS the expected steady state once several schedulers point
      // here, so it is a 200 with a stable machine-readable reason. A 4xx/5xx
      // would make GitHub Actions and the Azure timer report failures during
      // entirely normal operation and drown real alerts.
      return NextResponse.json(acquired.skip, { status: 200 });
    }
    execution = acquired.handle;
  } catch (err) {
    return publicErrorResponse({
      scope: 'ingest/rss',
      code: 'EXECUTION_GUARD_UNAVAILABLE',
      cause: err,
    });
  }

  const { allowed, resetAt } = await checkRateLimit(
    getClientIp(request),
    'ingest-rss',
    { failureMode: 'open' }
  );
  if (!allowed) {
    // Hand the window back rather than parking it for the lease duration.
    // Completion uncertainty is not escalated on an already-failing path: the
    // caller needs the rate limit as the reason, and burying it under a
    // different code would hide why the run did not happen.
    await completeCronExecution(supabase, execution, false, 'RATE_LIMITED');
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  const { data: feeds, error: feedsError } = await supabase
    .from('rss_feeds')
    .select('*')
    .eq('active', true);

  if (feedsError) {
    await completeCronExecution(supabase, execution, false, 'FEED_LOOKUP_FAILED');
    return publicErrorResponse({
      scope: 'ingest/rss',
      code: 'FEED_LOOKUP_FAILED',
      cause: feedsError,
    });
  }

  const results: Array<{
    feed: string;
    status: 'success' | 'skipped' | 'error';
    articles_found?: number;
    articles_saved?: number;
    reason?: string;
  }> = [];

  for (const feed of feeds as RssFeed[]) {
    // Circuit breaker: skip feeds with too many consecutive errors
    if (feed.error_count >= CIRCUIT_BREAKER_THRESHOLD) {
      // Auto-reset: if tripped_at is older than 6 hours, give the feed another chance
      const trippedAt = feed.circuit_breaker_tripped_at
        ? new Date(feed.circuit_breaker_tripped_at).getTime()
        : 0;
      const hoursSinceTrip = (Date.now() - trippedAt) / (1000 * 60 * 60);

      if (trippedAt > 0 && hoursSinceTrip < CIRCUIT_BREAKER_RESET_HOURS) {
        results.push({
          feed: feed.name,
          status: 'skipped',
          reason: `Circuit breaker: ${feed.error_count} errors, resets in ${Math.ceil(CIRCUIT_BREAKER_RESET_HOURS - hoursSinceTrip)}h`,
        });
        continue;
      }

      // Permanent retirement: a feed that has burned through MAX_RESET_CYCLES
      // full reset cycles without a single successful fetch is dead, not
      // flaky — deactivate it instead of retrying forever.
      const cycleCount = (feed.reset_cycle_count ?? 0) + 1;
      const lastSuccessMs = feed.last_fetched_at ? new Date(feed.last_fetched_at).getTime() : 0;
      const retryWindowMs = MAX_RESET_CYCLES * CIRCUIT_BREAKER_RESET_HOURS * 60 * 60 * 1000;
      const noSuccessInWindow = lastSuccessMs === 0 || Date.now() - lastSuccessMs > retryWindowMs;

      if (cycleCount >= MAX_RESET_CYCLES && noSuccessInWindow) {
        console.log(`[rss] Auto-retiring ${feed.name}: ${cycleCount} circuit-breaker cycles with zero successful fetches`);
        await supabase
          .from('rss_feeds')
          .update({
            active: false,
            reset_cycle_count: cycleCount,
            last_error: `Auto-retired after ${cycleCount} failed circuit-breaker cycles`,
          })
          .eq('id', feed.id);

        results.push({
          feed: feed.name,
          status: 'skipped',
          reason: `Auto-retired after ${cycleCount} failed circuit-breaker cycles`,
        });
        continue;
      }

      // Auto-reset: clear error state and retry
      console.log(`[rss] Auto-resetting circuit breaker for ${feed.name} (tripped ${Math.round(hoursSinceTrip)}h ago, cycle ${cycleCount})`);
      await supabase
        .from('rss_feeds')
        .update({ error_count: 0, last_error: null, circuit_breaker_tripped_at: null, reset_cycle_count: cycleCount })
        .eq('id', feed.id);
      feed.error_count = 0;
    }

    try {
      const items = await fetchFeed(feed);
      let saved = 0;
      let discarded = 0;

      for (const item of items) {
        const result = await saveArticle(item, feed.id, supabase);
        if (result.saved) {
          saved++;
          // Fire-and-forget LLM classification for newly saved articles
          classifyWithLLM(item.title, item.content ?? '').then(async (classification) => {
            if (classification.entities.length > 0 || classification.isRelevant) {
              await supabase
                .from('articles')
                .update({
                  dominant_themes: classification.topics,
                  classifier_stage: 'llm',
                  classifier_confidence: Math.abs(classification.sentiment),
                  model_used: 'llama-3.3-70b-versatile',
                  metadata: { llm_classification: classification },
                })
                .eq('url_hash', result.urlHash);
            }
          }).catch((err) => {
            console.error('[rss] LLM classification failed for', item.title, err);
          });
        } else if (result.reason === 'discarded') {
          discarded++;
        }
      }

      console.log(`[rss] Feed complete: fetched=${items.length} saved=${saved} discarded=${discarded}`);

      await updateFeedStatus(feed.id, true, supabase);

      // A successful fetch proves the feed is alive — clear its cycle count
      if ((feed.reset_cycle_count ?? 0) > 0) {
        await supabase
          .from('rss_feeds')
          .update({ reset_cycle_count: 0 })
          .eq('id', feed.id);
      }

      results.push({
        feed: feed.name,
        status: 'success',
        articles_found: items.length,
        articles_saved: saved,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      await updateFeedStatus(feed.id, false, supabase, message);

      results.push({
        feed: feed.name,
        status: 'error',
        reason: 'FEED_FETCH_FAILED',
      });
    }
  }

  const summary = {
    timestamp: new Date().toISOString(),
    feeds_processed: results.filter((r) => r.status === 'success').length,
    feeds_skipped: results.filter((r) => r.status === 'skipped').length,
    feeds_errored: results.filter((r) => r.status === 'error').length,
    total_articles_saved: results.reduce((sum, r) => sum + (r.articles_saved ?? 0), 0),
    details: results,
  };

  // Close the window. Per-feed failures are recorded in `details` and do not
  // make the pass a failure: the run did its job, and marking it failed would
  // invite a retry that re-fetches every healthy feed.
  const completion = await completeCronExecution(supabase, execution, true);

  if (!completion.confirmed) {
    // The work was done, but the ledger does not know it. Either this worker's
    // lease expired and another took the window over (reason 'not_owner'), or
    // the ledger is unreachable (reason 'rpc_error'). Both mean the window will
    // be re-run by someone, so the articles just ingested may be ingested
    // again. Reporting 200 here would assert a clean once-per-window run that
    // did not happen.
    return publicErrorResponse({
      scope: 'ingest/rss',
      code: 'EXECUTION_COMPLETION_UNCERTAIN',
      status: 500,
      extra: {
        completion_reason: completion.reason,
        completion_attempts: completion.attempts,
        // The pass itself succeeded; say so, so an operator can tell an
        // ingestion failure from a bookkeeping failure at a glance.
        ingestion: summary,
      },
    });
  }

  return NextResponse.json(summary);
}

export const POST = GET;
