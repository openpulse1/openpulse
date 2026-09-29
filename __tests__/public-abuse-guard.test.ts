import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = {
    calls: [] as Array<{ script: string; keys: string[]; args: string[] }>,
    result: [1, 'ok', 0] as unknown,
    error: null as Error | null,
  };

  class FakeRedis {
    async eval(script: string, keys: string[], args: string[]) {
      state.calls.push({ script, keys, args });
      if (state.error) throw state.error;
      return state.result;
    }
  }

  return { state, FakeRedis };
});

vi.mock('@upstash/redis', () => ({ Redis: h.FakeRedis }));

import {
  checkAccessRequestAbuse,
  checkStatusAbuse,
  getTrustedClientIp,
} from '@/lib/redis/public-abuse-guard';

const ORIGINAL_ENV = { ...process.env };
const NOW = Date.UTC(2026, 7, 10, 12, 34, 45);

function headers(values: Record<string, string>) {
  return new Headers(values);
}

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-guard-secret';
  delete process.env.VERCEL;
  h.state.calls = [];
  h.state.result = [1, 'ok', 0];
  h.state.error = null;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
});

describe('trusted public client address', () => {
  it('prefers the Vercel-owned header', () => {
    expect(getTrustedClientIp(headers({
      'x-vercel-forwarded-for': '203.0.113.7',
      'x-forwarded-for': ['10', '0', '0', '1'].join('.'),
    }))).toBe('203.0.113.7');
  });

  it('ignores spoofable fallback headers in production', () => {
    process.env.VERCEL = '1';
    expect(getTrustedClientIp(headers({
      'x-forwarded-for': '198.51.100.10',
      'x-real-ip': '198.51.100.11',
    }))).toBe('unknown');
  });

  it('permits the conventional fallback during local development', () => {
    expect(getTrustedClientIp(headers({
      'x-forwarded-for': '198.51.100.10, 10.0.0.1',
    }))).toBe('198.51.100.10');
  });
});

describe('Azure frontend proxy address trust', () => {
  it('ignores spoofed platform and client IP headers on a direct Azure request', () => {
    process.env.OPENPULSE_AZURE_BACKEND = 'true'; process.env.OPENPULSE_PROXY_SECRET = 'fixture';
    expect(getTrustedClientIp(headers({ 'x-vercel-forwarded-for': '203.0.113.7', 'x-openpulse-client-ip': '203.0.113.8', 'x-openpulse-proxy-secret': 'forged' }))).toBe('unknown');
  });
  it('accepts the frontend address only with the private proxy credential', () => {
    process.env.OPENPULSE_AZURE_BACKEND = 'true'; process.env.OPENPULSE_PROXY_SECRET = 'fixture';
    expect(getTrustedClientIp(headers({ 'x-openpulse-client-ip': '203.0.113.8', 'x-openpulse-proxy-secret': 'fixture' }))).toBe('203.0.113.8');
  });
});

describe('public abuse limits', () => {
  it('checks IP and normalized email atomically without putting either in Redis keys', async () => {
    const result = await checkAccessRequestAbuse({
      ip: '203.0.113.9',
      normalizedEmail: 'person@example.com',
      now: NOW,
    });

    expect(result).toEqual({ ok: true });
    expect(h.state.calls).toHaveLength(1);
    expect(h.state.calls[0].keys).toHaveLength(2);
    expect(h.state.calls[0].keys.join('|')).not.toContain('203.0.113.9');
    expect(h.state.calls[0].keys.join('|')).not.toContain('person@example.com');
    expect(h.state.calls[0].args.slice(-2)).toEqual(['ip_hour', 'email_day']);
  });

  it('uses a single status key and the minute scope', async () => {
    await checkStatusAbuse({ ip: '203.0.113.10', now: NOW });
    expect(h.state.calls[0].keys).toHaveLength(1);
    expect(h.state.calls[0].args.at(-1)).toBe('ip_minute');
  });

  it.each([
    ['ip_hour', 37],
    ['email_day', 800],
    ['ip_minute', 12],
  ] as const)('returns a bounded retry for %s', async (scope, retryAfter) => {
    h.state.result = [0, scope, retryAfter];
    const result = scope === 'ip_minute'
      ? await checkStatusAbuse({ ip: '203.0.113.10', now: NOW })
      : await checkAccessRequestAbuse({
          ip: '203.0.113.9',
          normalizedEmail: 'person@example.com',
          now: NOW,
        });

    expect(result).toMatchObject({
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      scope,
      retryAfterSeconds: retryAfter,
    });
  });

  it.each([
    undefined,
    null,
    [],
    [1, 'ok'],
    [1, 'wrong', 0],
    [0, 'unknown_scope', 4],
    ['1', 'ok', 0],
  ])('fails closed on malformed storage output %#', async (raw) => {
    h.state.result = raw;
    await expect(checkStatusAbuse({ ip: '203.0.113.10', now: NOW })).resolves.toEqual({
      ok: false,
      status: 503,
      error: 'ABUSE_GUARD_UNAVAILABLE',
    });
  });

  it('fails closed when storage throws', async () => {
    h.state.error = new Error('redis unavailable');
    await expect(checkStatusAbuse({ ip: '203.0.113.10', now: NOW })).resolves.toMatchObject({
      ok: false,
      status: 503,
    });
  });

  it('fails closed when configuration is missing', async () => {
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    await expect(checkAccessRequestAbuse({
      ip: '203.0.113.9',
      normalizedEmail: 'person@example.com',
      now: NOW,
    })).resolves.toMatchObject({ ok: false, status: 503 });
    expect(h.state.calls).toHaveLength(0);
  });
});
