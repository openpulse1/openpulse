import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// Execution bounds of the question-aware retrieval leg.
//
// SUPPORTED CANCELLATION CONTRACT, stated honestly:
//   postgrest-js hands an AbortSignal to fetch, so aborting tears down the HTTP
//   request. That stops this process waiting and releases the socket. It does
//   NOT prove PostgreSQL stops executing a statement already in flight — that
//   is the server's behaviour after a client disconnect and is not exercised
//   here. Nor does it protect against a client that IGNORES the signal and
//   never settles; the stall below is abort-aware, which is what postgrest-js
//   actually is. An abort-deaf client would hang, and nothing in this leg
//   prevents that.
// ---------------------------------------------------------------------------

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext } from '@/lib/ai/agent-context';

const NOW = Date.parse('2026-09-07T23:17:19.000Z');
const QUESTION = 'Gauteng education department applications 2027 admissions figures';

function recentArticle(i: number): SynthArticle {
  const t = new Date(Date.parse('2026-09-07T20:00:00.000Z') + i * 60_000).toISOString();
  return {
    ev: `EV-R-${i}`, id: `r-${i}`, title: `Recency article ${i}`,
    content: 'General coverage.', source_name: 'Wire', platform: 'rss',
    published_at: t, created_at: t, url: `https://wire.example/a/EV-R-${i}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: ['gauteng'],
  } as SynthArticle;
}

type Behavior = 'stall' | 'error' | 'ok' | 'empty';

/** Settles only when the abort signal fires — what an aborted fetch does.
 *  Extracted so the proxy below stays shallow. */
function abortAwareStall(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) return;                       // see the contract note above
    if (signal.aborted) { reject(new Error('AbortError')); return; }
    signal.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
  });
}

/** Wraps the harness client so ONLY relevance queries (the ones carrying an
 *  or() clause) take the injected behaviour. Recency queries are untouched, so
 *  a broken relevance leg is provably not a broken request. */
function clientWithRelevanceBehavior(base: { from: (t: string) => unknown }, behavior: Behavior) {
  const seen = { relevanceQueries: 0, signals: [] as AbortSignal[] };
  const wrap = (inner: Record<string, unknown>) => {
    let isRelevance = false;
    let signal: AbortSignal | undefined;
    const proxy: Record<string, unknown> = {};
    for (const key of ['select', 'neq', 'is', 'gte', 'filter', 'order', 'limit', 'eq', 'in', 'ilike']) {
      proxy[key] = (...args: unknown[]) => {
        (inner[key] as (...a: unknown[]) => unknown)(...args);
        return proxy;
      };
    }
    proxy.or = (...args: unknown[]) => {
      isRelevance = true;
      (inner.or as (...a: unknown[]) => unknown)(...args);
      return proxy;
    };
    proxy.abortSignal = (s: AbortSignal) => { signal = s; return proxy; };
    proxy.then = (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => {
      if (!isRelevance) return (inner.then as (o: unknown, e: unknown) => unknown)(ok, err);
      seen.relevanceQueries += 1;
      if (signal) seen.signals.push(signal);
      if (behavior === 'error') {
        return Promise.resolve({ data: null, error: { message: 'relation unavailable' } }).then(ok, err);
      }
      if (behavior === 'empty') {
        // Successful query, zero matches. Must be distinguishable from a
        // returned error: one is an honest corpus answer, the other a fault.
        return Promise.resolve({ data: [], error: null }).then(ok, err);
      }
      if (behavior === 'stall') return abortAwareStall(signal).then(ok, err);
      return (inner.then as (o: unknown, e: unknown) => unknown)(ok, err);
    };
    return proxy;
  };
  return {
    seen,
    client: { from: (t: string) => (t === 'articles' ? wrap(base.from(t) as Record<string, unknown>) : base.from(t)) },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  // Restore spies between tests: a console.error assertion must never be
  // satisfied by a call another test made.
  vi.restoreAllMocks();
});

const corpus = { articles: Array.from({ length: 12 }, (_, i) => recentArticle(i)) };

describe('relevance-leg execution bounds', () => {
  it('attaches an abort signal to every relevance query', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'ok');
    await buildAgentContext('client-1', QUESTION, client as never);
    expect(seen.relevanceQueries).toBeGreaterThan(0);
    expect(seen.signals).toHaveLength(seen.relevanceQueries);
    expect(seen.signals.every((s) => typeof s.aborted === 'boolean')).toBe(true);
  });

  it('abandons a stalled query at exactly the per-query deadline, not before', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'stall');
    const pending = buildAgentContext('client-1', QUESTION, client as never);

    // Just short of the 1,500 ms per-query budget: the first tier is still
    // waiting, so no second tier has been issued.
    await vi.advanceTimersByTimeAsync(1_499);
    expect(seen.relevanceQueries).toBe(1);

    // Crossing the boundary aborts tier one and releases tier two.
    await vi.advanceTimersByTimeAsync(2);
    expect(seen.relevanceQueries).toBe(2);

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
  });

  it('stops issuing queries at the 3,000 ms whole-leg deadline', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'stall');
    const pending = buildAgentContext('client-1', QUESTION, client as never);

    // Two stalled queries consume 1,500 ms each. The leg budget is 3,000 ms, so
    // the third tier must never be issued even though tiers remain.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(seen.relevanceQueries).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(seen.relevanceQueries).toBe(2);

    const ctx = await pending;
    // Recency evidence is still served after the leg is abandoned entirely.
    expect(ctx.top_articles.length).toBeGreaterThan(0);
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);
  });

  it('falls back to recency when the database returns an error', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'error');
    const ctx = await buildAgentContext('client-1', QUESTION, client as never);
    expect(seen.relevanceQueries).toBeGreaterThan(0);
    expect(ctx.top_articles.length).toBeGreaterThan(0);
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);
  });

  it('records a sanitized failure signal for a returned error', async () => {
    // PostgREST reports failure in `error` with `data: null`. Reading `data`
    // first would turn a fault into "no matches" and degrade silently.
    const { client: base } = makeSupabase(corpus);
    const { client } = clientWithRelevanceBehavior(base, 'error');
    const ctx = await buildAgentContext('client-1', QUESTION, client as never);

    expect(ctx.top_articles.length).toBeGreaterThan(0);
    const logged = vi.mocked(console.error).mock.calls
      .filter((c) => String(c[0]).includes('relevance'));
    expect(logged.length).toBeGreaterThan(0);
    // Sanitised: the driver message never reaches the log.
    for (const call of logged) {
      expect(JSON.stringify(call[1])).not.toContain('relation unavailable');
    }
  });

  it('a successful query with zero matches is NOT reported as a failure', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'empty');
    const ctx = await buildAgentContext('client-1', QUESTION, client as never);

    expect(seen.relevanceQueries).toBeGreaterThan(0);
    expect(ctx.top_articles.length).toBeGreaterThan(0);
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);
    // The distinction that matters: an honest zero-match result records no fault.
    const failures = vi.mocked(console.error).mock.calls
      .filter((c) => String(c[0]).includes('relevance'));
    expect(failures).toHaveLength(0);
  });

  it('emits context stage timings that carry durations and nothing else', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client } = clientWithRelevanceBehavior(base, 'ok');
    await buildAgentContext('client-1', QUESTION, client as never);

    const entry = vi.mocked(console.log).mock.calls
      .find((c) => String(c[0]).includes('context stage timings'));
    expect(entry, 'stage timings must be emitted').toBeDefined();

    const payload = entry![1] as Record<string, unknown>;
    // Every stage is present, and every value is a duration.
    for (const key of [
      // Sequential stages …
      'initial_read_batch_ms', 'entity_registry_ms', 'keyword_extraction_ms',
      'article_retrieval_ms', 'historical_and_signals_ms',
      // … concurrent durations, which overlap those and each other …
      'concurrent_knowledge_ms', 'concurrent_pmg_ms',
      'knowledge_wait_ms', 'pmg_wait_ms', 'supporting_span_ms',
      // … and the wall clock they all sit inside.
      'context_elapsed_ms',
    ]) {
      expect(typeof payload[key], `${key} should be a number`).toBe('number');
      expect(payload[key] as number).toBeGreaterThanOrEqual(0);
    }
    // Content-free: no question text, no article text, nothing but numbers.
    for (const value of Object.values(payload)) expect(typeof value).toBe('number');
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain('Gauteng');
    expect(serialised).not.toContain('coverage');
  });

  it('never exceeds the documented query ceiling', async () => {
    const { client: base } = makeSupabase(corpus);
    const { client, seen } = clientWithRelevanceBehavior(base, 'empty');
    await buildAgentContext('client-1', QUESTION, client as never);
    expect(seen.relevanceQueries).toBeLessThanOrEqual(4);
  });
});
