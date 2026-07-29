import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Redis is mocked at the module boundary. No test in this file opens a socket.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  const state = {
    constructed: [] as Array<{ url: string; token: string }>,
    evalCalls: [] as Array<{ script: string; keys: string[]; args: string[] }>,
    // Consumed in order; the last entry repeats.
    evalResults: [[1, 'ok', 0]] as unknown[],
    evalError: null as Error | null,
    evalIndex: 0,
  };

  class FakeRedis {
    constructor(opts: { url: string; token: string }) {
      state.constructed.push(opts);
    }

    async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
      state.evalCalls.push({ script, keys, args });
      if (state.evalError) throw state.evalError;
      const index = Math.min(state.evalIndex, state.evalResults.length - 1);
      state.evalIndex += 1;
      return state.evalResults[index];
    }
  }

  return { state, FakeRedis };
});

vi.mock('@upstash/redis', () => ({ Redis: h.FakeRedis }));

import {
  acquirePaidUsage,
  releasePaidUsage,
  limitsForPlan,
  DEFAULT_PLAN_LIMITS,
  PAID_USAGE_LEASE_TTL_SECONDS,
  type PaidUsagePlanLimits,
} from '@/lib/redis/paid-usage-guard';

const ORIGINAL_ENV = { ...process.env };

// 2026-07-28T10:30:15.500Z — mid-minute, mid-day, so reset maths is observable.
const NOW = Date.UTC(2026, 6, 28, 10, 30, 15, 500);

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';
  h.state.constructed = [];
  h.state.evalCalls = [];
  h.state.evalResults = [[1, 'ok', 0]];
  h.state.evalError = null;
  h.state.evalIndex = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
});

const IDENTITY = { userId: 'user_abc', clientId: 'client-uuid-1' };

/** ARGV index -> name, matching the Lua script's contract. */
const ARGV = {
  now: 0,
  token: 1,
  leaseTtlMs: 2,
  minuteTtl: 3,
  dayTtl: 4,
  userMin: 5,
  clientMin: 6,
  userDay: 7,
  clientDay: 8,
  userConc: 9,
  clientConc: 10,
  minuteReset: 11,
  dayReset: 12,
} as const;

function lastArgs(): string[] {
  return h.state.evalCalls[h.state.evalCalls.length - 1].args;
}

function lastKeys(): string[] {
  return h.state.evalCalls[h.state.evalCalls.length - 1].keys;
}

// ---------------------------------------------------------------------------
// Plan mapping
// ---------------------------------------------------------------------------

const EXPECTED: Record<string, PaidUsagePlanLimits> = {
  default: { userPerMinute: 6, clientPerMinute: 12, userPerDay: 100, clientPerDay: 500, userConcurrency: 1, clientConcurrency: 2 },
  tier1: { userPerMinute: 12, clientPerMinute: 30, userPerDay: 500, clientPerDay: 2_500, userConcurrency: 2, clientConcurrency: 5 },
  tier2: { userPerMinute: 20, clientPerMinute: 60, userPerDay: 2_000, clientPerDay: 10_000, userConcurrency: 5, clientConcurrency: 15 },
  tier3: { userPerMinute: 60, clientPerMinute: 180, userPerDay: 25_000, clientPerDay: 100_000, userConcurrency: 10, clientConcurrency: 30 },
  internal: { userPerMinute: 120, clientPerMinute: 300, userPerDay: 100_000, clientPerDay: 500_000, userConcurrency: 20, clientConcurrency: 50 },
};

describe('limitsForPlan', () => {
  it.each([
    ['tier1', 'tier1'], ['monitor', 'tier1'], ['starter', 'tier1'],
    ['tier2', 'tier2'], ['pro', 'tier2'], ['professional', 'tier2'],
    ['tier3', 'tier3'], ['enterprise', 'tier3'],
    ['trial', 'internal'], ['internal', 'internal'], ['tester', 'internal'],
    ['test', 'internal'], ['demo', 'internal'],
  ])('maps %s to the %s ceilings', (plan, bucket) => {
    expect(limitsForPlan(plan)).toEqual(EXPECTED[bucket]);
  });

  it.each([null, undefined, '', '   ', 'default', 'unknown', 'gold', 'Tier9', '../admin', '0'])(
    'falls back to the default ceilings for %j',
    (plan) => {
      expect(limitsForPlan(plan as string | null | undefined)).toEqual(EXPECTED.default);
    }
  );

  it('is case- and whitespace-insensitive', () => {
    expect(limitsForPlan('  ENTERPRISE  ')).toEqual(EXPECTED.tier3);
    expect(limitsForPlan('Pro')).toEqual(EXPECTED.tier2);
  });

  it('exports the default ceilings as the documented most-restrictive tier', () => {
    expect(DEFAULT_PLAN_LIMITS).toEqual(EXPECTED.default);
  });

  it.each([null, undefined, 'unknown', 'enterprise', 'tester'])(
    'passes the mapped ceilings to the script for plan %j',
    async (plan) => {
      await acquirePaidUsage({ ...IDENTITY, plan: plan as string | null | undefined, now: NOW });

      const limits = limitsForPlan(plan as string | null | undefined);
      const args = lastArgs();
      expect(args[ARGV.userMin]).toBe(String(limits.userPerMinute));
      expect(args[ARGV.clientMin]).toBe(String(limits.clientPerMinute));
      expect(args[ARGV.userDay]).toBe(String(limits.userPerDay));
      expect(args[ARGV.clientDay]).toBe(String(limits.clientPerDay));
      expect(args[ARGV.userConc]).toBe(String(limits.userConcurrency));
      expect(args[ARGV.clientConc]).toBe(String(limits.clientConcurrency));
    }
  );
});

// ---------------------------------------------------------------------------
// Keys and identity
// ---------------------------------------------------------------------------

describe('acquirePaidUsage — key derivation', () => {
  it('keys minute, day and concurrency on the server-derived user and client only', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(lastKeys()).toEqual([
      `paidusage:m:u:user_abc:${Math.floor(NOW / 60_000)}`,
      `paidusage:m:c:client-uuid-1:${Math.floor(NOW / 60_000)}`,
      'paidusage:d:u:user_abc:2026-07-28',
      'paidusage:d:c:client-uuid-1:2026-07-28',
      'paidusage:cc:u:user_abc',
      'paidusage:cc:c:client-uuid-1',
    ]);
  });

  it('never reuses the ingestion limiter namespace', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    for (const key of lastKeys()) {
      expect(key.startsWith('paidusage:')).toBe(true);
      expect(key.startsWith('ratelimit:')).toBe(false);
    }
  });

  it('rolls the minute key over at the minute boundary', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    const first = lastKeys()[0];

    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW + 60_000 });
    expect(lastKeys()[0]).not.toBe(first);
  });

  it('rolls the daily key over at UTC midnight, not local midnight', async () => {
    const justBefore = Date.UTC(2026, 6, 28, 23, 59, 59);
    const justAfter = Date.UTC(2026, 6, 29, 0, 0, 1);

    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: justBefore });
    expect(lastKeys()[2]).toBe('paidusage:d:u:user_abc:2026-07-28');

    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: justAfter });
    expect(lastKeys()[2]).toBe('paidusage:d:u:user_abc:2026-07-29');
  });

  it('fails closed when server-derived identity is missing', async () => {
    await expect(acquirePaidUsage({ userId: '', clientId: 'c', plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
    await expect(acquirePaidUsage({ userId: 'u', clientId: '', plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });

    expect(h.state.evalCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Lease token
// ---------------------------------------------------------------------------

describe('acquirePaidUsage — lease token', () => {
  it('issues a cryptographically unique token per acquisition', async () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const result = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
      expect(result.ok).toBe(true);
      if (result.ok) tokens.add(result.token);
    }

    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it('sends the issued token to the script', async () => {
    const result = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(lastArgs()[ARGV.token]).toBe(result.token);
  });

  it('uses a lease TTL that outlives the routes maxDuration of 300s', async () => {
    expect(PAID_USAGE_LEASE_TTL_SECONDS).toBeGreaterThan(300);
    expect(PAID_USAGE_LEASE_TTL_SECONDS).toBe(330);

    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    expect(lastArgs()[ARGV.leaseTtlMs]).toBe(String(330 * 1000));
  });
});

// ---------------------------------------------------------------------------
// Atomicity and script contract
// ---------------------------------------------------------------------------

describe('acquirePaidUsage — atomic script contract', () => {
  it('performs the whole decision in a single EVAL round trip', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    expect(h.state.evalCalls).toHaveLength(1);
  });

  it('purges expired leases before counting, inside the same script', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    const { script } = h.state.evalCalls[0];

    const purge = script.indexOf('ZREMRANGEBYSCORE');
    const count = script.indexOf('ZCARD');
    expect(purge).toBeGreaterThan(-1);
    expect(count).toBeGreaterThan(purge);
  });

  it('checks every limit before incrementing any counter', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    const { script } = h.state.evalCalls[0];

    // A rejected request must not burn a minute slot, so the last early return
    // has to precede the first INCR.
    expect(script.lastIndexOf('return {0,')).toBeLessThan(script.indexOf('INCR'));
  });

  it.each([
    [null],
    [undefined],
    ['OK'],
    [[]],
    [[1]],
    [[1, 'ok']],
    [{ ok: true }],
    [[2, 'ok', 0]],
    [[0, 'not_a_scope', 5]],
  ])('fails closed on unexpected script result %j', async (result) => {
    h.state.evalResults = [result];

    await expect(acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
  });

  it('accepts only the exact success tuple [1, "ok", 0]', async () => {
    h.state.evalResults = [[1, 'ok', 0]];

    const result = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(result.ok).toBe(true);
  });

  // A response that merely looks like a success must not be treated as one:
  // anything other than the exact tuple means we are not talking to the script
  // we think we are, and authorising spend on that basis is unsafe.
  it.each([
    [[1, 'unexpected', 0]],
    [[1, 'ok', 1]],
    [[1, 'ok', 0, 'extra']],
    [[true, 'ok', 0]],
    [['1', 'ok', 0]],
    [[1, 'ok', '0']],
    [[1, 'ok', null]],
    [[1, null, 0]],
    [[1, 'OK', 0]],
    [[1, 'ok', -0.5]],
  ])('fails closed on malformed success-shaped result %j', async (result) => {
    h.state.evalResults = [result];

    const acquired = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(acquired).toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
    // No allowance token may be handed out on any of these paths.
    expect('token' in acquired).toBe(false);
  });

  it('does not coerce a boolean allow flag into an allowance', async () => {
    h.state.evalResults = [[true, 'ok', 0]];

    const acquired = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(acquired.ok).toBe(false);
    expect(JSON.stringify(acquired)).not.toContain('token');
  });

  it('still honours a valid 429 tuple after the tightened contract', async () => {
    h.state.evalResults = [[0, 'client_concurrency', 7]];

    await expect(acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW })).resolves.toEqual({
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      retryAfterSeconds: 7,
      scope: 'client_concurrency',
    });
  });
});

// ---------------------------------------------------------------------------
// Fail-closed behaviour
// ---------------------------------------------------------------------------

describe('acquirePaidUsage — fails closed', () => {
  it.each(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])('returns 503 when %s is missing', async (name) => {
    delete process.env[name];

    await expect(acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
    expect(h.state.evalCalls).toHaveLength(0);
  });

  it('returns 503 when Redis is unreachable', async () => {
    h.state.evalError = new Error('ECONNREFUSED');

    await expect(acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
  });

  it('returns 503 when Redis rejects the credentials', async () => {
    h.state.evalError = new Error('WRONGPASS invalid or missing auth token');

    await expect(acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW }))
      .resolves.toEqual({ ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' });
  });

  it('never leaks credential values into the failure log', async () => {
    process.env.UPSTASH_REDIS_REST_TOKEN = 'super-secret-token-value';
    h.state.evalError = new Error('boom');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain('super-secret-token-value');
  });
});

// ---------------------------------------------------------------------------
// Rejections and Retry-After
// ---------------------------------------------------------------------------

describe('acquirePaidUsage — limit rejections', () => {
  it.each([
    'user_minute',
    'client_minute',
    'user_day',
    'client_day',
    'user_concurrency',
    'client_concurrency',
  ])('surfaces a 429 RATE_LIMITED for scope %s', async (scope) => {
    h.state.evalResults = [[0, scope, 42]];

    const result = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(result).toEqual({
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      retryAfterSeconds: 42,
      scope,
    });
  });

  it('passes an accurate seconds-to-next-minute reset to the script', async () => {
    // NOW is at :15.500 within the minute, so 44.5s remain -> 45 after ceil.
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    expect(lastArgs()[ARGV.minuteReset]).toBe('45');
  });

  it('passes an accurate seconds-to-next-UTC-midnight reset to the script', async () => {
    // 10:30:15.500 -> 13h 29m 44.5s remain = 48,585s after ceil.
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });
    expect(lastArgs()[ARGV.dayReset]).toBe('48585');
  });

  it('gives the daily counter a TTL that outlives the day window', async () => {
    await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    const args = lastArgs();
    expect(Number(args[ARGV.dayTtl])).toBeGreaterThan(Number(args[ARGV.dayReset]));
  });

  it.each([
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [0.2, 1],
    [1.2, 2],
    [10_000_000, 86_400],
  ])('clamps a Retry-After of %j to %i', async (raw, expected) => {
    h.state.evalResults = [[0, 'user_minute', raw]];

    const result = await acquirePaidUsage({ ...IDENTITY, plan: 'pro', now: NOW });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    if (result.status !== 429) throw new Error('expected 429');
    expect(result.retryAfterSeconds).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------

describe('releasePaidUsage', () => {
  it('removes only the caller token, from both the user and client sets', async () => {
    await releasePaidUsage({ ...IDENTITY, token: 'token-1', now: NOW });

    const call = h.state.evalCalls[0];
    expect(call.keys).toEqual(['paidusage:cc:u:user_abc', 'paidusage:cc:c:client-uuid-1']);
    expect(call.args).toEqual(['token-1']);
    expect(call.script).toContain('ZREM');
    // ZREM by member cannot touch another request's lease.
    expect(call.script).not.toContain('ZREMRANGEBYRANK');
    expect(call.script).not.toContain('DEL');
  });

  it('releases one token without disturbing another', async () => {
    await releasePaidUsage({ ...IDENTITY, token: 'token-a', now: NOW });
    await releasePaidUsage({ ...IDENTITY, token: 'token-b', now: NOW });

    expect(h.state.evalCalls.map((c) => c.args[0])).toEqual(['token-a', 'token-b']);
  });

  it('is a no-op without a token, so it cannot clear a whole set', async () => {
    await releasePaidUsage({ ...IDENTITY, token: '', now: NOW });
    expect(h.state.evalCalls).toHaveLength(0);
  });

  it('never throws when Redis is down, so it is safe in finally', async () => {
    h.state.evalError = new Error('ECONNREFUSED');

    await expect(releasePaidUsage({ ...IDENTITY, token: 'token-1', now: NOW })).resolves.toBeUndefined();
  });

  it('never throws when Redis is unconfigured', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;

    await expect(releasePaidUsage({ ...IDENTITY, token: 'token-1', now: NOW })).resolves.toBeUndefined();
    expect(h.state.evalCalls).toHaveLength(0);
  });
});
