import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeKnowledgeClient, type KnowledgeRowFixture } from './document-retrieval-harness';
import captured from './fixtures/source-date/live-chunks.json';
import { searchKnowledgeBaseHybrid, searchKnowledgeIndex } from '@/lib/knowledge/search';
import { INDEX_TIMEOUT_MS } from '@/lib/knowledge/index-query';

const h = vi.hoisted(() => ({ token: vi.fn(), rpc: vi.fn(), embed: vi.fn(), send: vi.fn(),
  db: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@azure/identity', () => ({ ManagedIdentityCredential: class { getToken = h.token; } }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.db!.client.from(table), rpc: h.rpc,
}) }));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: h.embed }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw Error('unexpected extraction'); } }));

const vector = [1, ...Array(1535).fill(0)];
const id = (n: number) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
function doc(n: number) {
  return {
    id: id(n), title: 'Heading', source_title: 'Index source', document_type: 'report',
    classification_status: 'accepted', content: 'Indexed passage ' + n, chunk_index: n,
    page_start: null, page_end: null, source_provenance: null, published_at: null,
    source_url: null, source_author: null, '@search.score': 0.03,
  };
}
const pg = { ...doc(99), source_title: 'Database source', rrf_score: 0.04 };
function local(n: number, title: string, content: string, type = 'report'): KnowledgeRowFixture {
  return { ...doc(n), source_title: title, content, document_type: type, passage_id: id(n),
    created_at: '2026-01-01T00:00:00Z', topic_tags: [], embedding: vector };
}
const ask = () => searchKnowledgeBaseHybrid('Transport updates', 1, 'transport', { documentTypes: ['report'] });
const body = () => JSON.parse(h.send.mock.calls[0][1].body);

beforeEach(() => {
  vi.stubEnv('KNOWLEDGE_RETRIEVAL', 'index');
  vi.stubGlobal('fetch', h.send);
  h.db = createFakeKnowledgeClient([]);
  h.embed.mockResolvedValue(vector);
  h.rpc.mockResolvedValue({ data: [pg], error: null });
  h.token.mockResolvedValue({ token: 'private-token' });
  h.send.mockImplementation(async () => Response.json({ value: [doc(1)] }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([undefined, 'postgres', 'unknown'])('keeps Postgres as the safe default (%s)', async mode => {
  vi.stubEnv('KNOWLEDGE_RETRIEVAL', mode);
  expect((await ask()).results[0].id).toBe(pg.id);
  expect(h.token).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it('queries the alias with the original text, cached embedding and pre-filtered canonical types', async () => {
  const result = await searchKnowledgeBaseHybrid('Transport updates', undefined, 'transport', {
    documentTypes: ['speech', 'report', 'report'],
  });
  expect(h.send.mock.calls[0][0]).toBe('https://srch-openpulse-prod.search.windows.net/indexes/knowledge/docs/search?api-version=2026-04-01');
  expect(body()).toMatchObject({ top: 10, search: 'Transport updates', vectorFilterMode: 'preFilter',
    vectorQueries: [{ kind: 'vector', k: 50, vector, fields: 'embedding' }] });
  expect(body().filter).toContain("search.in(document_type, 'report,speech', ',')");
  expect(body().filter).toContain("classification_status ne 'rejected'");
  expect(result.documentTypeFilter).toEqual(['report', 'speech']);
  expect(result.results[0]).toMatchObject({ source: 'Index source', source_type: 'report', rrf_score: 0.03 });
  expect(h.rpc).not.toHaveBeenCalled();
});

it('refuses invalid filters before embedding or authentication', async () => {
  await expect(searchKnowledgeIndex('Transport updates', 1, 'transport', { documentTypes: [] })).rejects.toThrow('INVALID_DOCUMENT_TYPE');
  expect(h.embed).not.toHaveBeenCalled();
  expect(h.token).not.toHaveBeenCalled();
});

it.each([6, 12, 18])('preserves the grounded limit of %i and hybrid order', async limit => {
  const docs = Array.from({ length: limit }, (_, i) => doc(i));
  h.send.mockResolvedValueOnce(Response.json({ value: docs }));
  const result = await searchKnowledgeIndex('What does the report recommend?', limit, 'report');
  expect(body().top).toBe(limit);
  expect(result.results.map(r => r.id)).toEqual(docs.map(r => r.id));
});

it('binds the recorded citation to the delivered text and uses the title when source_title is null', async () => {
  const record = captured[0];
  h.send.mockResolvedValueOnce(Response.json({ value: [{ ...doc(1), ...record,
    source_provenance: JSON.stringify(record.source_provenance) }] }));
  const first = (await ask()).results[0];
  expect(first).toMatchObject({ source: record.source_title, content: record.content, source_url: record.source_url,
    source_author: record.source_author, published_at: record.published_at, page_start: record.page_start,
    page_end: record.page_end, source_provenance: record.source_provenance });
  expect(first.section).toContain('Original PDF pages');
  h.send.mockResolvedValueOnce(Response.json({ value: [{ ...doc(2), source_title: null, published_at: '2026-01-02T00:00:00Z' }] }));
  expect((await ask()).results[0]).toMatchObject({ source: 'Heading', section: 'Published: 2026-01-02' });
  expect(h.rpc).not.toHaveBeenCalled();
});

it('retains Chapter 9 and manifesto priorities above the index and preserves the type restriction', async () => {
  h.db = createFakeKnowledgeClient([
    local(21, 'Constitution of the Republic of South Africa, 1996',
      'Chapter 9: State institutions supporting constitutional democracy. The Public Protector and Auditor-General are independent.', 'legislation'),
    local(22, 'DA 2024 Election Manifesto', 'Our manifesto commits to improving water and housing services.', 'manifesto'),
  ]);
  const chapter = 'What does Chapter 9 of the Constitution say about independent institutions?';
  expect((await searchKnowledgeIndex(chapter, 1, 'independent')).results[0].id).toBe(id(21));
  expect((await searchKnowledgeIndex(chapter, 1, 'independent', { documentTypes: ['report'] })).results[0].id).toBe(id(1));
  expect((await searchKnowledgeIndex('What does the DA 2024 manifesto propose on water?', 1, 'water')).results[0].id).toBe(id(22));
  expect(h.rpc).not.toHaveBeenCalled();
});

it('keeps keyword and title recovery on short results', async () => {
  h.db = createFakeKnowledgeClient([local(5, 'Transport updates', 'Transport updates and maintenance timetable.')]);
  const result = await searchKnowledgeIndex('Transport updates', 6, 'transport');
  expect(result.keywordFallbackUsed).toBe(true);
  expect(result.sourceTitleFallbackUsed).toBe(true);
  expect(result.results.map(r => r.id)).toContain(id(5));
});

it.each([
  [401, {}, 'auth'], [503, {}, 'http'], [200, {}, 'bad_response'], [200, { value: [] }, 'empty'],
  [200, { value: [{ ...doc(1), document_type: 'speech' }] }, 'bad_response'],
  [200, { value: [{ ...doc(1), source_provenance: JSON.stringify(captured[0].source_provenance) }] }, 'bad_response'],
] as const)('falls back once to the filtered RPC on %i / %s', async (status, response, reason) => {
  h.send.mockResolvedValueOnce(Response.json(response, { status }));
  expect((await ask()).results[0].id).toBe(pg.id);
  expect(h.embed).toHaveBeenCalledTimes(1);
  expect(h.rpc).toHaveBeenCalledExactlyOnceWith('match_knowledge_chunks_by_type', expect.objectContaining({
    query_embedding: vector, query_keywords: 'transport', filter_document_types: ['report'],
  }));
  expect(console.warn).toHaveBeenCalledWith('[knowledge/search] index fallback', expect.objectContaining({ reason }));
});

it('bounds even unresponsive credential acquisition and never sends a late request', async () => {
  vi.useFakeTimers();
  h.token.mockImplementationOnce(() => new Promise(() => {}));
  const result = ask();
  await vi.advanceTimersByTimeAsync(INDEX_TIMEOUT_MS);
  expect((await result).results[0].id).toBe(pg.id);
  expect(h.send).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith('[knowledge/search] index fallback', expect.objectContaining({ reason: 'timeout' }));
});

it.each([200, 403])('answers from Postgres without waiting for shadow and logs only IDs, timings and status (%i)', async status => {
  vi.stubEnv('KNOWLEDGE_RETRIEVAL', 'shadow');
  const response = Promise.withResolvers<Response>();
  h.send.mockReturnValueOnce(response.promise);
  const rows = Array.from({ length: 12 }, (_, i) => doc(30 + i));
  h.rpc.mockResolvedValueOnce({ data: rows, error: null });
  const answer = await searchKnowledgeBaseHybrid('Transport updates', 12, 'transport');
  expect(answer.results.map(r => r.id)).toEqual(rows.map(r => r.id));
  expect(h.embed).toHaveBeenCalledTimes(1);
  const docs = rows.map((r, i) => ({ ...r, id: id(i) }));
  response.resolve(Response.json({ value: docs }, { status }));
  await vi.waitFor(() => expect(console.log).toHaveBeenCalledTimes(1));
  expect(console.log).toHaveBeenCalledWith('[knowledge/search] shadow', expect.any(String));
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0][1])).toEqual({
    postgres_ids: rows.slice(0, 10).map(r => r.id), index_ids: status === 200 ? docs.slice(0, 10).map(r => r.id) : [],
    postgres_ms: expect.any(Number), index_ms: expect.any(Number), fallback: status === 200 ? null : 'auth', postgres_failed: false,
  });
});

it('aborts a stalled response and reuses the vector on the unrestricted RPC', async () => {
  vi.useFakeTimers();
  h.send.mockImplementationOnce(() => new Promise(() => {}));
  const pending = searchKnowledgeBaseHybrid('Transport updates', 1, 'transport');
  await vi.advanceTimersByTimeAsync(INDEX_TIMEOUT_MS);
  expect((await pending).results[0].id).toBe(pg.id);
  expect(h.send.mock.calls[0][1].signal.aborted).toBe(true);
  expect(h.rpc).toHaveBeenCalledExactlyOnceWith('match_knowledge_chunks', {
    query_embedding: vector, query_keywords: 'transport', match_count: 1,
  });
  expect(h.embed).toHaveBeenCalledTimes(1);
});

it('logs a fixed reason when the managed identity fails without disclosing its error', async () => {
  h.token.mockRejectedValueOnce(new Error('private identity details'));
  expect((await ask()).results[0].id).toBe(pg.id);
  expect(h.send).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledExactlyOnceWith('[knowledge/search] index fallback', {
    reason: 'auth', index_ms: expect.any(Number),
  });
});

it.each(['postgres', 'index'])('reranks %s within the type restriction and original output limit', async mode => {
  vi.stubEnv('KNOWLEDGE_RETRIEVAL', mode);
  vi.stubEnv('KNOWLEDGE_RERANK', 'on');
  const docs = [doc(1), doc(2)].map((d, i) => ({ ...d, vector_rank: i + 1 }));
  h.rpc.mockResolvedValue({ data: docs, error: null });
  if (mode === 'index') h.send.mockResolvedValueOnce(Response.json({ value: docs }));
  h.send.mockResolvedValueOnce(Response.json({ answers: { p01: { noul: 0.2 }, p02: { noul: 0.9 } },
    usage: { input_tokens: 55 } }));
  expect((await ask()).results.map(r => r.id)).toEqual([id(2)]);
  if (mode === 'index') expect(body()).toMatchObject({ top: 20, filter: expect.stringContaining('report') });
  else expect(h.rpc.mock.calls[0][1]).toMatchObject({ match_count: 20, filter_document_types: ['report'] });
});
it.each([undefined, 'off', 'typo'])('makes no Decision request with flag %s', async mode => {
  vi.stubEnv('KNOWLEDGE_RERANK', mode);
  await ask();
  expect(h.send).toHaveBeenCalledTimes(1);
});
it('serves the original limit and order without waiting for shadow scores', async () => {
  vi.stubEnv('KNOWLEDGE_RERANK', 'shadow');
  vi.stubEnv('KNOWLEDGE_DECISION_API_KEY', 'private-key');
  const deferred = Promise.withResolvers<Response>();
  h.send.mockResolvedValueOnce(Response.json({ value: [doc(1), doc(2)] })).mockReturnValueOnce(deferred.promise);
  const answer = await searchKnowledgeBaseHybrid('Transport updates', 2, 'transport');
  expect(answer.results.map(r => r.id)).toEqual([id(1), id(2)]);
  expect(body().top).toBe(2);
  deferred.resolve(Response.json({ answers: { p01: { noul: 0 }, p02: { noul: 1 } }, usage: { input_tokens: 5 } }));
  await vi.waitFor(() => expect(rerankLog()).toMatchObject({
    shadow: true, input_ids: [id(1), id(2)], output_ids: [id(2), id(1)],
  }));
});

function rerankLog() {
  return JSON.parse(vi.mocked(console.log).mock.calls.find(([tag]) => tag === '[knowledge/rerank]')?.[1] ?? '{}');
}

it('retains fused Postgres order after Decision fails even if vector ranks disagree', async () => {
  vi.stubEnv('KNOWLEDGE_RETRIEVAL', 'postgres');
  vi.stubEnv('KNOWLEDGE_RERANK', 'on');
  h.rpc.mockResolvedValue({ data: [{ ...doc(1), vector_rank: 2 }, { ...doc(2), vector_rank: 1 }], error: null });
  h.send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  const answer = await searchKnowledgeBaseHybrid('Transport updates', 2, 'transport');
  expect(answer.results.map(r => r.id)).toEqual([id(1), id(2)]);
  expect(rerankLog()).toMatchObject({ fallback: 'auth' });
});
