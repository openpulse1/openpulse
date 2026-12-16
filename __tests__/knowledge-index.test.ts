import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/cron/knowledge-index/route';
import { indexStore, type IndexStore, type State } from '@/lib/knowledge/index-store';
import { searchWriter, upload } from '@/lib/knowledge/index-search';
import { runIndex } from '@/lib/knowledge/index-sync';
import schema from '../azure/search/kc-v1.json';

const mocks = vi.hoisted(() => ({ client: vi.fn(), token: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: mocks.client }));
vi.mock('@azure/identity', () => ({ ManagedIdentityCredential: class { getToken = mocks.token; } }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const id = (n: number) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const row = (n: number) => ({ id: id(n), content: 'fixture', embedding: JSON.stringify(Array(1536).fill(0.1)),
  source_provenance: { page_reference_basis: 'source_table_row_1_based', source_table: 'Sheet' } });
const deadline = () => Date.now() + 180000;
function fixture() {
  const state: State = { cursor: 0, diff_count: null, diff_since: null };
  const changes = [1, 1, 3].map((n, i) => ({
    chunk_id: id(n), seq: i + 1, at: new Date().toISOString(), op: i === 2 ? 'delete' as const : 'upsert' as const,
  }));
  const rows = [row(1), row(2)];
  const db: IndexStore = {
    prune: vi.fn(async () => 4),
    claim: async () => state,
    checkpoint: vi.fn(async (seq: number | null) => { if (seq !== null) state.cursor = seq; }),
    page: vi.fn(async (after: string | null) => rows.filter(r => !after || r.id > after).slice(0, 1)),
    lookup: async keys => rows.filter(r => keys.includes(r.id)),
    changes: async (cursor, size) => changes.filter(c => c.seq > cursor).slice(0, size),
  };
  const ids = new Set([id(1), id(3)]);
  const sizes: number[] = [];
  const search = searchWriter('kc-v2', 'fixture', async (url, init) => {
    expect(String(url)).toContain('/indexes/kc-v2/docs/');
    expect(String(url)).toContain('api-version=2026-04-01');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture');
    const body = JSON.parse(String(init?.body));
    if (body.search) {
      expect(body.orderby).toBe('id asc');
      return Response.json({ value: [...ids].sort().slice(body.skip, body.skip + 1).map(id => ({ id })) });
    }
    sizes.push(body.value.length);
    return Response.json({ value: body.value.map((action: Record<string, string>) => {
      if (action['@search.action'] === 'delete') ids.delete(action.id);
      else ids.add(action.id);
      return { key: action.id, status: true };
    }) });
  });
  return { db, state, ids, sizes, search };
}

it('coalesces updates, deletes stale keys and replays without writes', async () => {
  const { db, state, ids, sizes, search } = fixture();
  expect(await runIndex(db, search, state, 'sync', deadline())).toMatchObject({ upserts: 1, deletes: 1, lag_seconds: 0 });
  expect(state.cursor).toBe(3);
  expect([...ids]).toEqual([id(1)]);
  expect((await runIndex(db, search, state, 'sync', deadline())).batches).toBe(0);
  expect(sizes).toEqual([2]);
});

it.each([401, 207, 200])('does not checkpoint failed or incomplete documents (HTTP %i)', async status => {
  const { db, state } = fixture();
  const writer = searchWriter('kc-v1', 'fixture', async () =>
    Response.json({ value: [{ key: id(1), status: status === 200 }] }, { status }));
  await expect(runIndex(db, writer, state, 'sync', deadline())).rejects.toThrow();
  expect(db.checkpoint).not.toHaveBeenCalled();
});

it('skips retention on a persistent gap', async () => {
  const { db, state, search } = fixture();
  search.write = async () => 1;
  expect((await runIndex(db, search, state, 'reconcile', deadline())).health).toBe('warning');
  expect(db.prune).not.toHaveBeenCalled();
});

it('repairs equal-size sets with a missing row and an orphan, then verifies the difference', async () => {
  const { db, state, ids, search } = fixture();
  expect(await runIndex(db, search, state, 'reconcile', deadline())).toMatchObject({
    missing: 1, orphans: 1, deletes: 1, upserts: 1, diff_count: 0,
  });
  expect([...ids]).toEqual([id(1), id(2)]);
  expect(db.checkpoint).toHaveBeenCalledWith(null, 2);
  expect(db.checkpoint).toHaveBeenLastCalledWith(null, 0);
  expect(db.prune).toHaveBeenCalledOnce();
  expect(db.page).toHaveBeenCalledWith(id(1), true);
  expect(state.cursor).toBe(0);
});

it('rebuilds in UUID order without consuming incremental changes', async () => {
  const { db, state, search } = fixture();
  expect(await runIndex(db, search, state, 'rebuild', deadline())).toMatchObject({ upserts: 2, next_after: null });
  expect(db.page).toHaveBeenCalledWith(id(1), false);
  expect(db.checkpoint).not.toHaveBeenCalled();
  expect((await runIndex(db, search, state, 'rebuild', deadline(), id(1))).upserts).toBe(1);
});

it('sends keyset filters to PostgREST before selecting vectors', async () => {
  const urls: URL[] = [];
  const db = createClient('https://fixture.invalid', 'fixture', { global: { fetch: async input => {
    urls.push(new URL(String(input)));
    return Response.json([]);
  } } });
  const store = indexStore(db, 'kc-v1', id(4));
  await store.page(id(3), true);
  await store.page(id(5), false);
  expect(urls[0].searchParams.get('select')).toBe('id');
  expect(urls[0].searchParams.get('id')).toBe('gt.' + id(3));
  expect(urls[1].searchParams.get('order')).toBe('id.asc');
  expect(urls[1].searchParams.get('classification_status')).toBe('neq.rejected');
  expect(urls[1].searchParams.get('embedding')).toBe('not.is.null');
  expect(urls[1].searchParams.get('select')?.split(',').sort()).toEqual(schema.fields.map(f => f.name).sort());
});

it('bounds count and bytes and preserves existing vectors and citation JSON', async () => {
  const { search, sizes } = fixture();
  await search.write(Array.from({ length: 1001 }, (_, i) => ({ id: id(i), '@search.action': 'delete' })));
  expect(sizes).toEqual([1000, 1]);
  const doc = upload(row(1));
  expect(doc.embedding).toHaveLength(1536);
  expect(JSON.parse(doc.source_provenance!)).toEqual(row(1).source_provenance);
  expect(() => upload({ ...row(2), embedding: '[1]' })).toThrow();
  await search.write([1, 2].map(i => ({ ...upload(row(i)), content: 'a'.repeat(7600000) })));
  expect(sizes.slice(2)).toEqual([1, 1]);
});

function request(params: string, token?: string) {
  return new NextRequest('https://fixture.invalid/api/cron/knowledge-index?' + params, {
    method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {},
  });
}

it('fails closed on missing configuration, bad auth and invalid rebuild targets', async () => {
  vi.stubEnv('CRON_SECRET', '');
  expect((await POST(request('mode=sync', 'fixture'))).status).toBe(401);
  vi.stubEnv('CRON_SECRET', 'fixture');
  for (const token of [undefined, 'invalid', 'éixture']) expect((await POST(request('mode=sync', token))).status).toBe(401);
  for (const target of ['mode=rebuild', 'mode=rebuild&index=knowledge', 'mode=sync&index=../bad', 'mode=other']) {
    expect((await POST(request(target, 'fixture'))).status).toBe(400);
  }
  expect(mocks.client).not.toHaveBeenCalled();
  expect(mocks.token).not.toHaveBeenCalled();
});

it('authenticates with the system identity and releases the lease on identity failure', async () => {
  const rpc = vi.fn(async () => ({ data: { cursor: 0 }, error: null }));
  mocks.client.mockReturnValue({ rpc });
  mocks.token.mockRejectedValue(new Error('private failure'));
  vi.stubEnv('CRON_SECRET', 'fixture');
  const response = await POST(request('mode=sync', 'fixture'));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('private');
  expect(mocks.token).toHaveBeenCalledWith('https://search.azure.com/.default', expect.anything());
  expect(rpc).toHaveBeenLastCalledWith('checkpoint_knowledge_index', expect.objectContaining({ p_release: true }));
});

it('does no work if another run owns the physical index', async () => {
  mocks.client.mockReturnValue({ rpc: async () => ({ data: null, error: null }) });
  vi.stubEnv('CRON_SECRET', 'fixture');
  expect(await (await POST(request('mode=sync', 'fixture'))).json()).toEqual({ skipped: true, reason: 'lease_held' });
  expect(mocks.token).not.toHaveBeenCalled();
});

it('runs an authenticated rebuild with a mocked data API and Search, without advancing the cursor', async () => {
  vi.stubEnv('CRON_SECRET', 'fixture');
  mocks.token.mockResolvedValue({ token: 'fixture' });
  const send = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/claim_knowledge_index')) return Response.json({ cursor: 0, diff_count: 0 });
    if (url.pathname.endsWith('/checkpoint_knowledge_index')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/knowledge_chunks')) return Response.json(url.searchParams.has('id') ? [] : [row(1)]);
    if (url.pathname.endsWith('/knowledge_index_changes')) return Response.json([]);
    if (url.pathname === '/indexes/kc-v3/docs/index') return Response.json({ value: [{ key: id(1), status: true }] });
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', send);
  mocks.client.mockReturnValue(createClient('https://fixture.invalid', 'fixture', { global: { fetch: send } }));
  const response = await POST(request('mode=rebuild&index=kc-v3', 'fixture'));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ health: 'healthy', batches: 1, upserts: 1, next_after: null });
  expect(send.mock.calls.filter(([url]) => String(url).includes('checkpoint_knowledge_index'))).toHaveLength(1);
});

it('states every attribute that would turn a whole field value into one term', () => {
  // Azure enables filter, sort and facet on unstated attributes; a value over
  // 32,766 bytes then fails upload (1,080 provenance records did on 16 Dec).
  const allowed: Record<string, string[]> = {
    id: ['filterable', 'sortable'], document_type: ['filterable'], parent_document_id: ['filterable'],
    canonical_source_id: ['filterable'], published_at: ['filterable', 'sortable'], classification_status: ['filterable'],
  };
  for (const field of schema.fields.filter(f => f.type !== 'Collection(Edm.Single)')) {
    const on = (['filterable', 'sortable', 'facetable'] as const).filter(k => {
      const value = (field as Record<string, unknown>)[k];
      expect(typeof value, field.name + '.' + k).toBe('boolean');
      return value === true;
    });
    expect(on, field.name).toEqual(allowed[field.name] ?? []);
  }
});
