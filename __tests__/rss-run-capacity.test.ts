import { describe, it, expect, vi } from 'vitest';
import {
  selectEligibleItems, applyRunCeiling, runBoundedPool, findExistingUrlHashes,
  FEED_CONCURRENCY, RUN_DEADLINE_MS, MAX_ITEMS_PER_FEED, MAX_ITEMS_PER_RUN,
  PROBATION_ITEM_CAP, PROBATION_SUCCESSES_REQUIRED,
  partitionNewItems, collectRunHashes, createBudgetSignal, withAbortSignal,
  runBoundedTail, HEALTH_TAIL_CONCURRENCY,
} from '@/lib/ingestion/rss-run';

const NOW = Date.parse('2026-09-01T12:00:00Z');
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3600_000).toISOString();

describe('capacity constants fit inside the route and lease budgets', () => {
  it('deadline is below maxDuration and well inside the ledger lease', () => {
    expect(RUN_DEADLINE_MS).toBeLessThan(300_000);   // route maxDuration
    expect(RUN_DEADLINE_MS).toBeLessThan(360_000);   // ledger lease
    expect(300_000 - RUN_DEADLINE_MS).toBeGreaterThanOrEqual(50_000);
  });

  it('caps a probation feed well below a proven one', () => {
    // A feed that has not proven itself may not take a full share of the run.
    expect(PROBATION_ITEM_CAP).toBeLessThan(MAX_ITEMS_PER_FEED);
    expect(PROBATION_ITEM_CAP).toBe(10);
    // Even a full fleet of probation feeds fits inside the run ceiling.
    expect(PROBATION_ITEM_CAP * 20).toBeLessThanOrEqual(MAX_ITEMS_PER_RUN);
  });

  it('requires more than one success to leave probation', () => {
    expect(PROBATION_SUCCESSES_REQUIRED).toBeGreaterThan(1);
    expect(PROBATION_SUCCESSES_REQUIRED).toBe(2);
  });
});

describe('item selection', () => {
  it('keeps only the newest 50 within the 48h lookback', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ published_at: at(i * 0.5) }));
    const sel = selectEligibleItems(items, { now: NOW });
    expect(sel.eligible).toHaveLength(MAX_ITEMS_PER_FEED);
    expect(sel.eligible[0]!.published_at).toBe(at(0));      // newest first
  });

  it('treats older items as lookback exclusions, not errors', () => {
    const items = [{ published_at: at(1) }, { published_at: at(100) }, { published_at: at(200) }];
    const sel = selectEligibleItems(items, { now: NOW });
    expect(sel.eligible).toHaveLength(1);
    expect(sel.tooOld).toBe(2);
  });

  it('keeps items with no parseable date rather than silently losing them', () => {
    const sel = selectEligibleItems([{ published_at: null }, { published_at: 'nonsense' }], { now: NOW });
    expect(sel.eligible).toHaveLength(2);
    expect(sel.tooOld).toBe(0);
  });

  it('reports over-cap items separately from too-old ones', () => {
    const items = Array.from({ length: 60 }, () => ({ published_at: at(1) }));
    const sel = selectEligibleItems(items, { now: NOW });
    expect(sel.eligible).toHaveLength(50);
    expect(sel.overCap).toBe(10);
    expect(sel.tooOld).toBe(0);
  });

  it('prevents historical backfill on first activation', () => {
    const archive = Array.from({ length: 5000 }, (_, i) => ({ published_at: at(i + 49) }));
    expect(selectEligibleItems(archive, { now: NOW }).eligible).toHaveLength(0);
  });
});

describe('global run ceiling', () => {
  it('caps total items across feeds at 200', () => {
    const perFeed = Array.from({ length: 10 }, () => Array.from({ length: 50 }, (_, i) => i));
    const { taken, dropped } = applyRunCeiling(perFeed);
    expect(taken.flat()).toHaveLength(MAX_ITEMS_PER_RUN);
    expect(dropped).toBe(300);
  });
});

describe('bounded worker pool', () => {
  it('never exceeds the configured concurrency', async () => {
    let inFlight = 0, peak = 0;
    await runBoundedPool(
      Array.from({ length: 20 }, (_, i) => i),
      async () => {
        inFlight += 1; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1; return 'ok';
      },
      { concurrency: FEED_CONCURRENCY, deadlineAt: Date.now() + 60_000 }
    );
    expect(peak).toBeLessThanOrEqual(FEED_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
  });

  it('returns unclaimed feeds as unattempted instead of failing them', async () => {
    // Budget allows only the first claim; the rest must come back untouched.
    let t = 0;
    const now = () => (t += 5_000);
    const worker = vi.fn(async () => 'ok');
    const { results, unattempted } = await runBoundedPool(
      ['a', 'b', 'c', 'd'], worker,
      { concurrency: 1, deadlineAt: 12_000, minClaimMs: 3_000, now }
    );
    expect(results.length + unattempted.length).toBe(4);
    expect(unattempted.length).toBeGreaterThan(0);
    // Crucially the worker was never invoked for unattempted items.
    expect(worker).toHaveBeenCalledTimes(results.length);
  });

  it('processes everything when the budget is ample', async () => {
    const { results, unattempted } = await runBoundedPool(
      [1, 2, 3, 4, 5], async (n) => n * 2,
      { concurrency: 2, deadlineAt: Date.now() + 60_000 }
    );
    expect(results).toHaveLength(5);
    expect(unattempted).toHaveLength(0);
  });
});

describe('bulk duplicate detection', () => {
  it('replaces per-item lookups with one query per chunk', async () => {
    const calls: string[][] = [];
    const supabase = {
      from: () => ({ select: () => ({ in: async (_c: string, v: string[]) => {
        calls.push(v); return { data: v.slice(0, 2).map((h) => ({ url_hash: h })), error: null };
      } }) }),
    };
    const hashes = Array.from({ length: 450 }, (_, i) => `h${i}`);
    const found = await findExistingUrlHashes(hashes, supabase as never, 200);
    expect(calls).toHaveLength(3);            // 200 + 200 + 50, not 450 queries
    expect(found.size).toBe(6);
  });

  it('propagates a lookup error rather than treating everything as new', async () => {
    const supabase = { from: () => ({ select: () => ({ in: async () => ({ data: null, error: new Error('boom') }) }) }) };
    await expect(findExistingUrlHashes(['a'], supabase as never)).rejects.toThrow();
  });
});


// ---------------------------------------------------------------------------
// Fair allocation of the global run ceiling.
// ---------------------------------------------------------------------------

describe('applyRunCeiling allocates fairly, not in order', () => {
  const feedOf = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag}${i}`);

  it('a huge early feed cannot consume the whole ceiling', () => {
    const { taken, dropped } = applyRunCeiling([feedOf('a', 500), feedOf('b', 5)], 10);
    expect(taken[1]).toEqual(feedOf('b', 5));       // the small feed is served in full
    expect(taken[0]).toHaveLength(5);
    expect(dropped).toBe(495);
  });

  it('order-based allocation would have starved the later feed — this does not', () => {
    // Under the previous implementation taken[1] was [] for every run, for ever.
    const { taken } = applyRunCeiling([feedOf('a', 200), feedOf('z', 3)], 200);
    expect(taken[1]).toEqual(['z0', 'z1', 'z2']);
  });

  it('splits an insufficient ceiling evenly', () => {
    const { taken } = applyRunCeiling([feedOf('a', 50), feedOf('b', 50), feedOf('c', 50)], 30);
    expect(taken.map((t) => t.length)).toEqual([10, 10, 10]);
  });

  it('gives every feed its NEWEST items first', () => {
    // selectEligibleItems sorts newest-first, so index 0 is the newest; a fair
    // split must take the newest from each feed before any feed's second item.
    const { taken } = applyRunCeiling([feedOf('a', 3), feedOf('b', 3)], 2);
    expect(taken).toEqual([['a0'], ['b0']]);
  });

  it('hands the final partial round out in feed order, deterministically', () => {
    const input = [feedOf('a', 2), feedOf('b', 2), feedOf('c', 2)];
    const first = applyRunCeiling(input, 4);
    const second = applyRunCeiling(input, 4);
    expect(first.taken).toEqual(second.taken);
    expect(first.taken.map((t) => t.length)).toEqual([2, 1, 1]);
  });

  it('takes everything when the ceiling is generous', () => {
    const { taken, dropped } = applyRunCeiling([feedOf('a', 4), feedOf('b', 6)], 100);
    expect(taken[0]).toHaveLength(4);
    expect(taken[1]).toHaveLength(6);
    expect(dropped).toBe(0);
  });

  it('handles an empty fleet and a zero ceiling', () => {
    expect(applyRunCeiling([], 10)).toEqual({ taken: [], dropped: 0 });
    const zero = applyRunCeiling([feedOf('a', 3)], 0);
    expect(zero).toEqual({ taken: [[]], dropped: 3 });
  });

  it('skips exhausted feeds instead of stalling the round robin', () => {
    const { taken, dropped } = applyRunCeiling([feedOf('a', 1), feedOf('b', 10)], 8);
    expect(taken[0]).toEqual(['a0']);
    expect(taken[1]).toHaveLength(7);
    expect(dropped).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Bounded, abortable lifecycle-write tail.
// ---------------------------------------------------------------------------

describe('runBoundedTail', () => {
  const far = () => Date.now() + 60_000;

  it('applies every write when there is budget', async () => {
    const seen: number[] = [];
    const r = await runBoundedTail([1, 2, 3], async (n) => { seen.push(n); }, { deadlineAt: far() });
    expect(r).toEqual({ applied: 3, failed: 0, skipped: 0 });
    expect(seen.sort()).toEqual([1, 2, 3]);
  });

  it('counts a throwing write as failed and keeps going', async () => {
    const r = await runBoundedTail(
      [1, 2, 3],
      async (n) => { if (n === 2) throw new Error('connection string leaks here'); },
      { deadlineAt: far(), concurrency: 1 }
    );
    expect(r).toEqual({ applied: 2, failed: 1, skipped: 0 });
  });

  it('skips everything once the deadline has passed, and says so', async () => {
    let calls = 0;
    const r = await runBoundedTail(
      [1, 2, 3, 4], async () => { calls += 1; }, { deadlineAt: Date.now() - 1 }
    );
    expect(calls).toBe(0);
    expect(r).toEqual({ applied: 0, failed: 0, skipped: 4 });
  });

  it('stops claiming mid-tail when the clock crosses the deadline', async () => {
    let t = 1_000;
    const now = () => t;
    const r = await runBoundedTail(
      [1, 2, 3, 4, 5],
      async () => { t += 100; },
      { deadlineAt: 1_250, concurrency: 1, now }
    );
    expect(r.applied).toBe(3);                      // 1000, 1100, 1200 all fit
    expect(r.skipped).toBe(2);
    expect(r.failed).toBe(0);
  });

  it('never exceeds its concurrency', async () => {
    let live = 0;
    let peak = 0;
    await runBoundedTail(
      Array.from({ length: 20 }, (_, i) => i),
      async () => {
        live += 1; peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 1));
        live -= 1;
      },
      { deadlineAt: far(), concurrency: HEALTH_TAIL_CONCURRENCY }
    );
    expect(peak).toBeLessThanOrEqual(HEALTH_TAIL_CONCURRENCY);
  });

  it('is a no-op on an empty list', async () => {
    expect(await runBoundedTail([], async () => {}, { deadlineAt: far() }))
      .toEqual({ applied: 0, failed: 0, skipped: 0 });
  });
});

// ---------------------------------------------------------------------------
// Run-level deduplication, before the ceiling.
// ---------------------------------------------------------------------------

describe('partitionNewItems', () => {
  const h = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ item: `${tag}${i}`, urlHash: `${tag}-${i}` }));

  it('drops items the database already holds', () => {
    const { fresh, duplicates } = partitionNewItems([h('a', 3)], new Set(['a-0', 'a-2']));
    expect(fresh[0]!.map((e) => e.item)).toEqual(['a1']);
    expect(duplicates).toEqual([2]);
  });

  it('collapses the same URL across feeds, earliest feed winning', () => {
    const shared = { item: 'shared', urlHash: 'same' };
    const { fresh, duplicates } = partitionNewItems(
      [[shared], [shared, { item: 'own', urlHash: 'own' }]], new Set()
    );
    expect(fresh[0]!.map((e) => e.item)).toEqual(['shared']);
    expect(fresh[1]!.map((e) => e.item)).toEqual(['own']);
    expect(duplicates).toEqual([0, 1]);
  });

  it('collapses a URL repeated inside one feed', () => {
    const dup = { item: 'x', urlHash: 'x' };
    const { fresh, duplicates } = partitionNewItems([[dup, dup, dup]], new Set());
    expect(fresh[0]).toHaveLength(1);
    expect(duplicates).toEqual([2]);
  });

  it('is deterministic for a given input', () => {
    const input = [h('a', 4), h('b', 4), [{ item: 'a0-again', urlHash: 'a-0' }]];
    const first = partitionNewItems(input, new Set(['b-1']));
    const second = partitionNewItems(input, new Set(['b-1']));
    expect(first).toEqual(second);
    expect(first.duplicates).toEqual([0, 1, 1]);
  });

  it('leaves a fully new fleet untouched', () => {
    const { fresh, duplicates } = partitionNewItems([h('a', 2), h('b', 2)], new Set());
    expect(fresh.flat()).toHaveLength(4);
    expect(duplicates).toEqual([0, 0]);
  });

  it('a fully duplicate fleet yields nothing for the ceiling to allocate', () => {
    // This is the case that used to report CAPACITY_EXHAUSTED for no work.
    const feeds = [h('a', 50), h('b', 50), h('c', 50), h('d', 50), h('e', 50)];
    const existing = new Set(feeds.flat().map((e) => e.urlHash));
    const { fresh, duplicates } = partitionNewItems(feeds, existing);
    expect(fresh.flat()).toHaveLength(0);
    expect(duplicates).toEqual([50, 50, 50, 50, 50]);
    const { taken, dropped } = applyRunCeiling(fresh);
    expect(taken.flat()).toHaveLength(0);
    expect(dropped).toBe(0);              // nothing offered, so nothing dropped
  });

  it('a duplicate history cannot starve new articles in a late feed', () => {
    const feeds = [h('a', 200), h('b', 200), [{ item: 'new', urlHash: 'z-0' }]];
    const existing = new Set([...h('a', 200), ...h('b', 200)].map((e) => e.urlHash));
    const { fresh } = partitionNewItems(feeds, existing);
    const { taken } = applyRunCeiling(fresh, 200);
    expect(taken[2]!.map((e) => e.item)).toEqual(['new']);
  });
});

describe('collectRunHashes', () => {
  it('returns every distinct hash once, in first-seen order', () => {
    const out = collectRunHashes([
      [{ item: 1, urlHash: 'b' }, { item: 2, urlHash: 'a' }],
      [{ item: 3, urlHash: 'a' }, { item: 4, urlHash: 'c' }],
    ]);
    expect(out).toEqual(['b', 'a', 'c']);
  });

  it('is empty for an empty fleet', () => {
    expect(collectRunHashes([])).toEqual([]);
    expect(collectRunHashes([[], []])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Real cancellation: an AbortSignal handed to the client, not a race.
// ---------------------------------------------------------------------------

describe('createBudgetSignal', () => {
  it('fires when the remaining budget elapses', async () => {
    const { signal, dispose } = createBudgetSignal(Date.now() + 40);
    expect(signal.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    expect(signal.aborted).toBe(true);
    dispose();
  });

  it('is already aborted when the deadline has passed', () => {
    const { signal, dispose } = createBudgetSignal(Date.now() - 1);
    expect(signal.aborted).toBe(true);
    dispose();
  });

  it('computes the remaining budget from the supplied clock', () => {
    const t = 1_000;
    const { signal, dispose } = createBudgetSignal(900, () => t);
    expect(signal.aborted).toBe(true);
    dispose();
  });

  it('dispose leaves no pending timer', async () => {
    const { signal, dispose } = createBudgetSignal(Date.now() + 30);
    dispose();
    await new Promise((r) => setTimeout(r, 80));
    expect(signal.aborted).toBe(false);
  });
});

describe('withAbortSignal', () => {
  it('attaches the signal to a builder that supports it', () => {
    let seen: AbortSignal | undefined;
    const builder = { abortSignal(s: AbortSignal) { seen = s; return builder; } };
    const controller = new AbortController();
    expect(withAbortSignal(builder, controller.signal)).toBe(builder);
    expect(seen).toBe(controller.signal);
  });

  it('is a no-op without a signal', () => {
    let calls = 0;
    const builder = { abortSignal() { calls += 1; return builder; } };
    expect(withAbortSignal(builder, undefined)).toBe(builder);
    expect(calls).toBe(0);
  });

  it('passes through a builder that has no abortSignal', () => {
    const plain = { then: () => {} };
    expect(withAbortSignal(plain, new AbortController().signal)).toBe(plain);
  });
});

describe('runBoundedTail cancellation', () => {
  it('hands every writer the deadline-bound signal', async () => {
    const seen: AbortSignal[] = [];
    await runBoundedTail([1, 2, 3], async (_n, signal) => { seen.push(signal); },
      { deadlineAt: Date.now() + 60_000 });
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(1);          // one signal for the whole tail
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[0]!.aborted).toBe(false);
  });

  it('terminates a writer that only settles on abort, and counts it failed', async () => {
    // The distinction that matters: this finishes because the SIGNAL fired and
    // the writer honoured it, not because something stopped waiting.
    const started = performance.now();
    const result = await runBoundedTail(
      [1, 2, 3],
      (_n, signal) => new Promise<void>((_res, rej) => {
        signal.addEventListener('abort', () => rej(new Error('AbortError')), { once: true });
      }),
      { deadlineAt: Date.now() + 60, concurrency: 1 }
    );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.applied).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(2);
  });

  it('still returns when a writer IGNORES the signal, and reports it as failed', async () => {
    // Honesty about the race: it bounds our accounting, it does not cancel
    // anything. A writer that ignores the signal leaves a request in flight,
    // and that write's outcome is unknown — which is a failure to report.
    let released: (() => void) | undefined;
    const started = performance.now();
    const result = await runBoundedTail(
      [1, 2],
      () => new Promise<void>((res) => { released = res; }),
      { deadlineAt: Date.now() + 60, concurrency: 1 }
    );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.applied).toBe(0);
    released?.();
  });

  it('does not abort a tail that finishes inside its budget', async () => {
    const result = await runBoundedTail(
      [1, 2, 3],
      async (_n, signal) => { expect(signal.aborted).toBe(false); },
      { deadlineAt: Date.now() + 60_000 }
    );
    expect(result).toEqual({ applied: 3, failed: 0, skipped: 0 });
  });

  it('accepts an injected budget and leaves its disposal to the caller', async () => {
    const budget = createBudgetSignal(Date.now() + 60_000);
    await runBoundedTail([1], async () => {}, { deadlineAt: Date.now() + 60_000, budget });
    expect(budget.signal.aborted).toBe(false);
    budget.dispose();
  });
});

describe('findExistingUrlHashes cancellation', () => {
  const query = (rows: Array<{ url_hash: string }>, onSignal: (s: AbortSignal) => void) => {
    const builder = {
      abortSignal(s: AbortSignal) { onSignal(s); return builder; },
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok),
    };
    return builder;
  };

  it('passes the signal to every chunk', async () => {
    const seen: AbortSignal[] = [];
    const supabase = {
      from: () => ({ select: () => ({ in: () => query([{ url_hash: 'x' }], (s) => seen.push(s)) }) }),
    };
    const controller = new AbortController();
    const hashes = Array.from({ length: 5 }, (_, i) => `h${i}`);
    await findExistingUrlHashes(hashes, supabase as never, 2, controller.signal);
    expect(seen).toHaveLength(3);                 // 5 hashes at chunk size 2
    expect(seen.every((s) => s === controller.signal)).toBe(true);
  });

  it('still works with no signal supplied', async () => {
    const supabase = {
      from: () => ({ select: () => ({ in: () => query([{ url_hash: 'a' }], () => {}) }) }),
    };
    const found = await findExistingUrlHashes(['a'], supabase as never, 200);
    expect([...found]).toEqual(['a']);
  });
});
