import { NextRequest } from 'next/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — hoisted so the factories are safe to reference from vi.mock()
// ---------------------------------------------------------------------------
//
// These tests exercise the REAL getCurrentClientOrThrow(). Only its two
// external dependencies are mocked: Clerk's auth() and the service-role
// Supabase client. That way the assertions verify the actual guard logic
// (pending / unknown / inactive / lookup failure) rather than a stand-in.

type QueryResult = { data: unknown; error: unknown; count?: number };

const h = vi.hoisted(() => {
  const state = {
    // Controls what Clerk's auth() resolves to.
    userId: null as string | null,
    authThrows: false,
    // Controls the clients-table lookups performed by getCurrentClientOrThrow.
    // Consumed in order, one entry per .from('clients') call, so the legacy
    // fallback path (status column missing -> second query) can be modelled.
    // The final entry repeats if more lookups occur.
    clientsResults: [{ data: null, error: null }] as QueryResult[],
    clientsLookupCount: 0,
    // Every table name passed to .from(), in call order.
    fromCalls: [] as string[],
    rpcCalls: [] as string[],
    // How many times the route/auth layer constructed a service-role client.
    createServiceClientCalls: 0,
  };

  const CHAIN_METHODS = [
    'select', 'eq', 'neq', 'not', 'gt', 'gte', 'lt', 'lte',
    'order', 'limit', 'range', 'in', 'or', 'filter', 'contains', 'abortSignal',
  ];

  // A thenable query builder: routes `await` the builder directly, and the
  // auth layer terminates with .maybeSingle().
  function makeBuilder(result: QueryResult) {
    const builder: Record<string, unknown> = {};
    for (const method of CHAIN_METHODS) {
      builder[method] = () => builder;
    }
    builder.maybeSingle = async () => result;
    builder.single = async () => result;
    builder.then = (onFulfilled: unknown, onRejected: unknown) =>
      Promise.resolve(result).then(
        onFulfilled as never,
        onRejected as never
      );
    return builder;
  }

  const emptyResult: QueryResult = { data: [], error: null, count: 0 };

  return {
    state,
    createServiceClient: () => {
      state.createServiceClientCalls += 1;
      return {
        rpc:(name:string)=>{state.rpcCalls.push(name);return makeBuilder(emptyResult);},
        from: (table: string) => {
          state.fromCalls.push(table);
          if (table !== 'clients') return makeBuilder(emptyResult);

          const index = Math.min(state.clientsLookupCount, state.clientsResults.length - 1);
          state.clientsLookupCount += 1;
          return makeBuilder(state.clientsResults[index]);
        },
      };
    },
    auth: async () => {
      if (state.authThrows) throw new Error('clerk unavailable');
      return { userId: state.userId };
    },
  };
});

vi.mock('@clerk/nextjs/server', () => ({ auth: h.auth }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.createServiceClient }));

// ---------------------------------------------------------------------------
// Imports under test (after mocks)
// ---------------------------------------------------------------------------

import { GET as getArticles } from '@/app/api/dashboard/articles/route';
import { GET as getIec } from '@/app/api/dashboard/iec/route';
import { GET as getIecArticles } from '@/app/api/dashboard/iec-articles/route';
import { GET as getBluesky } from '@/app/api/dashboard/social/bluesky/route';
import { GET as getMe } from '@/app/api/dashboard/me/route';
import { GET as searchEntities } from '@/app/api/entities/search/route';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const APPROVED_CLIENT = {
  id: 'client-1',
  name: 'Test Client',
  email: 'test@example.com',
  plan: 'pro',
  entity_limit: 10,
  is_active: true,
  status: 'approved',
};

function setSignedOut() {
  h.state.userId = null;
  h.state.authThrows = false;
}

function setSignedInWithClient(row: unknown, error: unknown = null) {
  h.state.userId = 'user_123';
  h.state.authThrows = false;
  h.state.clientsResults = [{ data: row, error }];
}

/**
 * Models a database that predates the clients.status column: the first lookup
 * fails with a missing-column error, and getCurrentClientOrThrow retries
 * without status, falling back to the is_active check.
 */
function setSignedInLegacySchema(row: unknown) {
  h.state.userId = 'user_123';
  h.state.authThrows = false;
  h.state.clientsResults = [
    { data: null, error: { code: '42703', message: 'column clients.status does not exist' } },
    { data: row, error: null },
  ];
}

/** Tables the guard itself is allowed to touch before authorization succeeds. */
const AUTH_TABLES = new Set(['clients']);

/**
 * Expected createServiceClient() call counts.
 *
 * getCurrentClientOrThrow reaches findClientByClerkUserId only after Clerk has
 * produced a userId, and that function builds exactly one service-role client
 * which it reuses for both the with-status and without-status lookups
 * (lib/auth/get-client.ts). So:
 *
 *   NONE     no Clerk session, or Clerk itself failing — the guard throws first
 *   AUTH     a signed-in but rejected client — authorization queried, route did not run
 *   AUTH_AND_ROUTE  an approved client — authorization plus the route's own data client
 */
const NONE = 0;
const AUTH = 1;
const AUTH_AND_ROUTE = 2;

function routeTablesTouched(): string[] {
  return [...h.state.fromCalls.filter((t) => !AUTH_TABLES.has(t)),...h.state.rpcCalls.map(name=>'rpc:'+name)];
}

/**
 * A Request whose url getter throws. If a handler parses the URL before
 * authorizing, the thrown error surfaces instead of the auth response.
 */
function poisonedRequest(): Request {
  return {
    get url(): string {
      throw new Error('URL_PARSED_BEFORE_AUTHORIZATION');
    },
  } as unknown as Request;
}

function plainRequest(url = 'http://localhost/api/dashboard/articles'): Request {
  return new Request(url);
}

type RouteCase = {
  name: string;
  call: () => Promise<Response>;
  /** Table the handler reads once authorized. */
  dataTable?: string;
  dataRpc?: string;
  /**
   * The response contract an approved client must still receive. Guarding a
   * route is only correct if it does not change the shape returned to a user
   * who is entitled to the data, so every route asserts its own body against
   * the empty-result fixture.
   */
  assertApprovedBody: (body: unknown) => void;
};

const IEC_TOP_LEVEL_KEYS = [
  'days_to_window',
  'election_dates',
  'election_facts',
  'hours_to_window',
  'iec_articles',
  'parties',
  'provinces',
];

const IEC_PARTY_ABBRS = ['ANC', 'DA', 'MK', 'EFF', 'IFP', 'FF+', 'PA', 'ActionSA', 'Rise'];

const ROUTES: RouteCase[] = [
  {
    name: 'dashboard/articles',
    call: () => getArticles(plainRequest()),
    dataTable: 'articles',
    assertApprovedBody: (body) => {
      expect(body).toEqual({ articles: [], hasMore: false, page: 1 });
    },
  },
  {
    name: 'dashboard/iec',
    call: () => getIec(),
    dataTable: 'entities',
    assertApprovedBody: (body) => {
      const payload = body as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(IEC_TOP_LEVEL_KEYS);

      const parties = payload.parties as Array<Record<string, unknown>>;
      expect(parties).toHaveLength(9);
      expect(parties.map((party) => party.abbr)).toEqual(IEC_PARTY_ABBRS);

      // days_to_window / hours_to_window are derived from Date.now(), so assert
      // the type rather than a value that changes between runs.
      expect(typeof payload.days_to_window).toBe('number');
      expect(typeof payload.hours_to_window).toBe('number');
      expect(payload.iec_articles).toEqual([]);
    },
  },
  {
    name: 'dashboard/iec-articles',
    call: () => getIecArticles(plainRequest('http://localhost/api/dashboard/iec-articles')),
    dataTable: 'articles',
    assertApprovedBody: (body) => {
      expect(body).toEqual([]);
    },
  },
  {
    name: 'dashboard/social/bluesky',
    call: () => getBluesky(),
    dataTable: 'articles',
    assertApprovedBody: (body) => {
      expect(body).toEqual({ posts: [] });
    },
  },
  {
    name: 'entities/search',
    call: () => searchEntities(new NextRequest('http://localhost/api/entities/search?q=test')),
    dataRpc: 'search_canonical_entities',
    assertApprovedBody: (body) => {
      expect(body).toEqual([]);
    },
  },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  h.state.userId = null;
  h.state.authThrows = false;
  h.state.clientsResults = [{ data: null, error: null }];
  h.state.clientsLookupCount = 0;
  h.state.fromCalls = [];
  h.state.rpcCalls = [];
  h.state.createServiceClientCalls = 0;
});

describe.each(ROUTES)('$name — approved-client guard', (route) => {
  it('returns 401 UNAUTHENTICATED when there is no Clerk session', async () => {
    setSignedOut();

    const res = await route.call();

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'UNAUTHENTICATED' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(NONE);
  });

  it('returns 403 ONBOARDING_REQUIRED when the Clerk user maps to no client', async () => {
    setSignedInWithClient(null);

    const res = await route.call();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'ONBOARDING_REQUIRED' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('returns 403 PENDING_APPROVAL for a pending client', async () => {
    setSignedInWithClient({ ...APPROVED_CLIENT, status: 'pending' });

    const res = await route.call();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('returns 403 ACCESS_DENIED for a non-approved status', async () => {
    setSignedInWithClient({ ...APPROVED_CLIENT, status: 'suspended' });

    const res = await route.call();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'ACCESS_DENIED' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('returns 403 ACCESS_DENIED for an approved or active status with an explicit inactive flag', async () => {
    for (const status of ['approved', 'active']) {
      setSignedInWithClient({ ...APPROVED_CLIENT, status, is_active: false });

      const res = await route.call();

      expect(res.status, status).toBe(403);
      await expect(res.json()).resolves.toEqual({ error: 'ACCESS_DENIED' });
      expect(routeTablesTouched()).toEqual([]);
    }
  });

  it('keeps an approved client with no is_active value allowed', async () => {
    setSignedInWithClient({ ...APPROVED_CLIENT, is_active: null });

    const res = await route.call();

    expect(res.status).toBe(200);
  });

  it('returns 403 PENDING_APPROVAL for an inactive client on the legacy schema', async () => {
    // No status column present: the guard falls back to is_active.
    setSignedInLegacySchema({
      id: 'client-1',
      name: 'Legacy',
      email: null,
      plan: null,
      entity_limit: null,
      is_active: false,
    });

    const res = await route.call();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
    expect(routeTablesTouched()).toEqual([]);
    // Both legacy lookups share the one client built by findClientByClerkUserId.
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('returns 500 AUTH_LOOKUP_FAILED when the client lookup errors', async () => {
    setSignedInWithClient(null, { code: '08006', message: 'connection failure' });

    const res = await route.call();

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'AUTH_LOOKUP_FAILED' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('returns 401 UNAUTHENTICATED when Clerk itself throws', async () => {
    h.state.authThrows = true;

    const res = await route.call();

    // getCurrentClientOrThrow catches a Clerk failure and converts it to
    // AuthError(401, 'UNAUTHENTICATED') rather than surfacing a 500.
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'UNAUTHENTICATED' });
    expect(routeTablesTouched()).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(NONE);
  });

  it('issues no database query against route data tables before authorization succeeds', async () => {
    setSignedInWithClient({ ...APPROVED_CLIENT, status: 'pending' });

    await route.call();

    // The only table the guard may touch is clients, and the only service-role
    // client built is the authorization one — the route never got that far.
    expect(h.state.fromCalls.every((t) => AUTH_TABLES.has(t))).toBe(true);
    expect(h.state.rpcCalls).toEqual([]);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('reaches the existing handler logic and returns the unchanged body for an approved client', async () => {
    setSignedInWithClient(APPROVED_CLIENT);

    const res = await route.call();

    expect(res.status).toBe(200);
    if(route.dataTable)expect(h.state.fromCalls).toContain(route.dataTable);
    if(route.dataRpc)expect(h.state.rpcCalls).toContain(route.dataRpc);
    expect(h.state.createServiceClientCalls).toBe(AUTH_AND_ROUTE);
    route.assertApprovedBody(await res.json());
  });
});

describe('request parsing is not reachable before authorization', () => {
  const parsingRoutes = [
    { name: 'dashboard/articles', call: (r: Request) => getArticles(r) },
    { name: 'dashboard/iec-articles', call: (r: Request) => getIecArticles(r) },
  ];

  it.each(parsingRoutes)('$name does not parse the URL when unauthenticated', async ({ call }) => {
    setSignedOut();

    // If the handler read request.url before authorizing, this rejects with
    // URL_PARSED_BEFORE_AUTHORIZATION instead of returning a 401.
    const res = await call(poisonedRequest());

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'UNAUTHENTICATED' });
  });

  it.each(parsingRoutes)('$name does not parse the URL for a pending client', async ({ call }) => {
    setSignedInWithClient({ ...APPROVED_CLIENT, status: 'pending' });

    const res = await call(poisonedRequest());

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
  });
});

describe('dashboard/me — approval boundary', () => {
  it('does not create a client for an unknown Clerk user', async () => {
    setSignedInWithClient(null);

    const res = await getMe();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'ONBOARDING_REQUIRED' });
    expect(h.state.fromCalls).toEqual(['clients']);
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });

  it('denies an inactive client on the production legacy schema', async () => {
    setSignedInLegacySchema({
      id: 'client-1',
      name: 'Pending',
      email: null,
      plan: 'monitor',
      entity_limit: 30,
      is_active: false,
    });

    const res = await getMe();

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
  });

  it('returns the existing response contract for an approved client', async () => {
    setSignedInWithClient(APPROVED_CLIENT);

    const res = await getMe();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      client_id: APPROVED_CLIENT.id,
      name: APPROVED_CLIENT.name,
      plan: APPROVED_CLIENT.plan,
      entity_limit: APPROVED_CLIENT.entity_limit,
    });
    expect(h.state.createServiceClientCalls).toBe(AUTH);
  });
});
