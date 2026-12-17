import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { decisionScope, rerank, TokenBudget } from '../../lib/knowledge/rerank';
import { z } from 'zod';

const here = dirname(fileURLToPath(import.meta.url));
const model = 'text-embedding-3-small';
const legacy = '73a33bcfbb261c38265ae2a197ee334ffb7d792a8e348e0eb6d0a14f6578867a';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u);
const text = z.string().max(8000).refine(s => Boolean(s.trim()) && !s.includes('\0'));
const question = z.strictObject({
  id: label, class: label, question: text,
  document: text.optional(), answer: text.optional(), answer_regex: text.optional(),
}).refine(q => q.class === 'no_answer'
  ? !q.document && !q.answer && !q.answer_regex
  : q.class !== 'ALL' && !!q.document && Boolean(q.answer) !== Boolean(q.answer_regex));
const schema = z.object({
  frozen: z.union([z.literal(true), z.iso.date()]), sha256: digest.optional(),
  questions: z.array(question).min(1),
}).loose();
type Question = z.infer<typeof question>;
const vector = z.array(z.number()).length(1536).refine(v => v.some(x => x !== 0));
const cacheSchema = z.strictObject({ sha256: digest, model: z.literal(model), vectors: z.record(digest, vector), vectorsHash: digest });
const key = (q: Question) => hash(model + '\n' + q.question);
const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const privateFile = (path: string, data: string) => writeFileSync(path, data, { mode: 0o600, flag: 'wx' });

function subprocess(program: 'psql' | 'python3', args: string[], input: string) {
  const r = spawnSync('/usr/bin/' + program, args, { input, encoding: 'utf8', timeout: 180000, maxBuffer: 128 << 20 });
  if (r.status !== 0) throw Error(program === 'psql' ? 'READ_FAILED' : 'SCORING_FAILED');
  return r.stdout;
}
function python(mode: string, data: unknown) {
  return subprocess('python3', ['-IB', join(here, 'harness_score.py'), mode], JSON.stringify(data));
}

// Serialize all fields except the root seal. The historical set was frozen as literal file bytes.
export function seal(value: Record<string, unknown>) {
  const copy = { ...value };
  delete copy.sha256;
  return hash(JSON.stringify(copy, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}

export function loadSet(path: string, planning = false) {
  const raw = readFileSync(path, 'utf8');
  const original = JSON.parse(raw);
  const { questions, sha256: recorded } = schema.parse(original);
  const fileHash = hash(raw);
  const sha256 = fileHash === legacy ? legacy : seal(original);
  if (recorded && recorded !== sha256) throw Error('SET_HASH_MISMATCH');
  const sealed = recorded === sha256 || fileHash === legacy;
  if (!sealed && !planning) throw Error('UNSEALED');
  if (new Set(questions.map(q => q.id)).size !== questions.length) throw Error('DUPLICATE_ID');
  python('validate', questions);
  const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/u).parse(basename(path, '.json'));
  return { questions, name, fileHash, sha256, sealed, cache: join(dirname(path), name + '.embeddings.json') };
}
type SetFile = ReturnType<typeof loadSet>;

function cacheFor(set: SetFile, partial: boolean) {
  const data = cacheSchema.parse(read(set.cache));
  const keys = new Set(set.questions.map(key));
  if (data.sha256 !== set.sha256 || data.vectorsHash !== seal(data.vectors) || Object.keys(data.vectors).some(k => !keys.has(k))) throw Error('CACHE_MISMATCH');
  if (!partial && keys.size !== Object.keys(data.vectors).length) throw Error('CACHE_INCOMPLETE');
  return data;
}

export async function embed(set: SetFile, paid: boolean, provider = async (s: string) =>
  (await import('../../lib/knowledge/embed')).embedText(s)) {
  if (!paid || !set.sealed) throw Error('PAID_CONFIRMATION_REQUIRED');
  const lock = set.cache + '.lock';
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    const data: z.infer<typeof cacheSchema> = existsSync(set.cache) ? cacheFor(set, true)
      : { model, sha256: set.sha256, vectors: {}, vectorsHash: seal({}) };
    let fresh = 0;
    for (const q of set.questions) {
      const k = key(q);
      if (data.vectors[k]) continue;
      data.vectors[k] = vector.parse(await provider(q.question));
      data.vectorsHash = seal(data.vectors);
      const tmp = set.cache + '.' + process.pid + '.tmp';
      privateFile(tmp, JSON.stringify(data));
      renameSync(tmp, set.cache);
      fresh++;
    }
    return fresh;
  } finally { unlinkSync(lock); }
}

const hit = z.object({ id: label, chunk: z.string().optional(), title: z.string(), content: z.string(), score: z.number() });
type Hit = z.infer<typeof hit>;
function postgres(sql: string): Hit[] {
  return JSON.parse(subprocess('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1'], sql));
}
export const fallbackKeywords = (q: Question) =>
  q.question.toLowerCase().replace(/[^a-z0-9\s]/gu, ' ').replace(/\s+/gu, ' ').trim();

// Keywords recorded from PULSE's own extraction, frozen per set. Every question must have one.
const keywordFile = z.strictObject({ sha256: digest, keywords: z.record(label, text) });
export function loadKeywords(set: SetFile, path: string) {
  const raw = readFileSync(path, 'utf8');
  const data = keywordFile.parse(JSON.parse(raw));
  if (data.sha256 !== set.sha256) throw Error('KEYWORDS_MISMATCH');
  const ids = new Set(set.questions.map(q => q.id));
  if (Object.keys(data.keywords).length !== ids.size || Object.keys(data.keywords).some(id => !ids.has(id))) {
    throw Error('KEYWORDS_INCOMPLETE');
  }
  return { keywords: data.keywords, hash: hash(raw) };
}

function query(set: SetFile, vectors: Record<string, number[]>, keywords?: Record<string, string>, pool = 10) {
  const input = set.questions.map(q => ({ id: q.id, emb: vectors[key(q)],
    kw: keywords ? keywords[q.id] : fallbackKeywords(q) }));
  // Only hex enters the SQL text, via stdin. No psql interpolation or credentials in argv.
  return `begin read only;
    set local statement_timeout = '150s';
    with questions as (
      select x from jsonb_array_elements(convert_from(decode('${Buffer.from(JSON.stringify(input)).toString('hex')}',
        'hex'),'UTF8')::jsonb) x
    )
    select coalesce(json_agg(json_build_object('id',x->>'id','title',r.source_title,'content',r.content,
      'score',r.rrf_score${pool === 10 ? '' : ",'chunk',r.id"}) order by x->>'id',r.ordinality),'[]')
    from questions cross join lateral public.match_knowledge_chunks((x->>'emb')::vector,x->>'kw',${pool})
      with ordinality r;
    rollback;`;
}

async function search(set: SetFile, vectors: Record<string, number[]>, index: string) {
  const token = process.env.SEARCH_API_KEY;
  if (!token || !/^[a-z0-9][a-z0-9-]{0,127}$/u.test(index)) throw Error('SEARCH_CONFIG');
  const rows: Hit[] = [];
  const result = z.object({ value: z.array(z.object({ title: z.string(), content: z.string(), '@search.score': z.number() })) });
  for (const q of set.questions) {
    const response = await fetch(`https://srch-openpulse-prod.search.windows.net/indexes/${index}/docs/search?api-version=2024-07-01`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json', 'api-key': token },
      body: JSON.stringify({ search: q.question, top: 10, select: 'title,content',
        vectorQueries: [{ kind: 'vector', vector: vectors[key(q)], k: 50, fields: 'embedding' }] }),
    });
    if (!response.ok) throw Error('SEARCH_FAILED');
    for (const doc of result.parse(await response.json()).value) {
      rows.push({ id: q.id, title: doc.title, content: doc.content, score: doc['@search.score'] });
    }
  }
  return rows;
}


// Measure the same hybrid leg as the application, before its editorial
// priorities. A provider failure must never become a Postgres benchmark.
async function adapterHits(set: SetFile, vectors: Record<string, number[]>, pool: number) {
  const { queryKnowledgeIndex } = await import('../../lib/knowledge/index-query');
  const { AzureCliCredential } = await import('@azure/identity');
  const credential = new AzureCliCredential();
  const rows: Hit[] = [];
  let access: { token: string; expiresOnTimestamp: number } | undefined;
  for (const q of set.questions) {
    if (!access || access.expiresOnTimestamp < Date.now() + 60_000) {
      access = await credential.getToken('https://search.azure.com/.default');
    }
    const token = access.token;
    const docs = await queryKnowledgeIndex(q.question, vectors[key(q)], pool, null, async () => token);
    for (const doc of docs) {
      rows.push({ id: q.id, chunk: doc.id, title: doc.source_title ?? '', content: doc.content, score: doc.rrf_score });
    }
  }
  return rows;
}

const count = z.int().nonnegative();
const stats = z.object({ n: count, hits5: count, hits10: count, rightDoc10: count, reciprocalUnits: count,
  hit5: z.number().nullable(), mrr: z.number().nullable() }).refine(s =>
  s.hits5 <= s.hits10 && s.hits10 <= s.rightDoc10 && s.rightDoc10 <= s.n && s.reciprocalUnits <= s.hits10 * 2520
  && s.hit5 === (s.n ? s.hits5 / s.n : null) && s.mrr === (s.n ? s.reciprocalUnits / (2520 * s.n) : null));
const results = z.object({
  modes: z.record(label, z.record(label, stats).refine(group => {
    const classes = Object.entries(group).filter(([c]) => c !== 'ALL');
    return group.ALL && ['n', 'hits5', 'hits10', 'rightDoc10', 'reciprocalUnits'].every(k =>
      classes.reduce((a, [, s]) => a + Number(s[k as keyof typeof s]), 0) === Number(group.ALL[k as keyof typeof group.ALL]));
  })),
  no_answer: z.array(z.object({ id: label, mode: label, topScore: z.number().nullable(), titles: z.array(z.string()).max(5) })),
});
const summary = results.extend({ sha256: digest, cacheHash: digest, ruleHash: digest, keywords: z.union([z.literal('fallback'), digest]) }).refine(s => !!s.modes.hybrid);
export function score(questions: Question[], modes: Record<string, Hit[]>) {
  const data = python('score', { questions, modes: z.record(label, z.array(hit)).parse(modes) });
  return results.extend({ tsv: z.string(), report: z.string() }).parse(JSON.parse(data));
}

const rerankMode = z.enum(['off', 'batch20', 'pair50']);
type Measurement = { mode: z.infer<typeof rerankMode>; floor: number; allowPaid: boolean };
const cap = 8_000_000;
function planMeasurement(count: number, options: Measurement) {
  const { mode, floor, allowPaid } = options;
  rerankMode.parse(mode);
  z.number().min(0).max(1).parse(floor);
  if (mode === 'off') {
    if (floor || allowPaid) throw Error('USAGE');
    return 10;
  }
  // Rounded up from 10 Dec batch-v1 and AI Search noul-v2 usage.
  const pool = mode === 'batch20' ? 20 : 50;
  const estimatedTokens = count * pool * (pool === 20 ? 800 : 850);
  console.log(JSON.stringify({ mode, floor, estimatedTokens, estimatedUSD: estimatedTokens * 0.042 / 1e6,
    tokenCap: cap, capUSD: 0.336 }));
  if (!allowPaid) throw Error('ALLOW_PAID_REQUIRED');
  if (estimatedTokens > cap) throw Error('TOKEN_CAP');
  return pool;
}

async function measure(set: SetFile, hits: Hit[], options: Measurement) {
  const { AzureCliCredential } = await import('@azure/identity');
  const credential = new AzureCliCredential();
  let access: { token: string; expiresOnTimestamp: number } | undefined;
  async function token(signal: AbortSignal) {
    if (!access || access.expiresOnTimestamp < Date.now() + 60_000) {
      access = await credential.getToken(decisionScope, { abortSignal: signal });
    }
    return access.token;
  }
  const budget = new TokenBudget(cap);
  const ranked: Hit[] = [];
  const questions = [];
  for (const q of set.questions) {
    const candidates = hits.filter(h => h.id === q.id).map(h => ({ ...h, id: h.chunk }));
    const result = await rerank(q.question, candidates, {
      mode: options.mode === 'batch20' ? 'batch' : 'pairwise', floor: options.floor, token, budget,
    });
    // Never publish a mixed baseline/reranked score or spend past an uncertain failure.
    if (result.log.fallback) throw Error('RERANK_' + result.log.fallback.toUpperCase());
    const kept = result.rows.slice(0, 10);
    ranked.push(...kept.map(row => ({ ...row, id: q.id })));
    questions.push({ id: q.id, kept: kept.length, ...result.log });
  }
  return { ranked, details: { mode: options.mode, floor: options.floor, questions,
    inputTokens: questions.reduce((n, q) => n + q.tokens, 0), chargedAgainstCap: budget.used } };
}

export async function run(set: SetFile, index?: string, pg = postgres, root = join(homedir(), 'openpulse-evidence'),
  keywordPath?: string, retrieval: 'postgres' | 'index' = 'postgres',
  measurement: Measurement = { mode: 'off', floor: 0, allowPaid: false }) {
  if (index !== undefined && measurement.mode !== 'off') throw Error('USAGE');
  const pool = planMeasurement(set.questions.length, measurement);
  if (retrieval === 'index' && (index !== undefined || keywordPath !== undefined)) throw Error('USAGE');
  if (!set.sealed) throw Error('UNSEALED');
  const { vectors } = cacheFor(set, false);
  const cacheHash = seal(vectors);
  const started = new Date().toISOString();
  const given = keywordPath === undefined ? undefined : loadKeywords(set, keywordPath);
  const modes: Record<string, Hit[]> = { hybrid: retrieval === 'index'
    ? await adapterHits(set, vectors, pool) : pg(query(set, vectors, given?.keywords, pool)) };
  const measured = measurement.mode === 'off' ? undefined : await measure(set, modes.hybrid, measurement);
  if (measured) modes.hybrid = measured.ranked;
  if (index !== undefined) modes.search = await search(set, vectors, index);
  const { tsv, report, ...metrics } = score(set.questions, modes);
  const data = { ...metrics, rerank: measured?.details, sha256: set.sha256, fileHash: set.fileHash, started, cacheHash, model,
    ruleHash: hash(readFileSync(join(here, 'r0_relevance.py'), 'utf8')), keywords: given?.hash ?? 'fallback', retrieval, searchIndex: retrieval === 'index' ? 'knowledge' : index ?? null };
  summary.parse(data);
  const header = retrieval === 'index' ? 'Retrieval: knowledge alias (hybrid)\n\n' : '';
  const counts = measured ? '\n## ' + measurement.mode + ' with floor ' + measurement.floor +
    '\n\n| Question | Chunks kept |\n|---|---:|\n' +
    measured.details.questions.map(q => '| ' + q.id + ' | ' + q.kept + ' |\n').join('') : '';
  const files = { 'run.tsv': tsv, 'report.md': header + report + counts, 'summary.json': JSON.stringify(data, null, 2) + '\n' };
  const folder = join(root, `harness-${set.name}-${started.replace(/[-:.]/gu, '')}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(folder, { mode: 0o700 });
  const sums = Object.entries(files).map(([name, body]) => {
    privateFile(join(folder, name), body);
    return hash(body) + '  ' + name + '\n';
  });
  privateFile(join(folder, 'SHA256SUMS'), sums.join(''));
  return folder;
}

export function compare(current: unknown, baseline: unknown) {
  const a = summary.parse(current), b = summary.parse(baseline);
  const keys = (obj: object) => Object.keys(obj).sort().join(',');
  if (a.sha256 !== b.sha256 || a.cacheHash !== b.cacheHash || a.ruleHash !== b.ruleHash || a.keywords !== b.keywords ||
    keys(a.modes) !== keys(b.modes)) throw Error('INCOMPATIBLE');
  const failures: string[] = [];
  for (const mode of Object.keys(b.modes) as Array<keyof typeof b.modes>) {
    const now = a.modes[mode], old = b.modes[mode];
    if (keys(now) !== keys(old)) throw Error('INCOMPATIBLE');
    for (const [c, previous] of Object.entries(old)) {
      if (now[c].n !== previous.n) throw Error('INCOMPATIBLE');
      const fails = (loss: number, unit: number) => c === 'ALL' ? loss > unit : loss >= 2 * unit;
      if (fails(previous.hits5 - now[c].hits5, 1)) failures.push(mode + '/' + c + '/Hit@5');
      if (fails(previous.reciprocalUnits - now[c].reciprocalUnits, 2520)) failures.push(mode + '/' + c + '/MRR');
    }
  }
  return failures;
}

function measurementArgs(action: string, values: { rerank?: string; floor?: string; 'allow-paid'?: boolean }) {
  if ((values.rerank !== undefined || values.floor !== undefined || values['allow-paid']) && action !== 'run') throw Error('USAGE');
  const mode = rerankMode.parse(values.rerank ?? 'off');
  if (values.floor !== undefined && (!values.floor.trim() || mode === 'off')) throw Error('USAGE');
  return { mode, floor: Number(values.floor ?? 0), allowPaid: !!values['allow-paid'] };
}

async function main() {
  const { values, positionals: [action, path, other, ...rest] } = parseArgs({ allowPositionals: true,
    options: { rerank: { type: 'string' }, floor: { type: 'string' }, 'allow-paid': { type: 'boolean' }, retrieval: { type: 'string' }, 'yes-paid': { type: 'boolean' }, 'search-index': { type: 'string' }, keywords: { type: 'string' } } });
  if (action === 'entity-fixture') {
    if (!path || !other || rest.length || Object.keys(values).length) throw Error('USAGE');
    const { runEntityFixtures } = await import('./entity-fixtures');
    const result = runEntityFixtures(path,other,seal);
    console.log(JSON.stringify(result));
    process.exitCode = result.failures ? 1 : 0;
    return;
  }
  const measurement = measurementArgs(action, values);
  const retrieval = values.retrieval ?? 'postgres';
  if ((retrieval !== 'postgres' && retrieval !== 'index') || (values.retrieval !== undefined && action !== 'run')) throw Error('USAGE');
  if (!path || rest.length || (action === 'compare') !== Boolean(other) ||
    (values['yes-paid'] && action !== 'embed') || ((values['search-index'] !== undefined || values.keywords !== undefined) && action !== 'run')) throw Error('USAGE');
  if (action === 'compare') {
    const failures = compare(read(path), read(other));
    console.log(JSON.stringify({ failures }));
    process.exitCode = failures.length ? 1 : 0;
    return;
  }
  const set = loadSet(path, action === 'plan');
  if (action === 'plan') {
    const classes: Record<string, number> = Object.create(null);
    for (const q of set.questions) classes[q.class] = (classes[q.class] ?? 0) + 1;
    console.log(JSON.stringify({ sha256: set.sha256, fileHash: set.fileHash, sealed: set.sealed,
      total: set.questions.length, classes, uniqueEmbeddings: new Set(set.questions.map(key)).size,
      run: 'Cached vectors only, fallback keywords unless --keywords gives a frozen file, read-only Postgres hybrid top 10, optional --search-index hybrid. Separate no_answer diagnostics. Private evidence and checksums.' }));
  } else if (action === 'embed') {
    console.log(JSON.stringify({ embedded: await embed(set, !!values['yes-paid']) }));
  } else if (action === 'run') console.log(await run(set, values['search-index'], undefined, undefined, values.keywords, retrieval, measurement));
  else throw Error('USAGE');
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((e: unknown) => {
    const safe = e instanceof Error && /^[A-Z_]{3,32}$/u.test(e.message) ? e.message : 'INVALID_INPUT_OR_RUN_FAILED';
    console.error('Harness refused', safe);
    process.exitCode = 2;
  });
}
