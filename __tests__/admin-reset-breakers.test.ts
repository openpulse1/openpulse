import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// The operator breaker reset.
//
// The old route ran a blind `update ... set error_count = 0` over every feed
// with errors and reported the row count as "reset" — including feeds that are
// auto-retired, quarantined or manually disabled, none of which start serving
// again as a result. It also echoed feed names back to the caller.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  const state = {
    authorized: true,
    feeds: [] as Row[],
    feedsError: null as unknown,
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    transitions: new Map<string, boolean>(),
    failingRpcs: new Set<string>(),
    updates: [] as unknown[],
  };

  const rpc = async (fn: string, args: Record<string, unknown>) => {
    state.rpcCalls.push({ fn, args });
    if (state.failingRpcs.has(fn)) {
      return { data: null, error: { message: 'write refused', name: 'PostgrestError' } };
    }
    const moved = state.transitions.get(String(args.p_feed_id)) === true;
    return {
      data: [{
        out_transitioned: moved,
        out_lifecycle_state: moved ? 'probation' : 'active',
        out_reset_cycle_count: 1,
      }],
      error: null,
    };
  };

  const from = () => {
    const builder: Record<string, unknown> = {};
    builder.select = () => builder;
    builder.update = (v: unknown) => { state.updates.push(v); return builder; };
    builder.in = () => builder;
    builder.eq = () => builder;
    builder.gt = () => builder;
    builder.gte = async () => ({ data: state.feeds, error: state.feedsError });
    return builder;
  };

  return { state, client: { rpc, from } };
});

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => h.state.authorized }));

import { GET } from '@/app/api/admin/reset-circuit-breakers/route';
import { NextRequest } from 'next/server';

const req = () => new NextRequest('https://app.test/api/admin/reset-circuit-breakers');
const feed = (id: string, lifecycle_state: string, error_count = 12): Row =>
  ({ id, lifecycle_state, error_count });

beforeEach(() => {
  h.state.authorized = true;
  h.state.feeds = [];
  h.state.feedsError = null;
  h.state.rpcCalls = [];
  h.state.transitions = new Map();
  h.state.failingRpcs = new Set();
  h.state.updates = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const rpcFor = (fn: string) => h.state.rpcCalls.filter((c) => c.fn === fn);

describe('admin breaker reset goes through the lifecycle RPC', () => {
  it('resets a serving feed through begin_feed_breaker_cycle, waiving the cooldown', async () => {
    h.state.feeds = [feed('a', 'active')];
    h.state.transitions.set('a', true);

    const body = await (await GET(req())).json();
    const calls = rpcFor('begin_feed_breaker_cycle');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toMatchObject({ p_feed_id: 'a', p_threshold: 10, p_cooldown_hours: 0 });
    expect(body.reset).toBe(1);
    expect(body.excluded_by_lifecycle).toBe(0);
  });

  it('never writes breaker fields directly', async () => {
    h.state.feeds = [feed('a', 'active'), feed('b', 'probation')];
    h.state.transitions.set('a', true);
    h.state.transitions.set('b', true);
    await GET(req());
    // The old blind UPDATE is gone: every transition is a database decision.
    expect(h.state.updates).toEqual([]);
  });

  it('does NOT touch a retired, quarantined or manually disabled feed', async () => {
    h.state.feeds = [
      feed('a', 'active'),
      feed('r', 'auto_retired'),
      feed('q', 'quarantined'),
      feed('m', 'manual_disabled'),
      feed('c', 'candidate'),
    ];
    h.state.transitions.set('a', true);

    const body = await (await GET(req())).json();
    expect(rpcFor('begin_feed_breaker_cycle').map((c) => c.args.p_feed_id)).toEqual(['a']);
    expect(body.tripped).toBe(5);
    expect(body.eligible_for_reset).toBe(1);
    expect(body.reset).toBe(1);
    // The number an operator needs: four feeds still need a lifecycle decision.
    expect(body.excluded_by_lifecycle).toBe(4);
  });

  it('never claims a reset the database declined', async () => {
    h.state.feeds = [feed('a', 'active'), feed('b', 'active')];
    h.state.transitions.set('a', true);
    h.state.transitions.set('b', false);

    const body = await (await GET(req())).json();
    expect(body.eligible_for_reset).toBe(2);
    expect(body.reset).toBe(1);
    expect(body.unchanged).toBe(1);
  });

  it('reports write failures rather than counting them as resets', async () => {
    h.state.feeds = [feed('a', 'active')];
    h.state.failingRpcs.add('begin_feed_breaker_cycle');

    const body = await (await GET(req())).json();
    expect(body.reset).toBe(0);
    expect(body.write_failures).toBe(1);
  });

  it('reports nothing to do without inventing a reset', async () => {
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ tripped: 0, eligible_for_reset: 0, reset: 0, excluded_by_lifecycle: 0 });
    expect(rpcFor('begin_feed_breaker_cycle')).toHaveLength(0);
  });

  it('emits no feed name, URL or raw error', async () => {
    h.state.feeds = [{ id: 'a', lifecycle_state: 'active', error_count: 12,
      name: 'Daily Maverick', url: 'https://www.dailymaverick.co.za/dmrss/' }];
    h.state.transitions.set('a', true);

    const text = await (await GET(req())).text();
    expect(text).not.toContain('Daily Maverick');
    expect(text).not.toContain('dailymaverick');
    expect(text).not.toContain('"a"');
  });

  it('returns 401 without a valid cron secret', async () => {
    h.state.authorized = false;
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(rpcFor('begin_feed_breaker_cycle')).toHaveLength(0);
  });

  it('reports a lookup failure without leaking the driver message', async () => {
    h.state.feedsError = { message: 'postgres://user:pw@host/db unreachable', code: '08006' };
    const res = await GET(req());
    const text = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(text).toContain('FEED_LOOKUP_FAILED');
    expect(text).not.toContain('postgres://');
  });
});
