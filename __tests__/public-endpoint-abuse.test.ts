import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    abuseResult: { ok: true } as Record<string, unknown>,
    abuseCalls: [] as Array<Record<string, unknown>>,
    insertResult: {
      data: { id: 'request-id', created_at: '2026-08-10T12:00:00.000Z' },
      error: null,
    } as { data: Record<string, unknown> | null; error: Record<string, unknown> | null },
    inserted: [] as Array<Record<string, unknown>>,
    tables: [] as string[],
  },
}));

vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: null }) }));

vi.mock('@/lib/redis/public-abuse-guard', () => ({
  getTrustedClientIp: () => '203.0.113.20',
  checkAccessRequestAbuse: async (params: Record<string, unknown>) => {
    h.state.abuseCalls.push({ endpoint: 'access', ...params });
    return h.state.abuseResult;
  },
  checkStatusAbuse: async (params: Record<string, unknown>) => {
    h.state.abuseCalls.push({ endpoint: 'status', ...params });
    return h.state.abuseResult;
  },
}));

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      h.state.tables.push(table);
      const builder: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'not', 'order', 'limit', 'gte', 'neq']) {
        builder[method] = () => builder;
      }
      builder.insert = (value: Record<string, unknown>) => {
        h.state.inserted.push(value);
        return builder;
      };
      builder.single = async () => h.state.insertResult;
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null, count: 1 }).then(resolve);
      return builder;
    },
  }),
}));

import { POST as submitAccessRequest } from '@/app/api/access-requests/route';
import { GET as getStatus } from '@/app/api/dashboard/status/route';

const ORIGINAL_ENV = { ...process.env };

function accessRequest(overrides: Record<string, unknown> = {}) {
  return new Request('https://app.example/api/access-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Person',
      email: 'Person@Example.COM',
      organisation: 'Example',
      role_title: 'Analyst',
      intended_use: 'Monitor public information',
      source: 'search',
      ...overrides,
    }),
  });
}

beforeEach(() => {
  process.env.RESEND_API_KEY = 'resend-test-key';
  h.state.abuseResult = { ok: true };
  h.state.abuseCalls = [];
  h.state.insertResult = {
    data: { id: 'request-id', created_at: '2026-08-10T12:00:00.000Z' },
    error: null,
  };
  h.state.inserted = [];
  h.state.tables = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('public access requests', () => {
  it('normalizes email, limits before storage, and returns an opaque accepted response', async () => {
    const response = await submitAccessRequest(accessRequest() as never);
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(h.state.abuseCalls[0]).toMatchObject({
      endpoint: 'access',
      normalizedEmail: 'person@example.com',
    });
    expect(h.state.inserted[0].email).toBe('person@example.com');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns the same accepted response for a duplicate and sends no email', async () => {
    h.state.insertResult = { data: null, error: { code: '23505', message: 'duplicate' } };
    const response = await submitAccessRequest(accessRequest() as never);
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: false, status: 429, error: 'RATE_LIMITED', retryAfterSeconds: 40 }, 429, '40'],
    [{ ok: false, status: 503, error: 'ABUSE_GUARD_UNAVAILABLE' }, 503, null],
  ])('fails closed when the public guard denies', async (guard, status, retryAfter) => {
    h.state.abuseResult = guard;
    const response = await submitAccessRequest(accessRequest() as never);
    expect(response.status).toBe(status);
    expect(response.headers.get('retry-after')).toBe(retryAfter);
    expect(h.state.inserted).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an oversized body before calling the limiter', async () => {
    const request = new Request('https://app.example/api/access-requests', {
      method: 'POST',
      headers: { 'Content-Length': String(16 * 1024 + 1) },
      body: '{}',
    });
    const response = await submitAccessRequest(request as never);
    expect(response.status).toBe(413);
    expect(h.state.abuseCalls).toHaveLength(0);
  });
});

describe('public dashboard status', () => {
  it('rejects cache-busting query parameters before rate limiting or database work', async () => {
    const response = await getStatus(new Request('https://app.example/api/dashboard/status?nonce=1') as never);
    expect(response.status).toBe(400);
    expect(h.state.abuseCalls).toHaveLength(0);
    expect(h.state.tables).toHaveLength(0);
  });

  it('fails closed without running database queries', async () => {
    h.state.abuseResult = { ok: false, status: 503, error: 'ABUSE_GUARD_UNAVAILABLE' };
    const response = await getStatus(new Request('https://app.example/api/dashboard/status') as never);
    expect(response.status).toBe(503);
    expect(h.state.tables).toHaveLength(0);
  });

  it('sets browser-private and CDN cache headers on a successful response', async () => {
    const response = await getStatus(new Request('https://app.example/api/dashboard/status') as never);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vercel-cdn-cache-control')).toContain('max-age=60');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(h.state.tables).toHaveLength(7);
  });
});
