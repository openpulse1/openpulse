import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Route integration tests: multiple mocked feeds through the REAL route.
//
// These exercise the real handler, the real fleet assessment, the real bulk
// persistence and the real breaker policy. Only process boundaries are
// stubbed — fetchFeed, the Supabase client, the cron secret, the rate limiter
// and the classifier. Every Supabase call and every fetch attempt is recorded,
// so "one existence query per feed" and "no second HTTP attempt" are
// assertable facts rather than assertions about structure.
//
// Time is driven by a controlled clock (Date.now is stubbed) so the 240s run
// deadline can be crossed deterministically inside a unit test.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  /** Replaced per test by the controlled clock; the placeholder exists so the
   *  hoisted state has a stable shape. */
  const noop = () => {};
  const noExistingRows = () => [] as Array<{ url_hash: string }>;
  const noopAdvance = () => {};
  const state = {
    feeds: [] as Row[],
    window: '',
    history: [] as Row[],
    historyError: false,
    historyReadFailure: false,
    historyWriteError: false,
    historyReads: [] as Row[],
    historyWrites: [] as Row[],
    fetchResults: new Map<string, unknown>(),  // feedId -> items | Error
    fetchAdvanceMs: 0,                          // clock cost charged per fetch
    upsertAdvanceMs: 0,                         // clock cost charged per insert
    fetchCalls: [] as string[],
    existingHashes: new Set<string>(),
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    ledger: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    /** feedId -> whether begin_feed_breaker_cycle transitions it. */
    cooldownTransitions: new Map<string, boolean>(),
    /** RPC names that should return an error, to exercise health-write faults. */
    failingRpcs: new Set<string>(),
    entities: [] as Row[],
    entitiesError: null as unknown,
    /** Hashes the INSERT refuses, standing in for a genuine write race. */
    rejectHashes: new Set<string>(),
    failExistenceLookup: false,
    /** RPC names whose call NEVER settles unless its abort signal fires. */
    hangingRpcs: new Set<string>(),
    /** true when the existence lookup should hang instead of answering. */
    hangExistenceLookup: false,
    /** Every abort signal the route handed to the client. */
    signalsSeen: [] as AbortSignal[],
    /** Replaced per test; the placeholder keeps the state shape stable. */
    existingRows: noExistingRows as (vals: string[]) => Array<{ url_hash: string }>,
    /** Throws inside classification for an article whose title contains this. */
    classifyPoison: null as string | null,
    ops: [] as string[],                        // "articles.in", "articles.upsert", ...
    upsertRows: [] as Row[],
    advance: noopAdvance as (ms: number) => void,
  };

  /** Mirrors postgrest-js: a thenable builder carrying .abortSignal(), which
   *  the client hands to fetch. A hanging call settles ONLY when aborted, so a
   *  test that finishes proves the signal really reached the request. */
  const buildable = <T>(run: (signal?: AbortSignal) => Promise<T>) => {
    let signal: AbortSignal | undefined;
    const builder = {
      abortSignal(s: AbortSignal) { signal = s; state.signalsSeen.push(s); return builder; },
      then(ok: unknown, err: unknown) { return run(signal).then(ok as never, err as never); },
    };
    return builder;
  };

  // The rejection deliberately carries a connection string: a leak test then
  // proves the route reports the abort without echoing the driver message.
  const abortError = () => new Error('AbortError: postgres://u:p@h/db');
  const untilAborted = <T>(signal?: AbortSignal): Promise<T> => {
    if (!signal) return new Promise<T>(noop);    // no signal: hangs for ever
    if (signal.aborted) return Promise.reject(abortError());
    let fail: (e: Error) => void = noop;
    const pending = new Promise<T>((_resolve, reject) => { fail = reject; });
    signal.addEventListener('abort', () => fail(abortError()), { once: true });
    return pending;
  };

  const rpcResult = async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'acquire_cron_execution') {
      state.ledger.push({ fn, args });
      return {
        data: [{
          out_outcome: 'acquired',
          out_execution_id: '11111111-1111-1111-1111-111111111111',
          out_window: state.window,
          out_attempt: 1,
        }],
        error: null,
      };
    }
    if (fn === 'complete_cron_execution') {
      state.ledger.push({ fn, args });
      return { data: true, error: null };
    }
    state.rpcCalls.push({ fn, args });
    if (state.failingRpcs.has(fn)) {
      return { data: null, error: { message: 'write refused', name: 'PostgrestError' } };
    }
    if (fn === 'begin_feed_breaker_cycle') {
      const moved = state.cooldownTransitions.get(String(args.p_feed_id)) === true;
      return {
        data: [{
          out_transitioned: moved,
          out_lifecycle_state: moved ? 'probation' : 'active',
          out_reset_cycle_count: 1,
        }],
        error: null,
      };
    }
    return { data: null, error: null };
  };

  const rpc = (fn: string, args: Record<string, unknown>) =>
    buildable(async (signal) => {
      if (state.hangingRpcs.has(fn)) {
        state.rpcCalls.push({ fn, args });
        return untilAborted(signal);
      }
      return rpcResult(fn, args);
    });

  const pickHash = (r: Row) => ({ url_hash: r.url_hash });

  const selectHistoryRow = (filters: Row, before: string) =>
    state.history
      .filter(row => Object.entries(filters).every(([key, value]) => row[key] === value)
        && (!before || Date.parse(String(row.scheduled_window)) < Date.parse(before)))
      .sort((a, b) => Date.parse(String(b.scheduled_window)) - Date.parse(String(a.scheduled_window)))[0] ?? null;

  const from = (table: string) => {
    if (table === 'cron_job_executions') {
      const filters: Row = {};
      let before = '';
      let change: Row | undefined;
      const ledgerQuery = {
        select: () => ledgerQuery,
        eq: (column: string, value: unknown) => { filters[column] = value; return ledgerQuery; },
        lt: (_column: string, value: string) => { before = value; return ledgerQuery; },
        order: () => ledgerQuery,
        limit: () => ledgerQuery,
        update: (value: Row) => { change = value; return ledgerQuery; },
        abortSignal: () => ledgerQuery,
        maybeSingle: async () => {
          if (change) {
            state.historyWrites.push({ ...filters, ...change });
            if (state.historyWriteError) return { data: null, error: { message: 'fixture update refused' } };
            state.history.push({ ...filters, ...change, scheduled_window: state.window });
            return { data: { id: filters.id }, error: null };
          }
          state.historyReads.push({ ...filters, before });
          if (state.historyReadFailure) throw new Error('fixture transport refused');
          if (state.historyError) return { data: null, error: { message: 'fixture lookup refused' } };
          return { data: selectHistoryRow(filters, before), error: null };
        },
      };
      return ledgerQuery;
    }
    const builder: Record<string, unknown> = {};
    for (const m of ['order', 'limit', 'update']) builder[m] = () => builder;
    builder.select = () => { state.ops.push(`${table}.select`); return builder; };
    // entities is read once per run via .select('*').eq('active', true).
    builder.eq = () => builder;
    builder.then = (ok: unknown, err: unknown) =>
      Promise.resolve(
        table === 'entities'
          ? { data: state.entities, error: state.entitiesError }
          : { data: null, error: null }
      ).then(ok as never, err as never);
    const runIn = async (vals: string[], signal?: AbortSignal) => {
      state.ops.push(`${table}.in`);
      if (table === 'rss_feeds') return { data: state.feeds, error: null };
      if (state.hangExistenceLookup) return untilAborted(signal);
      if (state.failExistenceLookup) return { data: null, error: { message: 'lookup refused' } };
      return { data: state.existingRows(vals), error: null };
    };
    builder.in = (_col: string, vals: string[]) =>
      buildable((signal) => runIn(vals, signal));
    builder.upsert = (rows: Row[]) => {
      state.ops.push(`${table}.upsert`);
      if (state.upsertAdvanceMs) state.advance(state.upsertAdvanceMs);
      state.upsertRows.push(...rows);
      // The unique constraint is the final arbiter: a row it refuses simply
      // does not come back, which is what ignoreDuplicates produces.
      const inserted = rows
        .filter((r) => !state.rejectHashes.has(String(r.url_hash)))
        .map(pickHash);
      const runSelect = async () => ({ data: inserted, error: null });
      return { select: () => buildable(runSelect) };
    };
    return builder;
  };

  return { state, client: { rpc, from } };
});

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
vi.mock('@/lib/redis/rate-limit', () => ({
  getClientIp: () => '203.0.113.1',
  checkRateLimit: async () => ({ allowed: true, resetAt: 0 }),
}));
vi.mock('@/lib/ai/keyword-classifier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/keyword-classifier')>();
  return {
    ...actual,
    classifyArticleFields: (
      title: string | null, summary: string | null, content: string | null, entities: never
    ) => {
      if (h.state.classifyPoison && title?.includes(h.state.classifyPoison)) {
        throw new Error(`classifier blew up on: ${content}`);
      }
      return actual.classifyArticleFields(title, summary, content, entities);
    },
  };
});
vi.mock('@/lib/ingestion/rss', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ingestion/rss')>();
  return {
    ...actual,
    fetchFeed: async (feed: { id: string }) => {
      h.state.fetchCalls.push(feed.id);
      if (h.state.fetchAdvanceMs) h.state.advance(h.state.fetchAdvanceMs);
      const r = h.state.fetchResults.get(feed.id);
      if (r instanceof Error) throw r;
      return r ?? [];
    },
  };
});

import { GET } from '@/app/api/ingest/rss/route';
import { generateUrlHash } from '@/lib/ingestion/rss';
import { RUN_DEADLINE_MS, RUN_RESERVE_MS, LEDGER_RESERVE_MS } from '@/lib/ingestion/rss-run';
import { NextRequest } from 'next/server';

const req = () => new NextRequest('https://app.test/api/ingest/rss', { method: 'GET' });

const feed = (id: string, over: Row = {}): Row => ({
  id, name: `feedname-${id}`, url: `https://pub-${id}.example/rss`, source_tier: 1,
  active: true, lifecycle_state: 'active', error_count: 0, reset_cycle_count: 0,
  circuit_breaker_tripped_at: null, last_fetched_at: null, ...over,
});

const item = (n: number, hoursAgo = 1) => ({
  title: `Parliament debate ${n}`,
  url: `https://pub.example/article-${n}`,
  content: 'The ANC and DA responded in parliament today.',
  author: null,
  published_at: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
  source_feed_id: 'x', source_name: 'n', source_tier: 1,
});

/** Passes shouldDiscardArticle: sport terms, zero political signal. */
const junk = () => ({
  ...item(999),
  title: 'Springboks name touring squad',
  content: 'Rugby squad news ahead of the tour.',
});

const tripped = { error_count: 12, circuit_breaker_tripped_at: new Date().toISOString() };

let virtualNow = 0;
beforeEach(() => {
  h.state.feeds = [];
  h.state.history = [];
  h.state.historyError = false;
  h.state.historyReadFailure = false;
  h.state.historyWriteError = false;
  h.state.historyReads = [];
  h.state.historyWrites = [];
  h.state.fetchResults = new Map();
  h.state.fetchAdvanceMs = 0;
  h.state.upsertAdvanceMs = 0;
  h.state.fetchCalls = [];
  h.state.existingHashes = new Set();
  h.state.rpcCalls = []; h.state.ledger = []; h.state.ops = []; h.state.upsertRows = [];
  h.state.cooldownTransitions = new Map();
  h.state.failingRpcs = new Set();
  h.state.classifyPoison = null;
  h.state.entitiesError = null;
  h.state.rejectHashes = new Set();
  h.state.failExistenceLookup = false;
  h.state.hangingRpcs = new Set();
  h.state.hangExistenceLookup = false;
  h.state.signalsSeen = [];
  h.state.existingRows = (vals: string[]) =>
    vals.filter((v) => h.state.existingHashes.has(v)).map((v) => ({ url_hash: v }));
  // One real-shaped entity, so a run that stores political articles also
  // stores their entity_mentions — which is what makes them visible.
  h.state.entities = [{
    id: 'ent-anc', name: 'ANC', entity_type: 'political_party', active: true,
    keywords: ['ANC', 'African National Congress'],
  }];
  // Seeded from the REAL clock before the stub is installed: fixtures built at
  // module scope use real timestamps, and a virtual clock anchored elsewhere
  // would silently reinterpret every one of them.
  virtualNow = Date.now();
  h.state.window = new Date(virtualNow).toISOString();
  h.state.advance = (ms: number) => { virtualNow += ms; };
  vi.spyOn(Date, 'now').mockImplementation(() => virtualNow);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

const rpcFor = (fn: string) => h.state.rpcCalls.filter((c) => c.fn === fn);
const rpcNames = () => h.state.rpcCalls.map((c) => c.fn);
const serviced = () =>
  h.state.ledger.some((l) => l.fn === 'complete_cron_execution' && l.args.p_succeeded === true);

// ---------------------------------------------------------------------------

describe('fleet counts', () => {
  it('reports configured / attempted / succeeded / errored accurately', async () => {
    h.state.feeds = [feed('a'), feed('b'), feed('c')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', [item(2)]);
    h.state.fetchResults.set('c', new Error('RSS_HTTP_404'));

    const body = await (await GET(req())).json();
    expect(body.feeds_configured).toBe(3);
    expect(body.feeds_eligible).toBe(3);
    expect(body.feeds_attempted).toBe(3);
    expect(body.feeds_succeeded).toBe(2);
    expect(body.feeds_errored).toBe(1);
    expect(body.feeds_blocked).toBe(0);
    expect(body.feeds_unattempted).toBe(0);
    expect(body.health).toBe('warning');
    expect(body.code).toBe('PARTIAL_SUCCESS');
  });

  it('fails the third consecutive error for one feed', async () => {
    h.state.feeds = [feed('a'),feed('b',{error_count:2})];
    h.state.fetchResults.set('a',[item(1)]);
    h.state.fetchResults.set('b',new Error('RSS_HTTP_404'));
    const body=await (await GET(req())).json();
    expect(body.health).toBe('degraded');
    expect(body.failedSources).toEqual([{source:'feedname-b',code:'HTTP_404_GONE'}]);
  });

  it('counts a breaker-blocked feed as blocked, never as attempted or errored', async () => {
    h.state.feeds = [feed('a'), feed('b', tripped)];
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.feeds_configured).toBe(2);
    expect(body.feeds_blocked).toBe(1);
    expect(body.feeds_attempted).toBe(1);
    expect(body.feeds_errored).toBe(0);
    expect(body.health).toBe('healthy');
    expect(h.state.fetchCalls).toEqual(['a']);
  });

  it('reports config_error and services the window when nothing is configured', async () => {
    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.health).toBe('config_error');
    expect(body.code).toBe('NO_ACTIVE_FEEDS');
    // A retry cannot create feeds, so the window is serviced, not failed.
    expect(serviced()).toBe(true);
  });

  it('reports fleet_unavailable when every configured feed is breaker-blocked', async () => {
    h.state.feeds = [feed('a', tripped), feed('b', tripped)];
    const body = await (await GET(req())).json();
    expect(body.health).toBe('fleet_unavailable');
    expect(body.code).toBe('FLEET_UNAVAILABLE');
    expect(body.feeds_attempted).toBe(0);
    expect(body.feeds_blocked).toBe(2);
    expect(serviced()).toBe(true);
  });
});

describe('no second HTTP attempt for a terminal fleet verdict', () => {
  it('makes zero fetch attempts when the fleet is unavailable', async () => {
    h.state.feeds = [feed('a', tripped), feed('b', tripped)];
    await GET(req());
    expect(h.state.fetchCalls).toEqual([]);
  });

  it('makes zero fetch attempts when nothing is configured', async () => {
    await GET(req());
    expect(h.state.fetchCalls).toEqual([]);
  });

  it('fetches each feed exactly once when the whole fleet fails', async () => {
    h.state.feeds = [feed('a'), feed('b'), feed('c')];
    h.state.fetchResults.set('a', new Error('RSS_HTTP_404'));
    h.state.fetchResults.set('b', new Error('RSS_HTTP_403'));
    h.state.fetchResults.set('c', new Error('Unexpected close tag'));

    const res = await GET(req());
    const body = await res.json();
    expect(body.health).toBe('fleet_failed');
    expect(h.state.fetchCalls.sort()).toEqual(['a', 'b', 'c']);
    // Terminal for the window: 200 and serviced, so no scheduler re-runs it.
    expect(res.status).toBe(200);
    expect(serviced()).toBe(true);
  });

  it('fetches each feed exactly once when the fleet fails systemically', async () => {
    h.state.feeds = ['a', 'b', 'c', 'd'].map((i) => feed(i));
    for (const i of ['a', 'b', 'c', 'd']) {
      h.state.fetchResults.set(i, new Error('Invalid IP address: undefined'));
    }
    const body = await (await GET(req())).json();
    expect(body.health).toBe('systemic_failure');
    expect(h.state.fetchCalls.sort()).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('breaker policy per outcome', () => {
  it('a systemic verdict suppresses every health transition', async () => {
    h.state.feeds = ['a', 'b', 'c', 'd'].map((i) => feed(i));
    for (const i of ['a', 'b', 'c', 'd']) {
      h.state.fetchResults.set(i, new Error('Invalid IP address: undefined'));
    }
    const body = await (await GET(req())).json();
    expect(body.systemic).toBe(true);
    expect(body.dominant_error_code).toBe('LOOKUP_CONTRACT_ERROR');
    expect(rpcNames()).not.toContain('record_feed_fetch_failure');
    expect(rpcNames()).not.toContain('record_feed_fetch_success');
    expect(rpcNames()).not.toContain('quarantine_feed');
  });

  it('an internal error never penalises its feed, even as the only feed', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', new Error('something entirely unrecognised'));
    const body = await (await GET(req())).json();
    expect(body.systemic).toBe(false);   // 1 feed is below the systemic floor
    expect(body.health).toBe('fleet_failed');
    expect(rpcNames()).not.toContain('record_feed_fetch_failure');
  });

  it('a source-local failure increments that feed through the atomic RPC', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', new Error('RSS_HTTP_404'));

    await GET(req());
    const fails = rpcFor('record_feed_fetch_failure');
    expect(fails).toHaveLength(1);
    expect(fails[0]!.args).toMatchObject({
      p_feed_id: 'b', p_error_code: 'HTTP_404_GONE', p_threshold: 10, p_max_cycles: 3,
    });
  });

  it('a successful fetch resets that feed through the success RPC', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', new Error('RSS_HTTP_404'));

    await GET(req());
    const oks = rpcFor('record_feed_fetch_success');
    expect(oks).toHaveLength(1);
    expect(oks[0]!.args).toEqual({ p_feed_id: 'a', p_required: 2 });
  });

  it('an SSRF rejection quarantines the feed instead of stepping its breaker', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', new Error('REMOTE_ADDRESS_BLOCKED'));

    await GET(req());
    const q = rpcFor('quarantine_feed');
    expect(q).toHaveLength(1);
    expect(q[0]!.args.p_feed_id).toBe('b');
    expect(String(q[0]!.args.p_reason)).toContain('SSRF_REJECTED');
    expect(rpcFor('record_feed_fetch_failure')).toHaveLength(0);
  });

  it('quarantine still applies while a systemic verdict suppresses everything else', async () => {
    // 4 internal + 1 SSRF: dominant share 4/5 = 0.80, failure rate 1.0 -> systemic.
    const ids = ['a', 'b', 'c', 'd', 'e'];
    h.state.feeds = ids.map((i) => feed(i));
    for (const i of ['a', 'b', 'c', 'd']) {
      h.state.fetchResults.set(i, new Error('Invalid IP address: undefined'));
    }
    h.state.fetchResults.set('e', new Error('REMOTE_HOST_BLOCKED'));

    const body = await (await GET(req())).json();
    expect(body.systemic).toBe(true);
    expect(rpcFor('quarantine_feed')).toHaveLength(1);
    expect(rpcFor('record_feed_fetch_failure')).toHaveLength(0);
    expect(rpcFor('record_feed_fetch_success')).toHaveLength(0);
  });

  it('a health-write failure does not fail the run', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.failingRpcs.add('record_feed_fetch_success');

    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.articles_saved).toBe(1);   // the articles are already safe
    expect(body.health_write_failures).toBe(1);
  });
});

describe('bulk persistence', () => {
  it('issues ONE existence query for the whole RUN, never one per feed or item', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', Array.from({ length: 20 }, (_, i) => item(i)));
    h.state.fetchResults.set('b', Array.from({ length: 15 }, (_, i) => item(100 + i)));

    const body = await (await GET(req())).json();
    expect(body.articles_saved).toBe(35);
    // Existence is resolved once, before the ceiling is allocated.
    expect(h.state.ops.filter((o) => o === 'articles.in')).toHaveLength(1);
    expect(h.state.ops.filter((o) => o === 'articles.upsert')).toHaveLength(2);
  });

  it('counts already-present hashes as duplicates without inserting them', async () => {
    h.state.feeds = [feed('a')];
    const items = [item(1), item(2), item(3)];
    h.state.fetchResults.set('a', items);
    h.state.existingHashes = new Set([generateUrlHash(items[0]!.url), generateUrlHash(items[1]!.url)]);

    const body = await (await GET(req())).json();
    expect(body.duplicates).toBe(2);
    expect(body.articles_saved).toBe(1);
    expect(h.state.upsertRows).toHaveLength(1);
    expect(body.health).toBe('healthy');
  });

  it('treats an all-duplicate run as healthy and skips the insert entirely', async () => {
    h.state.feeds = [feed('a')];
    const items = [item(1), item(2)];
    h.state.fetchResults.set('a', items);
    h.state.existingHashes = new Set(items.map((i) => generateUrlHash(i.url)));

    const body = await (await GET(req())).json();
    expect(body.articles_saved).toBe(0);
    expect(body.duplicates).toBe(2);
    expect(body.health).toBe('healthy');
    expect(h.state.ops.filter((o) => o === 'articles.upsert')).toHaveLength(0);
    expect(rpcFor('record_feed_fetch_success')).toHaveLength(1);
  });

  it('separates fetched from excluded-by-age and never counts age as an error', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 1), item(2, 100), item(3, 200)]);

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(3);
    expect(body.excluded_by_age).toBe(2);
    expect(body.processed).toBe(1);
    expect(body.articles_saved).toBe(1);
    expect(body.feeds_errored).toBe(0);
    expect(body.health).toBe('healthy');
  });

  it('discards junk before it consumes run-cap budget', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [junk(), item(1)]);

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(2);
    expect(body.discarded).toBe(1);
    expect(body.processed).toBe(1);
    expect(body.articles_saved).toBe(1);
  });

  it('reports healthy_no_items when every feed answers correctly with nothing', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', []);
    h.state.fetchResults.set('b', []);

    const body = await (await GET(req())).json();
    expect(body.health).toBe('healthy_no_items');
    expect(body.code).toBe('NO_ITEMS');
    expect(rpcFor('record_feed_fetch_success')).toHaveLength(2);
  });

  it('classifies exactly the newly saved articles', async () => {
    h.state.feeds = [feed('a')];
    const items = [item(1), item(2), item(3)];
    h.state.fetchResults.set('a', items);
    h.state.existingHashes = new Set([generateUrlHash(items[0]!.url)]);

    const body = await (await GET(req())).json();
    expect(body.articles_saved).toBe(2);
    expect(body.classified).toBe(2);
    expect(body.classification_pending).toBe(0);
  });
});

describe('run deadline, on a controlled clock', () => {
  // RUN_DEADLINE_MS 240s. Fetch+persist stop at 220s (RUN_RESERVE_MS); the
  // lifecycle tail stops at 235s (LEDGER_RESERVE_MS).
  const persistBudget = RUN_DEADLINE_MS - RUN_RESERVE_MS;
  const tailBudget = RUN_DEADLINE_MS - LEDGER_RESERVE_MS;

  it('persists normally while the run stays inside its budget', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchAdvanceMs = 30_000;
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', [item(2)]);

    const body = await (await GET(req())).json();
    expect(body.duration_ms).toBeLessThan(persistBudget);
    expect(body.left_unprocessed).toBe(0);
    expect(body.articles_saved).toBe(2);
    expect(body.health).toBe('healthy');
    expect(body.capacity_exhausted).toBe(false);
  });

  it('stops persisting once the deadline passes and reports left_unprocessed', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchAdvanceMs = 112_000;              // 224s: past persist, inside tail
    h.state.fetchResults.set('a', [item(1), item(2)]);
    h.state.fetchResults.set('b', [item(3)]);

    const body = await (await GET(req())).json();
    expect(body.feeds_attempted).toBe(2);
    expect(body.fetched).toBe(3);
    expect(body.left_unprocessed).toBe(3);
    expect(body.processed).toBe(0);
    expect(body.articles_saved).toBe(0);
    expect(h.state.ops.filter((o) => o === 'articles.upsert')).toHaveLength(0);
    // Running out of time is not a feed's fault, and it is NOT a healthy run.
    expect(rpcFor('record_feed_fetch_failure')).toHaveLength(0);
    expect(body.feeds_errored).toBe(0);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('CAPACITY_EXHAUSTED');
    expect(body.capacity_exhausted).toBe(true);
    expect(serviced()).toBe(true);
  });

  it('hands back unclaimed feeds as unattempted rather than as failures', async () => {
    h.state.feeds = [feed('a'), feed('b'), feed('c')];
    h.state.fetchAdvanceMs = 112_000;
    for (const i of ['a', 'b', 'c']) h.state.fetchResults.set(i, [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.feeds_attempted).toBe(2);
    expect(body.feeds_unattempted).toBe(1);
    expect(body.feeds_errored).toBe(0);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('CAPACITY_EXHAUSTED');
    expect(h.state.fetchCalls).toHaveLength(2);
    // The unreached feed appears in no health RPC at all, while the two that
    // were reached still reset.
    expect(rpcFor('record_feed_fetch_failure')).toHaveLength(0);
    expect(rpcFor('record_feed_fetch_success').map((c) => c.args.p_feed_id).sort())
      .toEqual(['a', 'b']);
    expect(h.state.rpcCalls.some((c) => c.args.p_feed_id === 'c')).toBe(false);
  });

  it('abandons the lifecycle tail past its own deadline and COUNTS the skips', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchAdvanceMs = 120_000;              // 240s: past the tail deadline too
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', [item(2)]);

    const body = await (await GET(req())).json();
    expect(body.duration_ms).toBeGreaterThanOrEqual(tailBudget);
    expect(body.health_writes_applied).toBe(0);
    expect(body.health_write_failures).toBe(2);
    expect(rpcFor('record_feed_fetch_success')).toHaveLength(0);
    // An abandoned tail is never silent: the next run reads stale health.
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
    expect(serviced()).toBe(true);
  });
});

describe('capacity verdict', () => {
  it('reports CAPACITY_EXHAUSTED when the run ceiling drops items', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', Array.from({ length: 50 }, (_, i) => item(i)));
    // 50 items per feed is the per-feed cap, so force the run cap instead.
    h.state.feeds = ['a', 'b', 'c', 'd', 'e'].map((i) => feed(i));
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      h.state.fetchResults.set(id, Array.from({ length: 50 }, (_, i) => item(Number(`${id.charCodeAt(0)}${i}`))));
    }
    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(250);
    expect(body.excluded_by_run_cap).toBe(50);      // 250 offered, 200 ceiling
    expect(body.processed).toBe(200);
    expect(body.capacity_exhausted).toBe(true);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('CAPACITY_EXHAUSTED');
  });

  it('a clean full run is not capacity exhausted', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', [item(2)]);
    const body = await (await GET(req())).json();
    expect(body.capacity_exhausted).toBe(false);
    expect(body.health).toBe('healthy');
  });
});

describe('fair allocation across feeds', () => {
  it('a duplicate-heavy early feed cannot starve a later feed with new articles', async () => {
    // The starvation shape: feed A always returns a full 50 items that are
    // already stored, feed Z returns 3 genuinely new ones. Under order-based
    // allocation the early feeds consumed the ceiling every single run and Z
    // was never reached — permanently, because the order never changes.
    const hogs = ['a', 'b', 'c', 'd', 'e'];
    h.state.feeds = [...hogs.map((i) => feed(i)), feed('z')];
    const stored = new Set<string>();
    for (const id of hogs) {
      const items = Array.from({ length: 50 }, (_, i) => ({
        ...item(i), url: `https://pub.example/${id}-old-${i}`,
      }));
      for (const it of items) stored.add(generateUrlHash(it.url));
      h.state.fetchResults.set(id, items);
    }
    const fresh = [1, 2, 3].map((n) => ({ ...item(n), url: `https://pub.example/z-new-${n}` }));
    h.state.fetchResults.set('z', fresh);
    h.state.existingHashes = stored;

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(253);
    expect(body.articles_saved).toBe(3);            // every new article survived
    expect(h.state.upsertRows.map((r) => r.url).sort())
      .toEqual(fresh.map((f) => f.url).sort());
  });

  it('splits the ceiling evenly when every feed wants more than its share', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    h.state.feeds = ids.map((i) => feed(i));
    for (const id of ids) {
      h.state.fetchResults.set(id, Array.from({ length: 50 }, (_, i) => ({
        ...item(i), url: `https://pub.example/${id}-${i}`,
      })));
    }
    const body = await (await GET(req())).json();
    expect(body.processed).toBe(200);
    const perFeed = new Map<string, number>();
    for (const row of h.state.upsertRows) {
      const id = String(row.url).split('/').pop()!.split('-')[0]!;
      perFeed.set(id, (perFeed.get(id) ?? 0) + 1);
    }
    // 200 across 5 feeds: nobody is starved, nobody takes everything.
    expect([...perFeed.values()]).toEqual([40, 40, 40, 40, 40]);
  });
});

describe('breaker cooldown', () => {
  const cooled = {
    error_count: 12,
    circuit_breaker_tripped_at: new Date(Date.now() - 8 * 3600_000).toISOString(),
  };

  it('asks the database to start a new cycle for a cooled-down feed', async () => {
    h.state.feeds = [feed('a', cooled)];
    h.state.cooldownTransitions.set('a', true);
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    const calls = rpcFor('begin_feed_breaker_cycle');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toMatchObject({ p_feed_id: 'a', p_threshold: 10, p_cooldown_hours: 6 });
    expect(body.feeds_cooldown_started).toBe(1);
    expect(body.feeds_attempted).toBe(1);
    expect(body.feeds_blocked).toBe(0);
    expect(body.articles_saved).toBe(1);
  });

  it('does NOT fetch a feed the database declined to transition', async () => {
    h.state.feeds = [feed('a', cooled)];
    h.state.cooldownTransitions.set('a', false);
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(h.state.fetchCalls).toEqual([]);
    expect(body.feeds_cooldown_started).toBe(0);
    expect(body.feeds_blocked).toBe(1);
    expect(body.health).toBe('fleet_unavailable');
  });

  it('never asks to transition a feed still inside its cooldown', async () => {
    h.state.feeds = [feed('a', {
      error_count: 12, circuit_breaker_tripped_at: new Date().toISOString(),
    })];
    await GET(req());
    expect(rpcFor('begin_feed_breaker_cycle')).toHaveLength(0);
  });

  it('counts a failed cooldown transition as a health-write failure', async () => {
    h.state.feeds = [feed('a', cooled), feed('b')];
    h.state.failingRpcs.add('begin_feed_breaker_cycle');
    h.state.fetchResults.set('b', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.health_write_failures).toBeGreaterThanOrEqual(1);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
    expect(body.feeds_blocked).toBe(1);
  });
});

describe('lifecycle write failures are reported, never absorbed', () => {
  it('a failing success RPC degrades the run without failing the window', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.failingRpcs.add('record_feed_fetch_success');

    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.articles_saved).toBe(1);            // the articles are safe
    expect(body.health_write_failures).toBe(1);
    expect(body.health_writes_applied).toBe(0);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
    expect(serviced()).toBe(true);                  // and no fleet retry
  });

  it('a failing failure RPC degrades the run', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', new Error('RSS_HTTP_404'));
    h.state.failingRpcs.add('record_feed_fetch_failure');

    const body = await (await GET(req())).json();
    expect(body.health_write_failures).toBe(1);
    expect(body.health_writes_applied).toBe(1);     // the success RPC still landed
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
  });

  it('reports zero write failures on a clean run', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    const body = await (await GET(req())).json();
    expect(body.health_write_failures).toBe(0);
    expect(body.health_writes_applied).toBe(1);
  });
});

describe('response contract', () => {
  it('a healthy run reports healthy with the articles it saved', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', [item(2)]);

    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.health).toBe('healthy');
    expect(body.code).toBe('OK');
    expect(body.articles_saved).toBe(2);
  });

  it('emits aggregates only — no feed name, URL or article text', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);

    const text = await (await GET(req())).text();
    expect(text).not.toContain('feedname-a');
    expect(text).not.toContain('pub-a.example');
    expect(text).not.toContain('Parliament debate');
    expect(text).not.toContain('article-1');
  });
});


// ---------------------------------------------------------------------------
// Run-level deduplication, applied BEFORE the capacity ceiling.
// ---------------------------------------------------------------------------

describe('duplicates never consume the capacity ceiling', () => {
  /** A feed whose whole history is already stored, plus optional new items. */
  const history = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...item(i), url: `https://pub.example/${tag}-old-${i}` }));

  it('25 duplicate-heavy feeds with new articles only in the LATE feeds', async () => {
    // The exact shape that starved late feeds AND reported false exhaustion:
    // twenty-five feeds each returning fifty already-stored items, with the
    // only genuinely new articles arriving in the last three.
    const ids = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, '0')}`);
    h.state.feeds = ids.map((id) => feed(id));
    const stored = new Set<string>();
    for (const id of ids) {
      const old = history(id, 50);
      for (const it of old) stored.add(generateUrlHash(it.url));
      h.state.fetchResults.set(id, old);
    }
    const lateNew: string[] = [];
    for (const id of ids.slice(-3)) {
      // Newer than the history, so the per-feed cap keeps them.
      const fresh = [1, 2, 3, 4].map((n) => ({ ...item(n, 0.25), url: `https://pub.example/${id}-new-${n}` }));
      lateNew.push(...fresh.map((f) => f.url));
      h.state.fetchResults.set(id, [...h.state.fetchResults.get(id) as never[], ...fresh]);
    }
    h.state.existingHashes = stored;

    const body = await (await GET(req())).json();
    expect(body.feeds_attempted).toBe(25);
    expect(body.fetched).toBe(25 * 50 + 12);
    // The three late feeds offered 54 items each; the per-feed cap of 50 drops
    // their four OLDEST, which are duplicates that never reach the dedupe pass.
    expect(body.excluded_by_feed_cap).toBe(12);
    expect(body.duplicates).toBe(25 * 50 - 12);
    // All twelve new articles survived, from the LAST three feeds.
    expect(body.articles_saved).toBe(12);
    expect(h.state.upsertRows.map((r) => r.url).sort()).toEqual([...lateNew].sort());
    // 1250 duplicates did not consume any of the 200-item ceiling.
    expect(body.excluded_by_run_cap).toBe(0);
    // The per-feed cap trims older items by design; it is not lost capacity (20 Nov 2026 regression).
    expect(body.capacity_exhausted).toBe(false);
    expect(body.health).toBe('healthy');
    expect(body.failedSources ?? []).toEqual([]);
  });

  it('existing duplicates alone never report CAPACITY_EXHAUSTED', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    h.state.feeds = ids.map((i) => feed(i));
    const stored = new Set<string>();
    for (const id of ids) {
      const old = history(id, 50);
      for (const it of old) stored.add(generateUrlHash(it.url));
      h.state.fetchResults.set(id, old);
    }
    h.state.existingHashes = stored;

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(250);          // more than the 200 ceiling
    expect(body.duplicates).toBe(250);
    expect(body.excluded_by_run_cap).toBe(0);
    expect(body.capacity_exhausted).toBe(false);
    // The publishers answered correctly and every item was already stored:
    // nothing new, nothing wrong, and above all no false exhaustion.
    expect(body.health).toBe('healthy');
    expect(body.articles_saved).toBe(0);
    expect(h.state.ops.filter((o) => o === 'articles.upsert')).toHaveLength(0);
  });

  it('more than 200 genuinely NEW articles still degrades to CAPACITY_EXHAUSTED', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    h.state.feeds = ids.map((i) => feed(i));
    for (const id of ids) {
      h.state.fetchResults.set(id, Array.from({ length: 50 }, (_, i) => ({
        ...item(i), url: `https://pub.example/${id}-new-${i}`,
      })));
    }
    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(250);
    expect(body.duplicates).toBe(0);
    expect(body.excluded_by_run_cap).toBe(50);
    expect(body.capacity_exhausted).toBe(true);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('CAPACITY_EXHAUSTED');
  });

  it('collapses a story syndicated by two feeds, earliest feed winning', async () => {
    const shared = { ...item(7), url: 'https://pub.example/shared-story' };
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [shared]);
    h.state.fetchResults.set('b', [shared, item(9)]);

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(3);
    expect(body.articles_saved).toBe(2);
    expect(body.duplicates).toBe(1);
    // Exactly one row for the shared URL, and it belongs to the earlier feed.
    const sharedRows = h.state.upsertRows.filter((r) => r.url === shared.url);
    expect(sharedRows).toHaveLength(1);
    expect(sharedRows[0]!.source_feed_id).toBe('a');
  });

  it('keeps the database as the final arbiter of a real race', async () => {
    // Not in existingHashes (so it survives dedup) but refused by the insert.
    h.state.feeds = [feed('a')];
    const items = [item(1), item(2)];
    h.state.fetchResults.set('a', items);
    h.state.rejectHashes = new Set([generateUrlHash(items[0]!.url)]);

    const body = await (await GET(req())).json();
    expect(body.articles_saved).toBe(1);
    expect(body.duplicates).toBe(1);
  });

  it('a failed existence lookup still stores articles and degrades', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.failExistenceLookup = true;

    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.articles_saved).toBe(1);
    expect(body.dedupe_lookup_failures).toBe(1);
    expect(body.dedupe_lookup_failed).toBe(true);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('DEDUPE_LOOKUP_FAILED');
    // Terminal for the window: nothing is corrupted, so nobody re-runs it.
    expect(serviced()).toBe(true);
  });

  it('a SMALL duplicate run with a failed lookup cannot report healthy', async () => {
    // Well under the 200 ceiling, every article already stored, and every
    // insert refused by the unique constraint. Under the old contract this
    // reported `healthy` while the run had no idea what it already had.
    h.state.feeds = [feed('a'), feed('b')];
    const aItems = [1, 2, 3].map((n) => ({ ...item(n), url: `https://pub.example/a-${n}` }));
    const bItems = [4, 5, 6].map((n) => ({ ...item(n), url: `https://pub.example/b-${n}` }));
    h.state.fetchResults.set('a', aItems);
    h.state.fetchResults.set('b', bItems);
    h.state.existingHashes = new Set([...aItems, ...bItems].map((i) => generateUrlHash(i.url)));
    h.state.rejectHashes = new Set([...aItems, ...bItems].map((i) => generateUrlHash(i.url)));
    h.state.failExistenceLookup = true;

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(6);
    expect(body.processed).toBe(6);             // spent on articles it already had
    expect(body.articles_saved).toBe(0);
    expect(body.capacity_exhausted).toBe(false);
    expect(body.health).not.toBe('healthy');
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('DEDUPE_LOOKUP_FAILED');
    // The unique constraint remained the fallback: nothing was double-stored.
    expect(body.duplicates).toBe(6);
  });

  it('reports zero dedupe failures on a clean run', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    const body = await (await GET(req())).json();
    expect(body.dedupe_lookup_failures).toBe(0);
    expect(body.dedupe_lookup_failed).toBe(false);
    expect(body.health).toBe('healthy');
  });
});

// ---------------------------------------------------------------------------
// Probation policy.
// ---------------------------------------------------------------------------

describe('probation policy', () => {
  it.each([0, 4])('warns on a probation feed HTTP 403 with error_count %i', async (errorCount) => {
    h.state.feeds = [
      feed('p', { name: 'Nuusflits Politiek', lifecycle_state: 'probation', error_count: errorCount }),
      feed('a'),
    ];
    h.state.fetchResults.set('p', new Error('RSS_HTTP_403'));
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.health).toBe('warning');
    expect(body.code).toBe('PROBATION_FEED_FAILED');
    expect(body.failedSources).toEqual([{ source: 'Nuusflits Politiek', code: 'HTTP_403_FORBIDDEN' }]);
    expect(body.feeds_errored).toBe(1);
    expect(rpcFor('record_feed_fetch_failure').map(call => call.args)).toEqual([
      { p_feed_id: 'p', p_error_code: 'HTTP_403_FORBIDDEN', p_threshold: 10, p_max_cycles: 3 },
    ]);
  });

  it('warns when no feed succeeds and the sole failure is a probation feed', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' })];
    h.state.fetchResults.set('p', new Error('RSS_HTTP_403'));

    const body = await (await GET(req())).json();
    expect(body.health).toBe('warning');
    expect(body.code).toBe('PROBATION_FEED_FAILED');
  });

  it('keeps partial success degraded when active and probation feeds both fail', async () => {
    h.state.feeds = [
      feed('p', { lifecycle_state: 'probation', error_count: 4 }),
      feed('a', { error_count: 2 }),
      feed('b'),
    ];
    h.state.fetchResults.set('p', new Error('RSS_HTTP_403'));
    h.state.fetchResults.set('a', new Error('RSS_HTTP_404'));
    h.state.fetchResults.set('b', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('PARTIAL_SUCCESS');
    expect(body.failedSources).toEqual(expect.arrayContaining([
      { source: 'feedname-p', code: 'HTTP_403_FORBIDDEN' },
      { source: 'feedname-a', code: 'HTTP_404_GONE' },
    ]));
    expect(body.failedSources).toHaveLength(2);
  });

  it('keeps the existing transient warning when an active feed times out for the first time', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' }), feed('a')];
    h.state.fetchResults.set('p', [item(1)]);
    h.state.fetchResults.set('a', new Error('REMOTE_TIMEOUT'));

    const body = await (await GET(req())).json();
    expect(body.health).toBe('warning');
    expect(body.code).toBe('PARTIAL_SUCCESS');
    expect(body.failedSources).toEqual([{ source: 'feedname-a', code: 'TIMEOUT' }]);
  });

  it('keeps a probation failure degraded if the run also failed to record feed health', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' }), feed('a')];
    h.state.fetchResults.set('p', new Error('RSS_HTTP_403'));
    h.state.fetchResults.set('a', [item(1)]);
    h.state.failingRpcs.add('record_feed_fetch_failure');

    const body = await (await GET(req())).json();
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
  });

  it('keeps an internal fetch error degraded even when it occurs on the probation feed', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' }), feed('a')];
    h.state.fetchResults.set('p', new Error('Invalid IP address: undefined'));
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('PARTIAL_SUCCESS');
    expect(rpcFor('record_feed_fetch_failure')).toHaveLength(0);
  });

  it('caps a probation feed at 10 items while an active feed takes 50', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' }), feed('a')];
    h.state.fetchResults.set('p', Array.from({ length: 40 }, (_, i) => ({
      ...item(i), url: `https://pub.example/p-${i}`,
    })));
    h.state.fetchResults.set('a', Array.from({ length: 40 }, (_, i) => ({
      ...item(i), url: `https://pub.example/a-${i}`,
    })));

    const body = await (await GET(req())).json();
    expect(body.fetched).toBe(80);
    expect(body.excluded_by_feed_cap).toBe(30);   // 40 - 10 on probation only
    expect(body.processed).toBe(50);              // 10 probation + 40 active
    // A probation feed's ten-item limit is not a capacity failure.
    expect(body.health).toBe('healthy');
    expect(body.code).toBe('OK');
    expect(body.failedSources ?? []).toEqual([]);
    const perFeed = new Map<string, number>();
    for (const row of h.state.upsertRows) {
      const tag = String(row.url).split('/').pop()!.split('-')[0]!;
      perFeed.set(tag, (perFeed.get(tag) ?? 0) + 1);
    }
    expect(perFeed.get('p')).toBe(10);
    expect(perFeed.get('a')).toBe(40);
  });

  it('asks the database for a two-success promotion, never deciding locally', async () => {
    h.state.feeds = [feed('p', { lifecycle_state: 'probation' })];
    h.state.fetchResults.set('p', [item(1)]);
    await GET(req());
    const oks = rpcFor('record_feed_fetch_success');
    expect(oks).toHaveLength(1);
    expect(oks[0]!.args).toEqual({ p_feed_id: 'p', p_required: 2 });
  });
});

// ---------------------------------------------------------------------------
// Deterministic classification, inside the storing write.
// ---------------------------------------------------------------------------

describe('deterministic keyword classification', () => {
  it('stores entity_mentions in the SAME write as the article', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.entities_loaded).toBe(1);
    expect(body.classified).toBe(1);
    expect(h.state.upsertRows).toHaveLength(1);
    const row = h.state.upsertRows[0]!;
    // The dashboard requires non-empty entity_mentions; an article stored
    // without them is invisible until some later pass repairs it.
    expect(row.entity_mentions).toEqual([
      { entity_id: 'ent-anc', sentiment_score: 0, confidence: 0.3 },
    ]);
    expect(row.classifier_stage).toBe('keyword');
    expect(row.model_used).toBe('keyword-v1');
    expect(row.classifier_confidence).toBeCloseTo(0.3, 10);
    expect(body.health).toBe('healthy');
  });

  it('stores a non-political article as no_match, not as unprocessed', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [{
      ...item(1), title: 'Quarterly logistics update', content: 'Freight volumes rose.',
    }]);

    const body = await (await GET(req())).json();
    expect(h.state.upsertRows[0]!.classifier_stage).toBe('no_match');
    expect(h.state.upsertRows[0]!.entity_mentions).toEqual([]);
    expect(h.state.upsertRows[0]!.model_used).toBeNull();
    expect(body.classified).toBe(1);
    expect(body.classification_pending).toBe(0);
  });

  it('makes no LLM call at all', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    await GET(req());
    // classifier_stage 'llm' was written by a fire-and-forget call that had no
    // durability: a launch that never settled vanished without a record.
    expect(h.state.upsertRows.every((r) => r.classifier_stage !== 'llm')).toBe(true);
    expect(h.state.ops.filter((o) => o === 'articles.update')).toHaveLength(0);
  });

  it('still stores articles when entities cannot be loaded, and degrades', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1), item(2)]);
    h.state.entitiesError = { message: 'postgres://user:pw@host/db unreachable' };

    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.articles_saved).toBe(2);            // the articles are safe
    expect(h.state.upsertRows[0]!.classifier_stage).toBe('unprocessed');
    expect(body.entity_load_failed).toBe(true);
    expect(body.entities_loaded).toBe(0);
    expect(body.classification_pending).toBe(2);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('CLASSIFICATION_INCOMPLETE');
  });

  it('treats an empty entity table as a load failure rather than "nothing matched"', async () => {
    h.state.feeds = [feed('a')];
    h.state.entities = [];
    h.state.fetchResults.set('a', [item(1)]);

    const body = await (await GET(req())).json();
    expect(body.entity_load_failed).toBe(true);
    expect(body.classification_pending).toBe(1);
    expect(h.state.upsertRows[0]!.classifier_stage).toBe('unprocessed');
  });

  it('one unclassifiable article does not stop the others being stored', async () => {
    h.state.feeds = [feed('a')];
    h.state.classifyPoison = 'debate 2';
    h.state.fetchResults.set('a', [item(1), item(2), item(3)]);

    const body = await (await GET(req())).json();
    expect(body.articles_saved).toBe(3);
    expect(body.classification_errors).toBe(1);
    expect(body.classified).toBe(2);
    expect(body.classification_pending).toBe(1);
    expect(body.code).toBe('CLASSIFICATION_INCOMPLETE');
  });

  it('leaks no article text or driver message when classification fails', async () => {
    h.state.feeds = [feed('a')];
    h.state.classifyPoison = 'debate 1';
    h.state.entitiesError = { message: 'postgres://user:pw@host/db unreachable' };
    h.state.fetchResults.set('a', [item(1)]);

    const text = await (await GET(req())).text();
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('classifier blew up');
    expect(text).not.toContain('responded in parliament');
    expect(text).not.toContain('pub-a.example');
  });
});


// ---------------------------------------------------------------------------
// Real abortability. Each hanging call below settles ONLY when its abort
// signal fires, so a test that finishes at all is proof the signal reached the
// request — not proof that something stopped waiting for it.
// ---------------------------------------------------------------------------

describe('abort signals reach the client', () => {
  it('a never-settling lifecycle RPC terminates and is counted as a failure', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.hangingRpcs.add('record_feed_fetch_success');
    // The budget signal's timer runs on the real clock while the route's
    // deadline comes from the controlled one, so the run is walked to just
    // inside its tail deadline: the abort then fires in about a second of
    // real time instead of the full 235.
    h.state.fetchAdvanceMs = 219_000;    // inside the 220s persist deadline
    h.state.upsertAdvanceMs = 15_000;    // 234s, just inside the 235s tail

    // performance.now(), because Date.now is the CONTROLLED clock here and
    // would measure virtual time. This has to be REAL elapsed time: the claim
    // is that the request was cancelled, not that a counter moved.
    const started = performance.now();
    const res = await GET(req());
    const body = await res.json();
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(res.status).toBe(200);
    expect(body.articles_saved).toBe(1);         // the articles are still safe
    expect(body.health_writes_applied).toBe(0);
    expect(body.health_write_failures).toBe(1);
    expect(body.health).toBe('degraded');
    expect(body.code).toBe('HEALTH_WRITE_FAILED');
    expect(serviced()).toBe(true);
  });

  it('a never-settling existence lookup terminates and degrades', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.hangExistenceLookup = true;
    h.state.fetchAdvanceMs = 219_000;    // 1s of budget left for the lookup

    const started = performance.now();
    const body = await (await GET(req())).json();
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(body.dedupe_lookup_failures).toBe(1);
    expect(body.code).toBe('DEDUPE_LOOKUP_FAILED');
    expect(body.articles_saved).toBe(1);
  });

  it('hands a real AbortSignal to every lifecycle write and query', async () => {
    h.state.feeds = [feed('a'), feed('b')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('b', new Error('RSS_HTTP_404'));

    await GET(req());
    // existence lookup + insert + success RPC + failure RPC.
    expect(h.state.signalsSeen.length).toBeGreaterThanOrEqual(4);
    for (const sig of h.state.signalsSeen) {
      expect(sig).toBeInstanceOf(AbortSignal);
    }
  });

  it('leaks no driver message when an aborted write is reported', async () => {
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.hangingRpcs.add('record_feed_fetch_success');
    h.state.fetchAdvanceMs = 219_000;
    h.state.upsertAdvanceMs = 15_000;

    const text = await (await GET(req())).text();
    // The mock's abort rejection deliberately carries a connection string.
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('AbortError');
  });
});


describe('outage catch-up', () => {
  const hour = 3_600_000;
  const historyAt = (hoursAgo: number, marker: string | null = 'RSS_ITEMS_DRAINED') => ({
    job_key: 'ingest-rss', state: 'succeeded', error_code: marker,
    scheduled_window: new Date(Date.now() - hoursAgo * hour).toISOString(),
  });
  const run = async () => (await GET(req())).json() as Promise<Record<string, unknown>>;

  it('applies the ordinary age filter on a normal run and marks it after completion', async () => {
    h.state.history = [historyAt(0.5)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 1), item(2, 49)]);
    expect(await run()).toMatchObject({ catchup_state: 'normal', lookback_hours: 48, articles_saved: 1, excluded_by_age: 1 });
    expect(h.state.historyWrites).toMatchObject([{ job_key: 'ingest-rss', state: 'succeeded', error_code: 'RSS_ITEMS_DRAINED' }]);
    expect(h.state.fetchCalls).toEqual(['a']);
  });

  it('uses the last marked window with a two-hour margin after three days', async () => {
    h.state.history = [historyAt(1, null), historyAt(0), historyAt(-0.5), historyAt(96), historyAt(72)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 73), item(2, 75)]);
    expect(await run()).toMatchObject({ catchup_state: 'complete', lookback_hours: 74, articles_saved: 1, excluded_by_age: 1 });
    expect(h.state.historyReads).toEqual([{
      job_key: 'ingest-rss', state: 'succeeded', error_code: 'RSS_ITEMS_DRAINED', before: h.state.window,
    }]);
  });

  it('caps the lookback at 14 days and reports that the gap was longer', async () => {
    h.state.history = [historyAt(20 * 24)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 335), item(2, 337)]);
    expect(await run()).toMatchObject({
      catchup_state: 'complete', lookback_hours: 336, catchup_lookback_capped: true, articles_saved: 1,
    });
  });

  it('keeps 48 hours when the only history lacks proof', async () => {
    h.state.history = [historyAt(72, null)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 60)]);
    expect(await run()).toMatchObject({ catchup_state: 'history_unknown', lookback_hours: 48, articles_saved: 0 });
  });

  it.each(['historyError', 'historyReadFailure'] as const)('reports %s and keeps the prior checkpoint', async failure => {
    h.state[failure] = true;
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 60), item(2, 1)]);
    expect(await run()).toMatchObject({ catchup_state: 'history_read_failed', lookback_hours: 48, articles_saved: 1 });
    expect(h.state.historyWrites).toHaveLength(0);
  });

  it('keeps undated items and deduplicates in the backlog, before spending the feed cap', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a'), feed('b')];
    const oldUndated = { ...item(51, 60), published_at: null };
    const stored = Array.from({ length: 50 }, (_, i) => item(i + 1, 58));
    h.state.existingHashes = new Set(stored.map(entry => generateUrlHash(entry.url)));
    h.state.fetchResults.set('a', [...stored, oldUndated]);
    h.state.fetchResults.set('b', [oldUndated]);
    expect(await run()).toMatchObject({ catchup_state: 'complete', articles_saved: 1, duplicates: 51, excluded_by_feed_cap: 0 });
    expect(h.state.fetchCalls.sort()).toEqual(['a', 'b']);
    expect(h.state.upsertRows[0]?.url_hash).toBe(generateUrlHash(oldUndated.url));
  });

  it('completes catch-up while keeping the probation cap at ten', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a'), feed('trial', { lifecycle_state: 'probation' })];
    h.state.fetchResults.set('a', [item(100, 60)]);
    h.state.fetchResults.set('trial', Array.from({ length: 11 }, (_, i) => item(i + 1, 60)));
    expect(await run()).toMatchObject({
      catchup_state: 'complete', articles_saved: 11, excluded_by_feed_cap: 1, coverage_probation_ignored: 1,
    });
    expect(h.state.historyWrites).toHaveLength(1);
    expect(serviced()).toBe(true);
  });

  it('retains the active per-feed ceiling and reports its backlog', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', Array.from({ length: 51 }, (_, i) => item(i + 1, 60)));
    expect(await run()).toMatchObject({ catchup_state: 'incomplete', articles_saved: 50, excluded_by_feed_cap: 1 });
    expect(h.state.historyWrites).toHaveLength(0);
  });

  it('does not advance the checkpoint on a run-wide ceiling', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = ['a', 'b', 'c', 'd', 'e'].map(id => feed(id));
    for (const [index, entry] of h.state.feeds.entries()) {
      h.state.fetchResults.set(String(entry.id), Array.from({ length: 50 }, (_, i) => item(index * 50 + i + 1, 60)));
    }
    expect(await run()).toMatchObject({ catchup_state: 'incomplete', articles_saved: 200, excluded_by_run_cap: 50 });
    expect(h.state.historyWrites).toHaveLength(0);
    expect(serviced()).toBe(true);
  });

  it('keeps the checkpoint when the run deadline leaves selected items behind', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a')];
    h.state.fetchResults.set('a', [item(1, 60)]);
    h.state.fetchAdvanceMs = RUN_DEADLINE_MS - RUN_RESERVE_MS;
    expect(await run()).toMatchObject({ catchup_state: 'incomplete', articles_saved: 0, left_unprocessed: 1 });
    expect(h.state.historyWrites).toHaveLength(0);
  });

  it.each(['probation', 'active'])('handles a failed %s feed during catch-up', async lifecycle_state => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a'), feed('b', { lifecycle_state, error_count: 2 })];
    h.state.fetchResults.set('a', [item(1, 60)]);
    h.state.fetchResults.set('b', new Error('RSS_HTTP_403'));

    const probation = lifecycle_state === 'probation';
    expect(await run()).toMatchObject({
      health: probation ? 'warning' : 'degraded',
      catchup_state: probation ? 'complete' : 'incomplete',
      articles_saved: 1, coverage_probation_ignored: probation ? 1 : 0,
    });
    expect(h.state.historyWrites).toHaveLength(probation ? 1 : 0);
  });

  it('records coverage on a degraded normal run when the only feed failure is probation', async () => {
    h.state.history = [historyAt(0.5)];
    h.state.feeds = [feed('a'), feed('trial', { lifecycle_state: 'probation' })];
    h.state.entities = [];
    h.state.fetchResults.set('a', [item(1)]);
    h.state.fetchResults.set('trial', new Error('RSS_HTTP_403'));

    expect(await run()).toMatchObject({
      health: 'degraded', catchup_state: 'normal', articles_saved: 1, coverage_probation_ignored: 1,
    });
    expect(h.state.historyWrites).toHaveLength(1);
  });

  it('counts each failed, blocked or capped probation feed during catch-up', async () => {
    h.state.history = [historyAt(72)];
    const trial = { lifecycle_state: 'probation' };
    h.state.feeds = [feed('a'), feed('failed', trial), feed('blocked', { ...trial, ...tripped }),
      feed('capped', trial), feed('clean', trial)];
    h.state.fetchResults.set('a', [item(100, 60)]);
    h.state.fetchResults.set('failed', new Error('RSS_HTTP_403'));
    h.state.fetchResults.set('capped', Array.from({ length: 11 }, (_, i) => item(i + 1, 60)));

    expect(await run()).toMatchObject({
      catchup_state: 'complete', feeds_blocked: 1, excluded_by_feed_cap: 1, coverage_probation_ignored: 3,
    });
    expect(h.state.fetchCalls).not.toContain('blocked');
    expect(h.state.historyWrites).toHaveLength(1);
  });

  it('records coverage when only trial feed failures trigger a systemic fleet verdict', async () => {
    h.state.history = [historyAt(72)];
    const trialIds = ['trial-a', 'trial-b', 'trial-c', 'trial-d'];
    h.state.feeds = [feed('a'), ...trialIds.map(id => feed(id, { lifecycle_state: 'probation' }))];
    h.state.fetchResults.set('a', [item(1, 60)]);
    for (const id of trialIds) h.state.fetchResults.set(id, new Error('RSS_HTTP_403'));

    expect(await run()).toMatchObject({
      systemic: true, catchup_state: 'complete', articles_saved: 1, coverage_probation_ignored: 4,
    });
    expect(h.state.historyWrites).toHaveLength(1);
  });

  it('can mark a degraded pass when every selected article was stored', async () => {
    h.state.history = [historyAt(72)];
    h.state.feeds = [feed('a')];
    h.state.entities = [];
    h.state.fetchResults.set('a', [item(1, 60)]);
    expect(await run()).toMatchObject({ health: 'degraded', catchup_state: 'complete', articles_saved: 1 });
    expect(h.state.historyWrites).toHaveLength(1);
  });

  it('reports a checkpoint write failure and leaves catch-up unfinished', async () => {
    h.state.history = [historyAt(72)];
    h.state.historyWriteError = true;
    h.state.feeds = [feed('a')];
    expect(await run()).toMatchObject({ catchup_state: 'incomplete', catchup_checkpoint_failures: 1 });
  });
});
