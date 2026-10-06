import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { beginFeedBreakerCycle } from '@/lib/ingestion/rss';
import { CIRCUIT_BREAKER_THRESHOLD } from '@/lib/ingestion/feed-health';
import { runBoundedTail, HEALTH_TAIL_CONCURRENCY } from '@/lib/ingestion/rss-run';
import { publicErrorResponse } from '@/lib/http/public-error';
import { SERVING_LIFECYCLE_STATES } from '@/types';

/** An operator asking for a reset is asking for it NOW, so the cooldown is
 *  waived. Everything else about the transition still goes through the
 *  database: this route cannot invent a state the lifecycle would refuse. */
const OPERATOR_COOLDOWN_HOURS = 0;
const ADMIN_DEADLINE_MS = 25_000;

export const maxDuration = 60;

/**
 * Operator breaker reset.
 *
 * The previous implementation ran a blind `update ... set error_count = 0` over
 * every feed with any errors and reported the row count as "reset". That was
 * wrong in three ways at once:
 *
 *   - it zeroed counters on auto-retired, quarantined and manually disabled
 *     feeds, none of which start serving again as a result, while REPORTING
 *     them as reset — a reset that leaves the feed excluded;
 *   - it wrote the breaker fields directly, so it could not advance the
 *     lifecycle and could not be reasoned about alongside the ingest run; and
 *   - it echoed feed names back to the caller.
 *
 * It now transitions serving feeds through the same atomic RPC the ingest run
 * uses, and reports what the database actually did.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();
  const deadlineAt = Date.now() + ADMIN_DEADLINE_MS;

  const { data: feeds, error } = await supabase
    .from('rss_feeds')
    .select('id, lifecycle_state, error_count')
    .gte('error_count', CIRCUIT_BREAKER_THRESHOLD);

  if (error) {
    return publicErrorResponse({
      scope: 'admin/reset-circuit-breakers',
      code: 'FEED_LOOKUP_FAILED',
      cause: error,
    });
  }

  const rows = (feeds ?? []) as Array<{ id: string; lifecycle_state: string }>;
  const serving = rows.filter((f) =>
    (SERVING_LIFECYCLE_STATES as readonly string[]).includes(f.lifecycle_state));
  // Deliberately untouched. A retired or quarantined feed needs a lifecycle
  // decision from a human, not a counter reset, and pretending otherwise is
  // what made the old response misleading.
  const excludedByLifecycle = rows.length - serving.length;

  let transitioned = 0;
  const result = await runBoundedTail(
    serving,
    async (feed, signal) => {
      const moved = await beginFeedBreakerCycle(
        feed.id, supabase, CIRCUIT_BREAKER_THRESHOLD, OPERATOR_COOLDOWN_HOURS, signal
      );
      if (moved.transitioned) transitioned += 1;
    },
    { deadlineAt, concurrency: HEALTH_TAIL_CONCURRENCY }
  );

  // Aggregates only: no feed name, URL or raw error ever leaves this route.
  return NextResponse.json({
    tripped: rows.length,
    eligible_for_reset: serving.length,
    reset: transitioned,
    unchanged: result.applied - transitioned,
    excluded_by_lifecycle: excludedByLifecycle,
    write_failures: result.failed,
    not_attempted: result.skipped,
  });
}
