import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Route-level integration tests for the RSS ingest execution guard.
//
// These exercise the REAL route handler and the REAL lib/cron/execution.ts
// wrapper. Only the process boundaries are stubbed: the Supabase client, the
// rate limiter, the cron-secret check and feed fetching. The wrapper-level
// tests in cron-execution.test.ts prove the wrapper in isolation; these prove
// what an HTTP caller — GitHub Actions, the Azure timer — actually receives,
// which is the contract those schedulers branch on.
// ---------------------------------------------------------------------------

type RpcResult = { data?: unknown; error?: { message: string; name?: string } | null };

const h = vi.hoisted(() => {
  const state = {
    authorized: true,
    rateLimited: false,
    rateLimitResetAt: Math.floor(Date.now() / 1000) + 60,
    feeds: [] as unknown[],
    feedsError: null as unknown,
    // Consumed in order, one entry per rpc() call. The last entry repeats.
    rpcResults: [] as RpcResult[],
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  };

  const rpc = async (fn: string, args: Record<string, unknown>) => {
    state.rpcCalls.push({ fn, args });
    const pool = state.rpcResults;
    const r = pool[Math.min(state.rpcCalls.length - 1, pool.length - 1)] ?? { data: null };
    return { data: r.data ?? null, error: r.error ?? null };
  };

  const from = () => {
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'update', 'order', 'limit', 'in']) {
      builder[m] = () => builder;
    }
    builder.then = (ok: unknown, err: unknown) =>
      Promise.resolve({ data: state.feeds, error: state.feedsError }).then(ok as never, err as never);
    return builder;
  };

  return { state, client: { rpc, from } };
});

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => h.state.authorized }));
vi.mock('@/lib/redis/rate-limit', () => ({
  getClientIp: () => '203.0.113.7',
  checkRateLimit: async () => ({
    allowed: !h.state.rateLimited,
    resetAt: h.state.rateLimitResetAt,
  }),
}));
// Only what the route imports. The read-then-write helpers this file used to
// stub no longer exist: mocking a deleted export would let the unsafe legacy
// path look supported.
vi.mock('@/lib/ingestion/rss', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ingestion/rss')>();
  return { ...actual, fetchFeed: async () => [] };
});
vi.mock('@/lib/ai/classifier', () => ({ classifyWithLLM: async () => ({ entities: [], sentiment: 0, topics: [], isRelevant: false }) }));

import { GET } from '@/app/api/ingest/rss/route';
import { NextRequest } from 'next/server';

const acquireRow = (outcome: string, attempt = 1) => ({
  data: [
    {
      out_outcome: outcome,
      out_execution_id: '11111111-1111-1111-1111-111111111111',
      out_window: '2026-08-29T02:00:00+00:00',
      out_attempt: attempt,
    },
  ],
});

const req = () => new NextRequest('https://app.test/api/ingest/rss', { method: 'GET' });

beforeEach(() => {
  h.state.authorized = true;
  h.state.rateLimited = false;
  h.state.feeds = [];
  h.state.feedsError = null;
  h.state.rpcResults = [];
  h.state.rpcCalls = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('ingest/rss — duplicate windows are a normal 200', () => {
  it('returns 200 with a stable skip body on lease_held', async () => {
    h.state.rpcResults = [acquireRow('lease_held')];
    const res = await GET(req());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      skipped: true,
      reason: 'lease_held',
      job: 'ingest-rss',
      scheduledWindow: '2026-08-29T02:00:00+00:00',
    });
  });

  it('returns 200 with a stable skip body on already_succeeded', async () => {
    h.state.rpcResults = [acquireRow('already_succeeded')];
    const res = await GET(req());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ skipped: true, reason: 'already_succeeded' });
  });

  it('does no work at all when the window is already served', async () => {
    // The guard sits above the rate limiter and the feed query, so a duplicate
    // costs one RPC and nothing else.
    h.state.rpcResults = [acquireRow('lease_held')];
    await GET(req());
    expect(h.state.rpcCalls.map((c) => c.fn)).toEqual(['acquire_cron_execution']);
  });

  it('never leaks the server-minted owner id to the caller', async () => {
    h.state.rpcResults = [acquireRow('lease_held')];
    const body = await (await GET(req())).text();
    expect(body).not.toContain('http:');
  });
});

describe('ingest/rss — retry_exhausted is a failure, not a duplicate', () => {
  it('returns 503 with a stable machine-readable code', async () => {
    h.state.rpcResults = [acquireRow('retry_exhausted', 3)];
    const res = await GET(req());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({
      success: false,
      error: 'EXECUTION_RETRY_EXHAUSTED',
      job: 'ingest-rss',
      scheduled_window: '2026-08-29T02:00:00+00:00',
    });
  });

  it('is not reported as skipped, so no scheduler can read it as covered', async () => {
    // lease_held and already_succeeded mean "someone else has this window".
    // retry_exhausted means "nobody ran it". Conflating them would turn a
    // permanent ingestion gap into a silent success.
    h.state.rpcResults = [acquireRow('retry_exhausted', 3)];
    const body = await (await GET(req())).json();
    expect(body.skipped).toBeUndefined();
  });
});

describe('ingest/rss — the guard fails closed', () => {
  it('returns 500 EXECUTION_GUARD_UNAVAILABLE when acquisition errors', async () => {
    // Proceeding here would let two schedulers both run — the exact failure the
    // guard exists to prevent.
    h.state.rpcResults = [{ error: { message: 'connection refused' } }];
    const res = await GET(req());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      success: false,
      error: 'EXECUTION_GUARD_UNAVAILABLE',
    });
  });

  it('does not reflect the driver message to the caller', async () => {
    h.state.rpcResults = [{ error: { message: 'postgresql://user:pw@host/db refused' } }];
    const body = await (await GET(req())).text();
    expect(body).not.toContain('postgresql://');
    expect(body).not.toContain('refused');
  });
});

describe('ingest/rss — rate limiting hands the window back', () => {
  it('returns 429 and releases the window instead of parking it', async () => {
    h.state.rpcResults = [acquireRow('acquired'), { data: true }];
    h.state.rateLimited = true;
    const res = await GET(req());
    expect(res.status).toBe(429);
    const complete = h.state.rpcCalls.find((c) => c.fn === 'complete_cron_execution');
    expect(complete?.args.p_succeeded).toBe(false);
    expect(complete?.args.p_error_code).toBe('RATE_LIMITED');
  });

  it('keeps the rate limit as the reported reason, not a completion code', async () => {
    // Escalating completion uncertainty on an already-failing path would hide
    // why the run did not happen.
    h.state.rpcResults = [acquireRow('acquired'), { data: false }];
    h.state.rateLimited = true;
    const res = await GET(req());
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({ error: 'Rate limit exceeded' });
  });
});

describe('ingest/rss — feed lookup failure', () => {
  it('returns FEED_LOOKUP_FAILED and marks the window failed', async () => {
    h.state.rpcResults = [acquireRow('acquired'), { data: true }];
    h.state.feedsError = { message: 'relation does not exist' };
    const res = await GET(req());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ error: 'FEED_LOOKUP_FAILED' });
    const complete = h.state.rpcCalls.find((c) => c.fn === 'complete_cron_execution');
    expect(complete?.args.p_error_code).toBe('FEED_LOOKUP_FAILED');
  });
});

describe('ingest/rss — successful completion', () => {
  it('returns the ingestion summary and records the window succeeded', async () => {
    h.state.rpcResults = [acquireRow('acquired'), { data: true }];
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skipped).toBeUndefined();
    // Aggregate-only contract: health plus counts, never per-feed detail.
    expect(body).toHaveProperty('health');
    expect(body).toHaveProperty('feeds_configured');
    expect(body).toHaveProperty('articles_saved');
    expect(body).not.toHaveProperty('details');
    const complete = h.state.rpcCalls.find((c) => c.fn === 'complete_cron_execution');
    expect(complete?.args.p_succeeded).toBe(true);
    expect(complete?.args.p_error_code).toBeNull();
  });
});

describe('ingest/rss — completion uncertainty is reported, not hidden', () => {
  it('returns EXECUTION_COMPLETION_UNCERTAIN when the ledger took the window away', async () => {
    // The work was done, but this worker no longer owned the row, so another
    // worker is redoing it. A 200 here would assert a clean once-per-window run
    // that did not happen.
    h.state.rpcResults = [acquireRow('acquired'), { data: false }];
    const res = await GET(req());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toMatchObject({
      success: false,
      error: 'EXECUTION_COMPLETION_UNCERTAIN',
      completion_reason: 'not_owner',
    });
  });

  it('returns EXECUTION_COMPLETION_UNCERTAIN when the ledger is unreachable', async () => {
    h.state.rpcResults = [acquireRow('acquired'), { error: { message: 'ECONNRESET' } }];
    const res = await GET(req());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('EXECUTION_COMPLETION_UNCERTAIN');
    expect(body.completion_reason).toBe('rpc_error');
  });

  it('still reports that the ingestion pass itself succeeded', async () => {
    // An operator has to be able to tell a bookkeeping failure from an
    // ingestion failure at a glance.
    h.state.rpcResults = [acquireRow('acquired'), { data: false }];
    const body = await (await GET(req())).json();
    expect(body.ingestion).toHaveProperty('health');
    expect(body.ingestion).toHaveProperty('feeds_configured');
  });

  it('bounds the completion retries', async () => {
    h.state.rpcResults = [acquireRow('acquired'), { error: { message: 'boom' } }];
    await GET(req());
    const completes = h.state.rpcCalls.filter((c) => c.fn === 'complete_cron_execution');
    expect(completes.length).toBeGreaterThan(1);
    expect(completes.length).toBeLessThanOrEqual(3);
  });
});

describe('ingest/rss — authentication still comes first', () => {
  it('returns 401 without touching the ledger', async () => {
    h.state.authorized = false;
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(h.state.rpcCalls).toHaveLength(0);
  });
});
