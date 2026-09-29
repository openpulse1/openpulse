/**
 * Capacity control for a single RSS ingestion run.
 *
 * The route declares maxDuration = 300s and the execution ledger holds a
 * 6-minute lease, but feeds were processed sequentially with a 30s per-hop
 * timeout and up to 5 redirects — a worst case of 180s PER FEED. Three feeds
 * could exceed the route limit; a 25-feed fleet was never survivable.
 *
 * Bounded concurrency alone does not fix that (25 feeds at 4 wide is still
 * 210s of worst case). The binding control is a wall-clock deadline, with
 * concurrency underneath it as throughput. Feeds not reached are reported
 * separately and are NEVER penalised: running out of time is not a feed's
 * fault, and counting it as one is how a fleet gets retired.
 */

export const FEED_CONCURRENCY = 4;
/** Below maxDuration = 300s, leaving room to persist health and close the
 *  ledger. Also well inside the 360s lease. */
// Native Azure HTTP execution must close before the 230-second front-end limit.
export const RUN_DEADLINE_MS = process.env.OPENPULSE_AZURE_BACKEND === 'true' ? 210_000 : 240_000;
/** Reserved after the pool stops, for health persistence + ledger completion. */
export const RUN_RESERVE_MS = 20_000;
/** Reserved inside RUN_RESERVE_MS for closing the execution ledger, after the
 *  lifecycle write tail has had its turn. The ledger MUST get a budget of its
 *  own: a window that was serviced but never recorded is re-run by the next
 *  scheduler, which re-fetches the whole fleet. */
export const LEDGER_RESERVE_MS = 5_000;
/** Lifecycle/health writes run concurrently and bounded. Sequential awaits over
 *  a 25-feed fleet is an unbounded tail hanging off the end of the run. */
export const HEALTH_TAIL_CONCURRENCY = 4;
/** Total budget for one feed across all redirect hops. */
export const FEED_TOTAL_TIMEOUT_MS = 10_000;
export const FEED_MAX_REDIRECTS = 2;
export const RSS_MAX_BYTES = 5 * 1024 * 1024;
/** A feed must be able to finish within the remaining budget before we claim it. */
export const FEED_CLAIM_MIN_MS = FEED_TOTAL_TIMEOUT_MS + 2_000;

export const MAX_ITEMS_PER_FEED = 50;
/** A probation feed has NOT proven itself. It is fetched, but it may not take
 *  a full feed's worth of the run's budget while it is still being evaluated:
 *  a source that returns junk should cost the fleet as little as possible. */
export const PROBATION_ITEM_CAP = 10;
/** Consecutive successful scheduled fetches required to leave probation. One
 *  good response is not recovery — a publisher can serve one valid feed and
 *  resume failing, and promotion restores full item volume immediately. */
export const PROBATION_SUCCESSES_REQUIRED = 2;
export const ITEM_LOOKBACK_MS = 48 * 60 * 60 * 1000;
export const MAX_ITEMS_PER_RUN = 200;

/** Deterministic keyword classification is applied INLINE, in the same insert
 *  that stores the article, so there is nothing to launch and nothing to lose.
 *  The fire-and-forget LLM launch this replaces had no durability at all: a
 *  call that never settled vanished with no record that it had been made. */

/**
 * Cancellation, not merely accounting.
 *
 * A `Promise.race` against a timer is NOT cancellation: the losing request
 * keeps running, keeps its socket, and still lands its write. What actually
 * cancels a Supabase call is an AbortSignal — postgrest-js passes it straight
 * to `fetch`, so aborting tears down the HTTP request itself.
 *
 * These two helpers are the whole mechanism: one produces a signal that fires
 * when the remaining budget runs out, the other attaches it to a builder.
 */
export interface BudgetSignal {
  signal: AbortSignal;
  /** Clears the timer. Always call it, or a run leaves timers behind. */
  dispose: () => void;
}

export function createBudgetSignal(
  deadlineAt: number,
  now: () => number = Date.now
): BudgetSignal {
  const controller = new AbortController();
  const remaining = deadlineAt - now();
  if (remaining <= 0) {
    controller.abort(new Error('BUDGET_EXHAUSTED'));
    return { signal: controller.signal, dispose: () => {} };
  }
  const timer = setTimeout(() => controller.abort(new Error('BUDGET_EXHAUSTED')), remaining);
  // Never hold the process open for a budget timer.
  (timer as unknown as { unref?: () => void }).unref?.();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

/** Attaches an abort signal to a PostgREST builder when one is available.
 *  postgrest-js exposes `.abortSignal(signal)` on every filter/transform
 *  builder and hands it to fetch, which is the client's supported mechanism. */
export function withAbortSignal<T>(builder: T, signal?: AbortSignal): T {
  if (!signal) return builder;
  const b = builder as T & { abortSignal?: (s: AbortSignal) => T };
  return typeof b.abortSignal === 'function' ? b.abortSignal(signal) : builder;
}

export interface DatedItem { published_at: string | null }

export interface ItemSelection<T> {
  eligible: T[];
  tooOld: number;
  overCap: number;
}

/**
 * Newest-first, inside the lookback window, capped per feed.
 * Older and over-cap items are NOT errors — a healthy archive is not a fault,
 * and a first activation must not ingest years of history.
 */
export function selectEligibleItems<T extends DatedItem>(
  items: T[],
  opts: { now?: number; lookbackMs?: number; maxItems?: number } = {}
): ItemSelection<T> {
  const now = opts.now ?? Date.now();
  const lookbackMs = opts.lookbackMs ?? ITEM_LOOKBACK_MS;
  const maxItems = opts.maxItems ?? MAX_ITEMS_PER_FEED;
  const cutoff = now - lookbackMs;

  const withTime = items.map((item) => {
    const t = item.published_at ? Date.parse(item.published_at) : NaN;
    return { item, t: Number.isNaN(t) ? null : t };
  });

  // An item with no parseable date is kept: publishers omit dates, and
  // discarding them would silently lose real articles.
  const fresh = withTime.filter((w) => w.t === null || w.t >= cutoff);
  const tooOld = withTime.length - fresh.length;

  fresh.sort((a, b) => (b.t ?? 0) - (a.t ?? 0));
  const eligible = fresh.slice(0, maxItems).map((w) => w.item);
  return { eligible, tooOld, overCap: Math.max(0, fresh.length - eligible.length) };
}

/**
 * Applies the global per-run ceiling FAIRLY across feeds.
 *
 * The previous allocation walked feeds in order and gave each one everything
 * it asked for until the budget ran out. A single high-volume feed — very
 * often one whose items are all duplicates already in the database — could
 * therefore consume the entire run ceiling and starve every feed behind it,
 * indefinitely, because it starts from the same position every run.
 *
 * Round-robin removes that: each feed contributes its newest item, then its
 * second, and so on. Feed order still decides who wins the final partial
 * round, so allocation stays deterministic for a given input — it is never a
 * function of which worker happened to finish first.
 */
export function applyRunCeiling<T>(perFeed: T[][], max = MAX_ITEMS_PER_RUN): { taken: T[][]; dropped: number } {
  const taken: T[][] = perFeed.map(() => []);
  let budget = Math.max(0, max);
  let offered = 0;
  for (const items of perFeed) offered += items.length;

  let round = 0;
  let progressed = true;
  while (budget > 0 && progressed) {
    progressed = false;
    for (let i = 0; i < perFeed.length && budget > 0; i++) {
      const item = perFeed[i]![round];
      if (item === undefined) continue;
      taken[i]!.push(item);
      budget -= 1;
      progressed = true;
    }
    round += 1;
  }

  let kept = 0;
  for (const items of taken) kept += items.length;
  return { taken, dropped: offered - kept };
}

export interface PoolResult<T, R> {
  results: Array<{ item: T; value: R }>;
  unattempted: T[];
}

/**
 * Bounded worker pool with a wall-clock deadline.
 *
 * A worker refuses to claim new work when too little budget remains for that
 * work to finish, rather than starting something the deadline will kill
 * mid-flight. Unclaimed items are returned untouched so the caller can report
 * them as unattempted instead of failed.
 */
export async function runBoundedPool<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  opts: {
    concurrency?: number;
    deadlineAt: number;
    minClaimMs?: number;
    now?: () => number;
  }
): Promise<PoolResult<T, R>> {
  const concurrency = Math.max(1, opts.concurrency ?? FEED_CONCURRENCY);
  const minClaimMs = opts.minClaimMs ?? FEED_CLAIM_MIN_MS;
  const now = opts.now ?? Date.now;

  const queue = [...items];
  const results: Array<{ item: T; value: R }> = [];
  const unattempted: T[] = [];

  async function drain(): Promise<void> {
    for (;;) {
      if (queue.length === 0) return;
      if (opts.deadlineAt - now() < minClaimMs) {
        // Out of budget: hand everything back unclaimed.
        while (queue.length > 0) unattempted.push(queue.shift()!);
        return;
      }
      const item = queue.shift()!;
      const value = await worker(item);
      results.push({ item, value });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, () => drain()));
  return { results, unattempted };
}

/** Chunked duplicate lookup. Replaces one SELECT per item with one query per
 *  chunk; a 50-item feed went from 50 round trips to 1. */
type HashQuery = PromiseLike<{ data: Array<{ url_hash: string }> | null; error: unknown }>
  & { abortSignal?: (s: AbortSignal) => HashQuery };

export async function findExistingUrlHashes(
  urlHashes: string[],
  supabase: { from: (t: string) => { select: (c: string) => { in: (c: string, v: string[]) => HashQuery } } },
  chunkSize = 200,
  signal?: AbortSignal
): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < urlHashes.length; i += chunkSize) {
    const chunk = urlHashes.slice(i, i + chunkSize);
    if (chunk.length === 0) continue;
    // Each chunk carries the REMAINING budget, so a lookup cannot outlive the
    // run that needs its answer.
    const query = supabase.from('articles').select('url_hash').in('url_hash', chunk);
    const { data, error } = await withAbortSignal(query, signal);
    if (error) throw error;
    for (const row of data ?? []) found.add(row.url_hash);
  }
  return found;
}


export interface TailResult {
  applied: number;
  /** Writes that were attempted and threw. */
  failed: number;
  /** Writes never attempted because the tail ran out of budget. */
  skipped: number;
}

/**
 * Bounded, abortable tail for lifecycle/health writes.
 *
 * These run AFTER the articles are already stored, so none of them may fail
 * the run — but neither may they run unbounded. A worker refuses to claim a
 * write once the tail deadline has passed, and both failures and skips are
 * counted so the response can report that this run's health record is
 * incomplete instead of silently reporting success.
 */
export async function runBoundedTail<T>(
  items: T[],
  write: (item: T, signal: AbortSignal) => Promise<void>,
  opts: {
    deadlineAt: number;
    concurrency?: number;
    now?: () => number;
    /** Injected by tests; defaults to a real deadline-bound AbortController. */
    budget?: BudgetSignal;
  }
): Promise<TailResult> {
  const concurrency = Math.max(1, opts.concurrency ?? HEALTH_TAIL_CONCURRENCY);
  const now = opts.now ?? Date.now;
  const queue = [...items];
  const result: TailResult = { applied: 0, failed: 0, skipped: 0 };

  const budget = opts.budget ?? createBudgetSignal(opts.deadlineAt, now);
  const { signal } = budget;

  // Resolves when the budget expires. This bounds the TAIL'S BOOKKEEPING; it
  // is not itself cancellation. Cancellation is `signal`, which every writer
  // receives and hands to the client so the HTTP request is torn down. A
  // writer that ignores the signal leaves a request genuinely in flight — the
  // run stops waiting for it and counts it failed, and says so.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    if (signal.aborted) { resolve('aborted'); return; }
    onAbort = () => resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  });

  async function drain(): Promise<void> {
    for (;;) {
      if (queue.length === 0) return;
      if (signal.aborted || now() >= opts.deadlineAt) {
        result.skipped += queue.length;
        queue.length = 0;
        return;
      }
      const item = queue.shift()!;
      const outcome = await Promise.race([
        // Never the raw error: a driver message can carry a connection string.
        write(item, signal).then(() => 'applied' as const, () => 'failed' as const),
        aborted,
      ]);
      if (outcome === 'applied') result.applied += 1;
      else if (outcome === 'failed') result.failed += 1;
      else {
        // The budget expired mid-write. The signal has already been handed to
        // the client, so the request is being cancelled; the outcome of this
        // write is unknown, which is a failure for reporting purposes.
        result.failed += 1;
        result.skipped += queue.length;
        queue.length = 0;
        return;
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, () => drain())
    );
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (!opts.budget) budget.dispose();
  }
  return result;
}


/**
 * Run-level deduplication, applied BEFORE the capacity ceiling.
 *
 * Deduplicating inside each feed's persistence step meant the ceiling was
 * spent on articles the database already held: a feed returning fifty stored
 * items consumed fifty of the two hundred slots and produced nothing, and the
 * run then reported CAPACITY_EXHAUSTED for work it never actually had. Worse,
 * two feeds syndicating the same story each claimed a slot for it.
 *
 * Collapsing is deterministic — earlier feed wins, and within a feed the
 * earlier (newer) item wins — so the same input always allocates the same way.
 * The database's unique constraint remains the final arbiter for genuine
 * races; this only stops known duplicates from consuming budget.
 */
export interface HashedItem<T> { item: T; urlHash: string }

export function partitionNewItems<T>(
  perFeed: Array<Array<HashedItem<T>>>,
  existing: ReadonlySet<string>
): { fresh: Array<Array<HashedItem<T>>>; duplicates: number[] } {
  const fresh: Array<Array<HashedItem<T>>> = [];
  const duplicates: number[] = [];
  const claimed = new Set<string>();

  for (const feed of perFeed) {
    const keep: Array<HashedItem<T>> = [];
    let dupes = 0;
    for (const entry of feed) {
      if (existing.has(entry.urlHash) || claimed.has(entry.urlHash)) {
        dupes += 1;
        continue;
      }
      claimed.add(entry.urlHash);
      keep.push(entry);
    }
    fresh.push(keep);
    duplicates.push(dupes);
  }
  return { fresh, duplicates };
}

/** Every distinct hash across the fleet, in first-seen order. One bounded
 *  existence query for the whole run instead of one per feed. */
export function collectRunHashes<T>(perFeed: Array<Array<HashedItem<T>>>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const feed of perFeed) {
    for (const entry of feed) {
      if (seen.has(entry.urlHash)) continue;
      seen.add(entry.urlHash);
      out.push(entry.urlHash);
    }
  }
  return out;
}
