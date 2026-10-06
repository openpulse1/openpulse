import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authorized: true,
  feeds: [] as Array<Record<string, unknown>>,
  error: null as unknown,
  select: vi.fn(),
  order: vi.fn(),
  createClient: vi.fn(),
}));

vi.mock('@/lib/auth/clerk', () => ({
  getAuthenticatedClient: async () => h.authorized ? { client_id: 'client' } : null,
}));
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => {
    h.createClient();
    const query = {
      select: (columns: string) => { h.select(columns); return query; },
      order: (column: string, options: unknown) => {
        h.order(column, options);
        return column === 'name' ? Promise.resolve({ data: h.feeds, error: h.error }) : query;
      },
    };
    return { from: () => query };
  },
}));

import { GET } from '@/app/api/dashboard/sources/route';
import { YOUTUBE_CHANNELS } from '@/lib/youtube/channels';

function feed(lifecycle_state: unknown, error_count: number, active = true) {
  return {
    id: 'feed', name: 'Publisher', url: 'https://publisher.test/feed/',
    credibility_tier: null, political_lean: null, source_weight: null,
    lifecycle_state, error_count, active,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.authorized = true;
  h.feeds = [];
  h.error = null;
});

describe('Sources dashboard reflects the ingestion lifecycle', () => {
  for (const state of ['active', 'probation']) {
    it.each([0, 5, 9])(`keeps a ${state} feed eligible below ten failures (%i)`, async (errors) => {
      h.feeds = [feed(state, errors)];
      const body = await (await GET()).json();
      expect(body.sources[0]).toMatchObject({ status: 'active', is_active: true, error_count: errors });
    });

    it.each([10, 12])(`reports a ${state} feed blocked at ten failures (%i)`, async (errors) => {
      h.feeds = [feed(state, errors)];
      const body = await (await GET()).json();
      expect(body.sources[0]).toMatchObject({ status: 'circuit_breaker', is_active: true });
    });
  }

  for (const state of ['candidate', 'manual_disabled', 'auto_retired', 'quarantined']) {
    it.each([0, 5, 10, 50])(`reports ${state} as paused despite historical failures (%i)`, async (errors) => {
      h.feeds = [feed(state, errors, false)];
      const body = await (await GET()).json();
      expect(body.sources[0]).toMatchObject({ status: 'paused', is_active: false, error_count: errors });
    });
  }

  it('reads the lifecycle rather than a conflicting compatibility flag', async () => {
    h.feeds = [feed('probation', 0, false), feed('manual_disabled', 12, true)];
    const body = await (await GET()).json();
    expect(body.sources.map((source: { status: string; is_active: boolean }) =>
      [source.status, source.is_active])).toEqual([['active', true], ['paused', false]]);
    expect(h.select.mock.calls[0]?.[0].split(',').map((column: string) => column.trim()))
      .toContain('lifecycle_state');
  });

  it.each([null, 'unknown'])('fails closed for an invalid lifecycle (%s)', async (state) => {
    h.feeds = [feed(state, 12)];
    expect((await (await GET()).json()).sources[0]).toMatchObject({ status: 'paused', is_active: false });
  });

  it('preserves the source metadata and YouTube response contract', async () => {
    h.feeds = [feed('active', 0)];
    const body = await (await GET()).json();
    expect(body.sources[0]).toMatchObject({
      id: 'feed', name: 'Publisher', url: 'https://publisher.test/feed/', type: 'RSS',
      credibility_tier: 2, political_lean: 0, source_weight: 0.6,
    });
    expect(body.youtube_channels).toEqual(YOUTUBE_CHANNELS.map(({ handle, name, tier }) => ({ handle, name, tier })));
    expect(h.order.mock.calls).toEqual([
      ['credibility_tier', { ascending: true }], ['name', { ascending: true }],
    ]);
  });

  it('denies an unauthenticated caller before accessing the database', async () => {
    h.authorized = false;
    const response = await GET();
    expect(response.status).toBe(401);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('reports a database failure without exposing credentials', async () => {
    h.error = { message: 'postgres://user:password@host/db' };
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await GET();
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain('SOURCE_LOOKUP_FAILED');
      expect(body).not.toContain('postgres://');
    } finally {
      logger.mockRestore();
    }
  });
});
