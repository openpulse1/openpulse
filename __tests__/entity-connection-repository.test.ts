import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { buildEvidenceConnection, type ConnectionIdentityRepository } from '@/lib/entities/connections';
import { sha256 } from '@/lib/entities/discovery';
import { connectionFixtures, ENTITY_ID, identityFixture, sourceFixture } from './fixtures/entity-connections/cases';

function harness(now = Date.now()) {
  const fixture = connectionFixtures(now);
  const calls: Array<{ path: string; params: URLSearchParams; body: Record<string, unknown>; signal: AbortSignal | null }> = [];
  let currentRows = [fixture.source.row];
  let records = [{ id: fixture.connection.id, body: fixture.connection, payload: fixture.source.observation,
    published_at: fixture.connection.publishedAt }];
  let receipt = { inserted: 1, unchanged: 0 };
  let failSources = false;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ path: url.pathname, params: url.searchParams, body, signal: init?.signal ?? null });
    if (url.pathname.endsWith('/entity_authority_bindings')) return Response.json([{ body: fixture.binding }]);
    if (url.pathname.endsWith('/rpc/lookup_nonperson_entity_evidence')) return Response.json(records);
    if (url.pathname.endsWith('/rpc/lookup_person_entity_evidence_result')) return Response.json({
      rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null,
    });
    if (url.pathname.endsWith('/rpc/store_authority_binding') || url.pathname.endsWith('/rpc/store_evidence_connections')) return Response.json(receipt);
    if (url.pathname.endsWith('/knowledge_chunks') || url.pathname.endsWith('/articles') || url.pathname.endsWith('/pmg_content')) {
      return failSources ? Response.json({ message: 'source read failed' }, { status: 500 }) : Response.json(currentRows);
    }
    throw new Error('UNEXPECTED_REQUEST: ' + url.pathname);
  };
  const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  const identities: ConnectionIdentityRepository = {
    loadIdentitySource: vi.fn().mockResolvedValue(fixture.identity),
    loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [fixture.identity] }),
  };
  const repository = createConnectionRepository(db, identities);
  return { fixture, calls, identities, repository, setRows: (rows: typeof currentRows) => { currentRows = rows; },
    setRecords: (rows: typeof records) => { records = rows; }, setReceipt: (value: typeof receipt) => { receipt = value; },
    failSources: () => { failSources = true; } };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now()); });
afterEach(() => { vi.useRealTimers(); });

describe('actual connection repository and Supabase request shapes', () => {
  it('stores a reviewed binding and verifies its receipt count', async () => {
    const h = harness();
    expect(await h.repository.bindAuthority(h.fixture.binding)).toEqual({ inserted: 1, unchanged: 0 });
    expect(h.calls[0].body.p_binding).toEqual(h.fixture.binding);
    h.setReceipt({ inserted: 0, unchanged: 0 });
    await expect(h.repository.bindAuthority(h.fixture.binding)).rejects.toThrow('AUTHORITY_BINDING_COUNT_MISMATCH');
  });
  it('stores bounded connections, refuses count mismatches, and skips empty batches', async () => {
    const h = harness();
    expect(await h.repository.storeEvidence([h.fixture.connection])).toEqual({ inserted: 1, unchanged: 0 });
    expect(h.calls[0].body.p_connections).toEqual([h.fixture.connection]);
    h.setReceipt({ inserted: 0, unchanged: 0 });
    await expect(h.repository.storeEvidence([h.fixture.connection])).rejects.toThrow('EVIDENCE_STORAGE_COUNT_MISMATCH');
    const count = h.calls.length;
    expect(await h.repository.storeEvidence([])).toEqual({ inserted: 0, unchanged: 0 });
    expect(h.calls).toHaveLength(count);
    await expect(h.repository.storeEvidence(Array(501).fill(h.fixture.connection))).rejects.toThrow('EVIDENCE_BATCH_TOO_LARGE');
  });
  it('delivers exact source text, span, date and physical pages', async () => {
    const h = harness();
    const page = await h.repository.lookupEntityEvidence(ENTITY_ID);
    expect(page.citations).toHaveLength(1);
    expect(page.citations[0].contextText).toBe(h.fixture.source.observation.text);
    expect(page.citations[0].pageStart).toBe(7); expect(page.citations[0].pageEnd).toBe(8);
    expect(Array.from(page.citations[0].contextText).slice(page.citations[0].mentionSpan.start, page.citations[0].mentionSpan.end).join('')).toBe('Zoë Dlamini');
    expect(page.nextCursor).toBeNull();
    expect(h.calls.filter(call => call.path.endsWith('/knowledge_chunks'))).toHaveLength(1);
    expect(h.calls.some(call => call.path.endsWith('/rpc/check_source_record_hash'))).toBe(false);
  });
  it.each([
    { content: 'Corrected source' }, { source_url: 'https://source.test/corrected' },
    { page_start: 9 }, { page_end: 10 }, { published_at: '2020-01-01T00:00:00Z' },
  ])('withholds a source changed after allocation: %j', async change => {
    const h = harness(); h.setRows([{ ...h.fixture.source.row, ...change }]);
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
  });
  it('withholds deleted sources, altered observation text and forged spans', async () => {
    const h = harness(); h.setRows([]);
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
    h.setRows([h.fixture.source.row]);
    h.setRecords([{ id: h.fixture.connection.id, body: h.fixture.connection,
      payload: { ...h.fixture.source.observation, text: 'Forged passage' }, published_at: h.fixture.connection.publishedAt }]);
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
  });
  it('matches real window IDs after emoji and batches two sources into one indexed read', async () => {
    const h = harness();
    const sources = [sourceFixture('knowledge_chunks', h.fixture.now, 2, 1399), sourceFixture('knowledge_chunks', h.fixture.now, 3, 1799)];
    h.setRows(sources.map(source => source.row));
    h.setRecords(sources.map(source => {
      const body = buildEvidenceConnection(source.observation, h.fixture.binding.identityKey, [h.fixture.identity], h.fixture.now);
      return { id: body.id, body, payload: source.observation, published_at: body.publishedAt };
    }));
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toHaveLength(2);
    expect(h.calls.filter(call => call.path.endsWith('/knowledge_chunks'))).toHaveLength(1);
    const request = h.calls.find(call => call.path.endsWith('/knowledge_chunks'))!;
    expect(request.params.get('id')).toContain(String(sources[0].row.id));
    expect(request.params.get('id')).not.toContain(':1000');
  });
  it('preserves the raw-page cursor even when every returned record is stale', async () => {
    const h = harness();
    const second = sourceFixture('knowledge_chunks', h.fixture.now, 2);
    const body = buildEvidenceConnection(second.observation, h.fixture.binding.identityKey, [h.fixture.identity], h.fixture.now);
    h.setRecords([{ id: h.fixture.connection.id, body: h.fixture.connection, payload: h.fixture.source.observation,
      published_at: h.fixture.connection.publishedAt }, { id: body.id, body, payload: second.observation, published_at: body.publishedAt }]);
    h.setRows([]);
    const first = await h.repository.lookupEntityEvidence(ENTITY_ID, 1);
    expect(first.citations).toEqual([]);
    expect(first.nextCursor).toBe(h.fixture.connection.publishedAt + '|' + h.fixture.connection.id);
    h.setRecords([{ id: body.id, body, payload: second.observation, published_at: body.publishedAt }]);
    h.setRows([second.row]);
    const next = await h.repository.lookupEntityEvidence(ENTITY_ID, 1, first.nextCursor);
    expect(next.citations[0].connectionId).toBe(body.id);
    expect(next.nextCursor).toBeNull();
    expect(h.calls.filter(call => call.path.endsWith('/rpc/lookup_nonperson_entity_evidence')).at(-1)!.body.p_cursor).toBe(first.nextCursor);
  });
  it('withholds revoked identities and incomplete or ambiguous candidate sets', async () => {
    const h = harness(); h.fixture.identity.receipt.revoked = true;
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
    h.fixture.identity.receipt.revoked = false;
    vi.mocked(h.identities.loadIdentitySourcesForName).mockResolvedValue({ complete: false, sources: [h.fixture.identity] });
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
    vi.mocked(h.identities.loadIdentitySourcesForName).mockResolvedValue({ complete: true, sources: [h.fixture.identity, identityFixture(h.fixture.now, '43')] });
    expect((await h.repository.lookupEntityEvidence(ENTITY_ID)).citations).toEqual([]);
  });
  it('propagates cancellation to binding, lookup and source reads', async () => {
    const h = harness(); const controller = new AbortController();
    await h.repository.lookupEntityEvidence(ENTITY_ID, 20, null, { signal: controller.signal });
    expect(h.calls.every(call => call.signal === controller.signal)).toBe(true);
    controller.abort();
    const count = h.calls.length;
    await expect(h.repository.lookupEntityEvidence(ENTITY_ID, 20, null, { signal: controller.signal })).rejects.toThrow();
    expect(h.calls).toHaveLength(count);
  });
  it('refuses lookup errors and malformed IDs and cursors', async () => {
    const h = harness(); h.failSources();
    await expect(h.repository.lookupEntityEvidence(ENTITY_ID)).rejects.toThrow('CONNECTION_SOURCE_READ_FAILED');
    await expect(h.repository.lookupEntityEvidence('not-an-id')).rejects.toThrow('INVALID_EVIDENCE_LOOKUP');
    await expect(h.repository.lookupEntityEvidence(ENTITY_ID, 1, 'bad|'+sha256('cursor'))).rejects.toThrow('INVALID_EVIDENCE_LOOKUP');
  });
});
