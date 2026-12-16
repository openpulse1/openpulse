import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { compare, embed, loadKeywords, loadSet, run, score, seal } from '../scripts/retrieval/harness';

const sample = { id: 'a', class: 'facts', question: 'What colour?', document: 'Ref_1', answer: 'pale blue' };
const negative = { id: 'b', class: 'no_answer', question: 'Unknown question?' };
const data = { frozen: true, questions: [sample, negative] };
const hit = { title: 'REF-1 appendix', content: 'Pale   BLUE', score: 0.42 };
const vec = [1, ...Array(1535).fill(0)];
const legacy = 'docs/retrieval/r0/questions-v1.json';
const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'r0-test-'));
  dirs.push(dir);
  return dir;
}
function fixture(value: Record<string, unknown> = data) {
  const path = join(temp(), 'test.json');
  writeFileSync(path, JSON.stringify({ sha256: seal(value), ...value }));
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('requires a frozen set, a valid seal, unique ids and an unambiguous rule', () => {
  for (const bad of [{ ...data, frozen: false }, { ...data, sha256: 'a'.repeat(64) },
    { ...data, questions: [sample, sample] }, { ...data, questions: [{ ...negative, answer: 'x' }] },
    { ...data, questions: [{ ...sample, answer: undefined, answer_regex: '[' }] }]) {
    expect(() => loadSet(fixture(bad))).toThrow();
  }
  const path = fixture();
  writeFileSync(path, JSON.stringify(data));
  expect(loadSet(path, true).sealed).toBe(false);
  expect(() => loadSet(path)).toThrow('UNSEALED');
  writeFileSync(path, JSON.stringify({ ...data, sha256: seal(data), questions: [sample] }));
  expect(() => loadSet(path)).toThrow('SET_HASH_MISMATCH');
});

it('requires paid opt-in, resumes by text and refuses foreign or incomplete caches before retrieval', async () => {
  const set = loadSet(fixture());
  const provider = vi.fn(async () => vec);
  const pg = vi.fn(() => []);
  await expect(embed(set, false, provider)).rejects.toThrow('PAID');
  expect(provider).not.toHaveBeenCalled();
  await expect(run(set, undefined, pg, temp())).rejects.toThrow();
  provider.mockResolvedValueOnce(vec).mockRejectedValueOnce(Error('interrupted'));
  await expect(embed(set, true, provider)).rejects.toThrow('interrupted');
  await expect(run(set, undefined, pg, temp())).rejects.toThrow('CACHE_INCOMPLETE');
  expect(await embed(set, true, provider)).toBe(1);
  expect(await embed(set, true, provider)).toBe(0);
  const cache = JSON.parse(readFileSync(set.cache, 'utf8'));
  writeFileSync(set.cache, JSON.stringify({ ...cache, sha256: 'f'.repeat(64) }));
  await expect(embed(set, true, provider)).rejects.toThrow('CACHE_MISMATCH');
  await expect(run(set, undefined, pg, temp())).rejects.toThrow('CACHE_MISMATCH');
  expect(provider).toHaveBeenCalledTimes(3);
  expect(pg).not.toHaveBeenCalled();
});

it('keeps the complete frozen v1 table byte-identical to the independent scorer', () => {
  const { questions } = loadSet(legacy);
  expect(questions).toHaveLength(112);
  const hits = questions.slice(0, 95).map((q, i) => ({ id: q.id, title: q.document!,
    content: i % 3 ? q.answer ?? '' : 'miss', score: 1 }));
  const out = score(questions, { hybrid: hits, vector: hits.slice(1) });
  const file = join(temp(), 'run.tsv');
  writeFileSync(file, out.tsv);
  expect(out.report).toBe(execFileSync('/usr/bin/python3', ['-IB', 'scripts/retrieval/r0-score.py', legacy, file], { encoding: 'utf8' }));
  expect(out.modes.hybrid.ALL.n).toBe(112);
  expect(out.modes.hybrid.ALL.hits5).toBeGreaterThan(0);
});

it('records top fused scores and five titles per mode without adding negatives to the denominator', async () => {
  const set = loadSet(fixture());
  await embed(set, true, async () => vec);
  vi.stubEnv('SEARCH_API_KEY', 'fixture');
  const request = vi.fn(async () => Response.json({ value: [{ ...hit, '@search.score': 0.25 }] }));
  vi.stubGlobal('fetch', request);
  const folder = await run(set, 'local-test', () => Array.from({ length: 6 }, () => ({ id: 'b', ...hit })), temp());
  const out = JSON.parse(readFileSync(join(folder, 'summary.json'), 'utf8'));
  expect(out.modes.hybrid.ALL).toMatchObject({ n: 1, hits5: 0 });
  expect(out.modes.search.ALL.hits5).toBe(1);
  expect(out.no_answer[0]).toEqual({ id: 'b', mode: 'hybrid', topScore: 0.42, titles: Array(5).fill(hit.title) });
  expect(out.no_answer[1].topScore).toBe(0.25);
  expect(request).toHaveBeenCalledTimes(2);
  expect(score([negative], { hybrid: [] }).no_answer[0]).toMatchObject({ titles: [], topScore: null });
});

it('compares exact reciprocal ranks including the one-question boundary and compensated class losses', () => {
  const questions = ['a','b','c','d'].map((id, i) => ({ ...sample, id, class: i < 2 ? 'one' : 'two' }));
  const result = (ranks: number[]) => ({
    ...score(questions, { hybrid: ranks.flatMap((rank, i) => Array.from({ length: rank }, (_, j) =>
      ({ ...hit, id: questions[i].id, content: j === rank - 1 ? hit.content : 'miss' }))) }),
    sha256: seal(data), ruleHash: seal(data), cacheHash: seal(data), keywords: 'fallback',
  });
  const base = result([1, 1, 0, 0]);
  expect(compare(result([0, 1, 0, 0]), base)).toEqual([]);
  expect(compare(result([2, 2, 0, 0]), base)).toEqual([]);
  expect(compare(result([2, 3, 0, 0]), base)).toEqual(['hybrid/ALL/MRR']);
  expect(compare(result([0, 0, 0, 0]), base)).toContain('hybrid/ALL/Hit@5');
  expect(compare(result([0, 0, 1, 1]), base)).toEqual(['hybrid/one/Hit@5', 'hybrid/one/MRR']);
  expect(() => compare({ ...base, sha256: 'c'.repeat(64) }, base)).toThrow('INCOMPATIBLE');
});

it.skipIf(process.env.HARNESS_DB_TEST !== 'isolated-local')('runs the repository hybrid function on disposable pgvector', async () => {
  const name = 'r0-' + randomUUID();
  const docker = (args: string[], input = '') => execFileSync('/usr/bin/docker',
    ['--host', 'unix:///var/run/docker.sock', ...args], { input, encoding: 'utf8', stdio: 'pipe', timeout: 60000 });
  const sql = (input: string) => docker(['exec', '-i', name, 'psql', '-U', 'postgres', '-XqAtw', '-v', 'ON_ERROR_STOP=1'], input);
  docker(['run', '-d', '--rm', '--pull=never', '--network=none', '--name', name, '--tmpfs', '/var/lib/postgresql/data',
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'pgvector/pgvector:pg17', '-c', 'listen_addresses=']);
  try {
    docker(['exec', name, 'sh', '-c', 'until test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres; do sleep .2; done']);
    sql(`create extension vector;
      create table knowledge_chunks(id uuid default gen_random_uuid(),source_title text,document_type text,content text,
        chunk_index integer,institution text,province_tags text[],topic_tags text[],embedding_model_version text,
        embedding vector(1536),classification_status text default 'accepted',fts tsvector);
      insert into knowledge_chunks(source_title,content,embedding,fts)
        values ('Ref-1','Pale  BLUE','[${vec}]',to_tsvector('simple','what colour')),
               ('Other','Red','[${[0,1,...vec.slice(2)]}]',to_tsvector('simple','red'));
      ${readFileSync('supabase/migrations/20260701181243_create_hybrid_retrieval_function.sql','utf8')}`);
    const set = loadSet(fixture());
    await embed(set, true, async () => vec);
    const folder = await run(set, undefined, input => JSON.parse(sql(input)), process.env.HARNESS_TEST_OUTPUT ?? temp());
    execFileSync('/usr/bin/sha256sum', ['-c', 'SHA256SUMS'], { cwd: folder });
    const out = JSON.parse(readFileSync(join(folder, 'summary.json'), 'utf8'));
    expect(out.modes.hybrid.ALL.hit5).toBe(1);
    expect(out.no_answer[0].titles).toEqual(['Ref-1', 'Other']);
    expect(out.no_answer[0].topScore).toBeGreaterThan(0);
  } finally { docker(['rm', '-f', name]); }
}, 90000);

it('uses frozen keywords only when they cover the exact set, and records their hash for comparison', async () => {
  const set = loadSet(fixture());
  const write = (value: unknown) => { const p = join(temp(), 'kw.json'); writeFileSync(p, JSON.stringify(value)); return p; };
  const good = write({ sha256: set.sha256, keywords: { a: 'colour', b: 'unknown' } });
  expect(loadKeywords(set, good).keywords.a).toBe('colour');
  expect(() => loadKeywords(set, write({ sha256: 'c'.repeat(64), keywords: { a: 'x', b: 'y' } }))).toThrow('KEYWORDS_MISMATCH');
  expect(() => loadKeywords(set, write({ sha256: set.sha256, keywords: { a: 'x' } }))).toThrow('KEYWORDS_INCOMPLETE');
  expect(() => loadKeywords(set, write({ sha256: set.sha256, keywords: { a: 'x', b: 'y', c: 'z' } }))).toThrow('KEYWORDS_INCOMPLETE');
  await embed(set, true, async () => vec);
  const sent: string[] = [];
  const pg = (sql: string) => { sent.push(sql); return [{ ...hit, id: 'a' }]; };
  const withKw = JSON.parse(readFileSync(join(await run(set, undefined, pg, temp(), good), 'summary.json'), 'utf8'));
  const without = JSON.parse(readFileSync(join(await run(set, undefined, pg, temp()), 'summary.json'), 'utf8'));
  const decoded = (sql: string) => Buffer.from(/decode\('([0-9a-f]+)'/u.exec(sql)![1], 'hex').toString('utf8');
  expect(JSON.parse(decoded(sent[0])).map((q: { kw: string }) => q.kw)).toEqual(['colour', 'unknown']);
  expect(JSON.parse(decoded(sent[1]))[0].kw).toBe('what colour');
  expect(withKw.keywords).toMatch(/^[a-f0-9]{64}$/u);
  expect(without.keywords).toBe('fallback');
  expect(() => compare(withKw, without)).toThrow('INCOMPATIBLE');
});

it('scores the alias through the adapter with cached vectors and a recorded source, never the RPC', async () => {
  const [record] = JSON.parse(readFileSync('__tests__/fixtures/source-date/live-chunks.json', 'utf8'));
  const set = loadSet(fixture({ frozen: true, questions: [{ ...sample,
    document: record.source_title, answer: 'President Zuma dismissed Minister Nene' }] }));
  await embed(set, true, async () => vec);
  const pg = vi.fn(() => { throw Error('unexpected RPC'); });
  const response = { ...record, title: record.source_title, classification_status: 'accepted',
    source_provenance: JSON.stringify(record.source_provenance), '@search.score': 0.03 };
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    expect(JSON.parse(String(init.body))).toMatchObject({ search: sample.question, top: 10,
      vectorQueries: [{ vector: vec, fields: 'embedding', k: 50 }] });
    return Response.json({ value: [response] });
  });
  vi.stubGlobal('fetch', send);
  vi.doMock('@azure/identity', () => ({ AzureCliCredential: class {
    async getToken() { return { token: 'fixture', expiresOnTimestamp: Date.now() + 100000 }; }
  } }));
  try {
    const folder = await run(set, undefined, pg, temp(), undefined, 'index');
    const result = JSON.parse(readFileSync(join(folder, 'summary.json'), 'utf8'));
    expect(result).toMatchObject({ retrieval: 'index', searchIndex: 'knowledge' });
    expect(result.modes.hybrid.ALL.hits5).toBe(1);
    expect(send.mock.calls[0][0]).toContain('/indexes/knowledge/');
    send.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await expect(run(set, undefined, pg, temp(), undefined, 'index')).rejects.toThrow('INDEX_AUTH');
    const measurement = { mode: 'batch20', floor: 0.1, allowPaid: false } as const;
    await expect(run(set, undefined, pg, temp(), undefined, 'index', measurement)).rejects.toThrow('ALLOW_PAID_REQUIRED');
    expect(send).toHaveBeenCalledTimes(2);
    send.mockResolvedValueOnce(Response.json({ value: [response] }))
      .mockResolvedValueOnce(Response.json({ answers: { p01: { noul: 0.8 } }, usage: { input_tokens: 125 } }));
    const paid = await run(set, undefined, pg, temp(), undefined, 'index', { ...measurement, allowPaid: true });
    const measured = JSON.parse(readFileSync(join(paid, 'summary.json'), 'utf8'));
    expect(measured.rerank).toMatchObject({ inputTokens: 125, questions: [{ kept: 1, probabilities: [0.8] }] });
    expect(measured.modes.hybrid.ALL.hits5).toBe(1);
    expect(JSON.parse(String(send.mock.calls[2][1].body)).top).toBe(20);
    expect(pg).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('@azure/identity');
  }
});
