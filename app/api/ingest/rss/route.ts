import { failedSources as safeSources } from '@/azure/scheduler/src/lib/failed-sources';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import {
  fetchFeed, partitionDiscards, persistArticlesBulk, generateUrlHash,
  applyFeedSuccess, applyFeedFailure, applyFeedQuarantine, beginFeedBreakerCycle,
} from '@/lib/ingestion/rss';
import {
  loadEntities, classifyArticleFields, type KeywordClassification,
} from '@/lib/ai/keyword-classifier';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { readRssCatchup, recordRssCoverage } from '@/lib/ingestion/rss-catchup';
import type { Entity, RssFeed, RssItem } from '@/types';
import { publicErrorResponse } from '@/lib/http/public-error';
import {
  assessFleet, classifyFetchError, breakerActionFor, capacityExhausted,
  CIRCUIT_BREAKER_THRESHOLD, INTERNAL_ERROR_CLASSES, type FeedOutcome,
} from '@/lib/ingestion/feed-health';
import {
  runBoundedPool, runBoundedTail, selectEligibleItems, applyRunCeiling,
  findExistingUrlHashes, collectRunHashes, partitionNewItems,
  FEED_CONCURRENCY, RUN_DEADLINE_MS, RUN_RESERVE_MS, LEDGER_RESERVE_MS,
  FEED_CLAIM_MIN_MS, HEALTH_TAIL_CONCURRENCY, createBudgetSignal,
  MAX_ITEMS_PER_FEED, PROBATION_ITEM_CAP, PROBATION_SUCCESSES_REQUIRED,
} from '@/lib/ingestion/rss-run';
import {
  acquireCronExecution,
  completeCronExecution,
  CRON_JOB_KEYS,
  RSS_WINDOW_SECONDS,
  RSS_LEASE_TTL,
} from '@/lib/cron/execution';

const CIRCUIT_BREAKER_RESET_HOURS = 6;
const MAX_RESET_CYCLES = 3;

function feedItemCap(feed: RssFeed): number {
  return feed.lifecycle_state === 'probation' ? PROBATION_ITEM_CAP : MAX_ITEMS_PER_FEED;
}

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  // The clock starts HERE, at handler entry. Starting it after the ledger
  // acquire, the rate-limit round trip and the feed query gave those steps an
  // unbudgeted head start, so the run could overrun maxDuration while every
  // internal deadline still believed it had time left.
  const runStartedAt = Date.now();
  const deadlineAt = runStartedAt + RUN_DEADLINE_MS - RUN_RESERVE_MS;
  const tailDeadlineAt = runStartedAt + RUN_DEADLINE_MS - LEDGER_RESERVE_MS;

  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Durable once-per-window guard. Sits after authentication and BEFORE rate
  // limiting, feed loading and ingestion: a duplicate call in an already-served
  // window must cost nothing, not a Redis round trip and a feed query.
  //
  // The per-IP rate limit below cannot do this job — it is failureMode 'open'
  // and sees Vercel, GitHub and Azure as three unrelated callers.
  const supabase = createServiceClient(boundedFetch(runStartedAt + RUN_DEADLINE_MS + 15_000));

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
    // Serving states only. lifecycle_state is the source of truth; `active`
    // remains as a compatibility column written alongside it.
    .in('lifecycle_state', ['active', 'probation']);

  if (feedsError) {
    await completeCronExecution(supabase, execution, false, 'FEED_LOOKUP_FAILED');
    return publicErrorResponse({
      scope: 'ingest/rss',
      code: 'FEED_LOOKUP_FAILED',
      cause: feedsError,
    });
  }


  const catchup = await readRssCatchup(supabase, execution.scheduledWindow, runStartedAt, deadlineAt);
  const allFeeds = feeds as RssFeed[];

  // --- eligibility -------------------------------------------------------
  // A breaker-blocked feed is not attempted and is not a failure. Separating
  // "configured", "eligible" and "attempted" is what makes zero-work runs
  // describable: the old route reported HTTP 200 with zero feeds and the
  // scheduler called it success for 21 days.
  const eligible: RssFeed[] = [];
  const blocked: RssFeed[] = [];
  const cooldownCandidates: RssFeed[] = [];
  let healthWriteFailures = 0;

  for (const feed of allFeeds) {
    if (feed.error_count < CIRCUIT_BREAKER_THRESHOLD) {
      eligible.push(feed);
      continue;
    }
    const trippedAt = feed.circuit_breaker_tripped_at
      ? new Date(feed.circuit_breaker_tripped_at).getTime()
      : 0;
    const hoursSinceTrip = (runStartedAt - trippedAt) / (1000 * 60 * 60);
    if (trippedAt > 0 && hoursSinceTrip < CIRCUIT_BREAKER_RESET_HOURS) {
      blocked.push(feed);
      continue;
    }
    cooldownCandidates.push(feed);
  }

  // A tripped feed whose cooldown has elapsed does NOT simply become eligible
  // again. The old code let it straight back in with error_count still at the
  // threshold, so the next failure never re-crossed it: reset_cycle_count
  // could not advance past 1 and a genuinely dead source was never retired.
  // The transition is a database decision, taken atomically, and the run only
  // fetches a feed the database actually moved to probation.
  const cooldownBudget = createBudgetSignal(deadlineAt);
  const cooldownPool = await runBoundedPool(
    cooldownCandidates,
    async (feed) => {
      try {
        const moved = await beginFeedBreakerCycle(
          feed.id, supabase, CIRCUIT_BREAKER_THRESHOLD, CIRCUIT_BREAKER_RESET_HOURS,
          cooldownBudget.signal
        );
        return moved.transitioned;
      } catch {
        // Never the raw error: a driver message can carry a connection string.
        console.error('[rss] breaker cycle transition failed');
        healthWriteFailures += 1;
        return false;
      }
    },
    { concurrency: HEALTH_TAIL_CONCURRENCY, deadlineAt, minClaimMs: 0 }
  );

  cooldownBudget.dispose();

  let cooldownsStarted = 0;
  for (const { item, value } of cooldownPool.results) {
    if (value) {
      cooldownsStarted += 1;
      // Mirrors what the RPC just wrote, so this run reads its own transition.
      eligible.push({
        ...item,
        error_count: 0,
        circuit_breaker_tripped_at: null,
        lifecycle_state: 'probation',
      });
    } else {
      blocked.push(item);
    }
  }
  for (const item of cooldownPool.unattempted) blocked.push(item);

  // --- entities, loaded ONCE for the whole run ----------------------------
  // Classification happens in the same write that stores the article, so the
  // keyword set has to be in hand before any feed is persisted. A failure here
  // is never fatal: articles are still stored, they are stored 'unprocessed',
  // the scheduled keyword sweep repairs them, and the run reports the shortfall
  // rather than presenting itself as clean.
  let entities: Entity[] | null = null;
  let entityLoadFailed = false;
  try {
    const loaded = await loadEntities(supabase);
    if (loaded.length === 0) entityLoadFailed = true;
    else entities = loaded;
  } catch {
    // Never the raw error: a driver message can carry a connection string.
    console.error('[rss] entity load failed');
    entityLoadFailed = true;
  }
  const classify: ((item: RssItem) => KeywordClassification) | undefined = entities
    ? (item) => classifyArticleFields(item.title, null, item.content, entities)
    : undefined;

  // --- fetch, bounded by concurrency AND a wall-clock deadline ------------
  const outcomes: FeedOutcome[] = [];
  interface Fetched {
    feed: RssFeed; keep: RssItem[]; fetched: number;
    excludedByAge: number; excludedByFeedCap: number; discarded: number;
  }
  const fetched: Fetched[] = [];

  const pool = await runBoundedPool(
    eligible,
    async (feed) => {
      try {
        const items = await fetchFeed(feed);
        // A probation feed is still being evaluated, so it may not take a full
        // feed's share of the run while it is unproven.
        const sel = selectEligibleItems(items, catchup.active
          ? { now: runStartedAt, lookbackMs: catchup.lookbackMs, maxItems: items.length }
          : { maxItems: feedItemCap(feed) });
        // Deterministic discards are removed BEFORE the global cap, so junk
        // never consumes budget that real articles need.
        const { keep, discarded } = partitionDiscards(sel.eligible);
        fetched.push({
          feed, keep, fetched: items.length,
          excludedByAge: sel.tooOld, excludedByFeedCap: sel.overCap, discarded,
        });
        return { ok: true as const };
      } catch (error) {
        const errorClass = classifyFetchError(error);
        outcomes.push({
          feedId: feed.id, ok: false, errorClass,
          fetched: 0, excludedByAge: 0, excludedByFeedCap: 0, excludedByRunCap: 0,
          processed: 0, itemsSaved: 0, duplicates: 0, discarded: 0, leftUnprocessed: 0,
        });
        return { ok: false as const, errorClass };
      }
    },
    { concurrency: FEED_CONCURRENCY, deadlineAt, minClaimMs: FEED_CLAIM_MIN_MS }
  );

  // --- deduplicate ACROSS the fleet, before any capacity is allocated -----
  // Order matters and is the point of this block. Deduplicating inside each
  // feed's persistence step spent the run ceiling on articles the database
  // already held: a feed returning fifty stored items consumed fifty of the
  // two hundred slots, produced nothing, and pushed the run into
  // CAPACITY_EXHAUSTED for work it never had. Two feeds syndicating one story
  // each claimed a slot for it. Feeds are sorted back into their original
  // order first, so both the collapse and the ceiling are deterministic rather
  // than a function of which worker finished first.
  const order = new Map(allFeeds.map((f, i) => [f.id, i]));
  fetched.sort((a, b) => (order.get(a.feed.id) ?? 0) - (order.get(b.feed.id) ?? 0));

  const hashedPerFeed = fetched.map((f) =>
    f.keep.map((item) => ({ item, urlHash: generateUrlHash(item.url) })));

  // ONE bounded existence query for the whole run, in chunks.
  let existing = new Set<string>();
  let dedupeLookupFailures = 0;
  const dedupeBudget = createBudgetSignal(deadlineAt);
  try {
    existing = await findExistingUrlHashes(
      collectRunHashes(hashedPerFeed), supabase as never, 200, dedupeBudget.signal
    );
  } catch {
    // Never the raw error. Falling through with an empty set is SAFE but not
    // silent: the unique constraint still refuses every duplicate write, so
    // nothing is corrupted, but the run spends its ceiling on articles it
    // already had and can no longer claim to be healthy.
    console.error('[rss] run-level duplicate lookup failed');
    dedupeLookupFailures = 1;
  } finally {
    dedupeBudget.dispose();
  }

  const { fresh, duplicates: knownDuplicates } = partitionNewItems(hashedPerFeed, existing);
  // During catch-up, stored items must not spend a feed's cap again in the next window.
  const perFeedCandidates = catchup.active ? fresh.map((items, i) => {
    const cap = feedItemCap(fetched[i]!.feed);
    fetched[i]!.excludedByFeedCap = Math.max(0, items.length - cap);
    return items.slice(0, cap);
  }) : fresh;
  const { taken } = applyRunCeiling(perFeedCandidates);

  let classified = 0;
  let classificationPending = 0;
  let classificationErrors = 0;

  for (let i = 0; i < fetched.length; i++) {
    const f = fetched[i]!;
    const candidates = perFeedCandidates[i] ?? [];
    const allocated = taken[i] ?? [];
    const items = allocated.map((h) => h.item);
    const excludedByRunCap = candidates.length - allocated.length;
    const alreadyStored = knownDuplicates[i] ?? 0;

    // The deadline covers persistence too. Stopping here is not a feed
    // failure: it is reported as left_unprocessed and touches no breaker.
    if (Date.now() >= deadlineAt) {
      outcomes.push({
        feedId: f.feed.id, ok: true,
        fetched: f.fetched, excludedByAge: f.excludedByAge,
        excludedByFeedCap: f.excludedByFeedCap, excludedByRunCap,
        processed: 0, itemsSaved: 0, duplicates: alreadyStored, discarded: f.discarded,
        leftUnprocessed: items.length,
      });
      continue;
    }

    try {
      // The insert carries the REMAINING budget, so a slow write is cancelled
      // rather than merely abandoned by a caller that stopped waiting.
      const persistBudget = createBudgetSignal(deadlineAt);
      let result;
      try {
        result = await persistArticlesBulk(items, f.feed.id, supabase, {
          // findExisting is deliberately omitted: existence was resolved once
          // for the whole run above. The unique constraint remains the final
          // arbiter for a genuine race, which ignoreDuplicates handles.
          alreadyDiscarded: f.discarded,
          classify,
          signal: persistBudget.signal,
        });
      } finally {
        persistBudget.dispose();
      }
      classified += result.classified;
      classificationPending += result.classificationPending;
      classificationErrors += result.classificationErrors;
      outcomes.push({
        feedId: f.feed.id, ok: true,
        fetched: f.fetched, excludedByAge: f.excludedByAge,
        excludedByFeedCap: f.excludedByFeedCap, excludedByRunCap,
        processed: items.length, itemsSaved: result.saved,
        duplicates: alreadyStored + result.duplicates,
        discarded: result.discarded, leftUnprocessed: 0,
      });
    } catch {
      // A persistence fault is OURS, not the publisher's: classified as an
      // internal class so it can never advance this feed's breaker.
      outcomes.push({
        feedId: f.feed.id, ok: false, errorClass: 'INTERNAL_ERROR',
        fetched: f.fetched, excludedByAge: f.excludedByAge,
        excludedByFeedCap: f.excludedByFeedCap, excludedByRunCap,
        processed: 0, itemsSaved: 0, duplicates: alreadyStored, discarded: f.discarded,
        leftUnprocessed: items.length,
      });
    }
  }

  // --- fleet verdict, computed BEFORE any irreversible feed transition ----
  // Computed twice: once to decide what may be written, and once at the end
  // with the write outcomes folded in, because a run that could not record
  // what it did is not a clean run.
  const writeAssessment = assessFleet({
    configured: allFeeds.length,
    eligible: eligible.length,
    attempted: outcomes.length,
    outcomes,
    unattempted: pool.unattempted.length,
  });

  // A systemic result is our defect, not the fleet's. Applying breaker
  // transitions here is precisely what retired 23 healthy feeds in August.
  //
  // The tail is bounded and abortable: sequential awaits over a 25-feed fleet
  // is exactly the unbounded work that overruns maxDuration after the articles
  // are already safe. Anything not applied is COUNTED, never assumed.
  const tail = await runBoundedTail(
    outcomes,
    async (o, signal) => {
      const action = breakerActionFor(o, writeAssessment);
      if (action === 'reset') {
        await applyFeedSuccess(o.feedId, supabase, PROBATION_SUCCESSES_REQUIRED, signal);
      } else if (action === 'increment') {
        await applyFeedFailure(
          o.feedId, o.errorClass ?? 'INTERNAL_ERROR', supabase,
          CIRCUIT_BREAKER_THRESHOLD, MAX_RESET_CYCLES, signal
        );
      } else if (action === 'quarantine') {
        await applyFeedQuarantine(
          o.feedId, `SSRF rejection during scheduled fetch (${o.errorClass})`, supabase, signal
        );
      }
      // 'none' — systemic verdict, or an internal fault that is ours, not the
      // feed's. Deliberately writes nothing.
    },
    { deadlineAt: tailDeadlineAt, concurrency: HEALTH_TAIL_CONCURRENCY }
  );
  if (tail.failed > 0 || tail.skipped > 0) {
    // Never the raw error: a driver message can carry a connection string.
    console.error('[rss] health transitions incomplete');
  }
  healthWriteFailures += tail.failed + tail.skipped;

  const assessment = assessFleet({
    configured: allFeeds.length,
    eligible: eligible.length,
    attempted: outcomes.length,
    outcomes,
    unattempted: pool.unattempted.length,
    healthWriteFailures,
    // Articles stored without entity_mentions are invisible on the dashboard
    // until the sweep repairs them. That is recoverable, but it is not clean.
    classificationIncomplete: classificationPending + classificationErrors,
    dedupeLookupFailures,
  });

  const sum = (f: (o: FeedOutcome) => number) => outcomes.reduce((n, o) => n + f(o), 0);
  const byId = new Map(eligible.map(feed => [feed.id, feed]));
  const isProbation = (feed?: RssFeed) => feed?.lifecycle_state === 'probation';
  const failures = outcomes.filter(o => !o.ok);
  // Same rule as capacityExhausted in lib/ingestion/feed-health.ts: the per-feed cap trims a feed's
  // older items on every run by design, so only the run-wide cap and unprocessed items lose articles.
  const dropped = outcomes.some(o => o.excludedByRunCap > 0 || o.leftUnprocessed > 0);
  const hasRunIssues = pool.unattempted.length > 0 || dropped || healthWriteFailures > 0 ||
    classificationPending > 0 || classificationErrors > 0 || dedupeLookupFailures > 0;
  // Report trial failures separately. The fleet assessment governs breaker
  // and lifecycle transitions.
  const onlyProbationFailed = !hasRunIssues && failures.length > 0 && failures.every(o =>
    isProbation(byId.get(o.feedId)) &&
    !INTERNAL_ERROR_CLASSES.has(o.errorClass ?? 'INTERNAL_ERROR'));
  const onlyTransient = assessment.code === 'PARTIAL_SUCCESS' && !assessment.systemic.systemic &&
    !hasRunIssues && failures.every(o =>
      breakerActionFor(o, assessment) === 'increment' && (byId.get(o.feedId)?.error_count ?? 3) < 2);
  const reportCapacity = dropped && assessment.health.startsWith('healthy');
  const health = reportCapacity ? 'degraded' : assessment.health;
  const code = reportCapacity ? 'CAPACITY_EXHAUSTED' : assessment.code;
  const summary = {
    catchup_state: catchup.active ? 'incomplete' : catchup.history,
    lookback_hours: catchup.lookbackMs / 3_600_000,
    catchup_lookback_capped: catchup.capped,
    catchup_checkpoint_failures: 0,
    coverage_probation_ignored: blocked.filter(isProbation).length
      + sum(o => isProbation(byId.get(o.feedId)) && (!o.ok || o.excludedByFeedCap > 0) ? 1 : 0),
    timestamp: new Date().toISOString(),
    health: onlyProbationFailed || onlyTransient ? 'warning' : health,
    code: onlyProbationFailed ? 'PROBATION_FEED_FAILED' : code,
    failedSources: safeSources([
      ...failures.map(o => ({source: byId.get(o.feedId)?.name, code: o.errorClass ?? 'INTERNAL_ERROR'})),
      ...outcomes.filter(o => o.excludedByRunCap || o.leftUnprocessed)
        .map(o => ({source: byId.get(o.feedId)?.name, code: 'CAPACITY_EXHAUSTED'})),
      ...pool.unattempted.map(feed => ({source: feed.name, code: 'CAPACITY_EXHAUSTED'})),
    ]),
    feeds_configured: allFeeds.length,
    feeds_eligible: eligible.length,
    feeds_attempted: outcomes.length,
    feeds_succeeded: outcomes.filter((o) => o.ok).length,
    feeds_errored: outcomes.filter((o) => !o.ok).length,
    feeds_blocked: blocked.length,
    feeds_unattempted: pool.unattempted.length,
    feeds_cooldown_started: cooldownsStarted,
    // Original publisher counts, kept separate from what was selected.
    fetched: sum((o) => o.fetched),
    excluded_by_age: sum((o) => o.excludedByAge),
    excluded_by_feed_cap: sum((o) => o.excludedByFeedCap),
    excluded_by_run_cap: sum((o) => o.excludedByRunCap),
    left_unprocessed: sum((o) => o.leftUnprocessed),
    processed: sum((o) => o.processed),
    articles_saved: sum((o) => o.itemsSaved),
    duplicates: sum((o) => o.duplicates),
    discarded: sum((o) => o.discarded),
    // Deterministic keyword classification, applied in the storing write.
    entities_loaded: entities?.length ?? 0,
    classified,
    classification_pending: classificationPending,
    classification_errors: classificationErrors,
    dominant_error_code: assessment.systemic.dominantErrorCode,
    systemic: assessment.systemic.systemic,
    // Capacity and bookkeeping, reported as aggregates so a scheduler can act
    // on them without ever seeing a feed name, URL or article.
    capacity_exhausted: dropped || capacityExhausted({
      unattempted: pool.unattempted.length,
      leftUnprocessed: sum((o) => o.leftUnprocessed),
      excludedByRunCap: sum((o) => o.excludedByRunCap),
    }),
    health_write_failures: healthWriteFailures,
    health_writes_applied: tail.applied,
    // Bare booleans, so a scheduler can alert without parsing a message.
    entity_load_failed: entityLoadFailed,
    // Numeric so a metrics pipeline can sum and alert on it; the boolean is
    // kept alongside for a human reading one response.
    dedupe_lookup_failures: dedupeLookupFailures,
    dedupe_lookup_failed: dedupeLookupFailures > 0,
    duration_ms: Date.now() - runStartedAt,
  };

  // Close the window as SERVICED for every outcome that reached feed
  // processing — including degraded, fleet_failed and systemic_failure.
  //
  // Once the feed loop begins, no response may cause a full-fleet retry: a
  // retry would re-fetch every healthy feed and let one feed's breaker advance
  // more than once in a single scheduled window. Health is reported in the
  // body and in telemetry; the ledger records only that the window was
  // serviced. The next scheduled window is the next attempt.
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

  // Trial feed failures and per-feed caps are excluded from coverage. The
  // fleet verdict still accounts for these failures when reporting health.
  const requireAllItems = catchup.active || summary.health === 'degraded';
  const feedMissed = blocked.some(feed => !isProbation(feed))
    || failures.some(o => !isProbation(byId.get(o.feedId)));
  const feedCapLeftItems = requireAllItems
    && outcomes.some(o => o.excludedByFeedCap > 0 && !isProbation(byId.get(o.feedId)));
  const canCheckpoint = (catchup.active || catchup.history !== 'history_read_failed') && summary.feeds_succeeded > 0
    && !summary.capacity_exhausted && !feedCapLeftItems && !feedMissed && !dedupeLookupFailures;
  if (!canCheckpoint) return NextResponse.json(summary);
  const recorded = await recordRssCoverage(supabase, execution, runStartedAt + RUN_DEADLINE_MS);
  return NextResponse.json({
    ...summary,
    catchup_state: recorded && catchup.active ? 'complete' : summary.catchup_state,
    catchup_checkpoint_failures: recorded ? 0 : 1,
  });
}

export const POST = GET;
