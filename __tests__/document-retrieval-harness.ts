import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Offline document-retrieval harness.
//
// What is real: lib/knowledge/search.ts — every candidate path, the scoring,
// the merge and the final assembly — runs unmodified against this corpus.
//
// What is replaced, and why it cannot be claimed as more than it is:
//   - The Supabase client is an in-memory table that honours exactly the query
//     operations search.ts issues (select/order/limit/ilike/in) and records
//     every one, so a test can prove a filter reached each path.
//   - The two retrieval RPCs are a MODEL of match_knowledge_chunks' contract:
//     a vector leg and an FTS leg, each ranked over the eligible rows and cut at
//     2 x match_count, fused by reciprocal rank. The class filter is applied
//     BEFORE ranking, which is the property the SQL migration guarantees and is
//     verified against real PostgreSQL + pgvector separately.
//   - Vectors are SUPPLIED, not learned: a deterministic hashed bag of words.
//     They make the vector leg's plumbing measurable (which rows it can reach,
//     whether a filter starves it) and say nothing about semantic embedding
//     quality.
// ---------------------------------------------------------------------------

export interface CorpusPassage {
  id: string;
  source_title: string;
  document_type: string;
  chunk_index: number;
  origin: string;
  full_chunk_sha256: string;
  excerpt_offset: number;
  created_at: string;
  content: string;
}

export interface KnowledgeRowFixture {
  id: string;
  passage_id: string;
  content: string;
  source_title: string;
  title: string;
  document_type: string;
  topic_tags: string[];
  chunk_index: number;
  created_at: string;
  classification_status: string;
  embedding: number[];
}

const CORPUS_PATH = path.join(__dirname, 'fixtures', 'document-retrieval-corpus.json');

export function loadCorpusPassages(): CorpusPassage[] {
  return (JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as { passages: CorpusPassage[] }).passages;
}

/** Deterministic UUID-shaped id, so result identity is stable across runs. */
function rowUuid(passageId: string): string {
  const h = createHash('sha256').update(passageId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function buildKnowledgeRows(passages: CorpusPassage[] = loadCorpusPassages()): KnowledgeRowFixture[] {
  return passages.map((p) => ({
    id: rowUuid(p.id),
    passage_id: p.id,
    content: p.content,
    source_title: p.source_title,
    // Promotion writes title = source_title; the fallbacks query both columns.
    title: p.source_title,
    document_type: p.document_type,
    topic_tags: [],
    chunk_index: p.chunk_index,
    created_at: p.created_at,
    classification_status: 'review',
    embedding: suppliedVector(p.content),
  }));
}

// ---------------------------------------------------------------------------
// Supplied vectors
// ---------------------------------------------------------------------------

const VECTOR_DIMENSIONS = 256;

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Hashed bag of words, L2-normalised. Deterministic and local. */
export function suppliedVector(text: string): number[] {
  const vector = new Array<number>(VECTOR_DIMENSIONS).fill(0);
  for (const token of words(text)) {
    if (token.length < 3) continue;
    vector[fnv1a(token) % VECTOR_DIMENSIONS] += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vector.map((v) => v / norm);
}

function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return 1 - dot;
}

// ---------------------------------------------------------------------------
// In-memory client
// ---------------------------------------------------------------------------

export type RecordedFilter =
  | { op: 'ilike'; column: string; value: string }
  | { op: 'in'; column: string; values: string[] };

export interface RecordedQuery {
  kind: 'select';
  table: string;
  filters: RecordedFilter[];
  order?: { column: string; ascending: boolean };
  limit?: number;
}

export interface RecordedRpc {
  kind: 'rpc';
  name: string;
  /** Argument names as sent, and the values that decide selection. */
  argNames: string[];
  matchCount: number;
  keywords: string;
  filterDocumentTypes?: unknown;
}

export interface FakeKnowledgeClientOptions {
  /** false models production before the filtered-retrieval migration is applied. */
  filteredRpcAvailable?: boolean;
  /** Models a deployed filtered function that is wrong and ignores its filter,
   *  so the caller's last line of defence can be exercised. */
  filteredRpcIgnoresFilter?: boolean;
}

export const FILTERED_RPC = 'match_knowledge_chunks_by_type';
export const UNFILTERED_RPC = 'match_knowledge_chunks';
const UNFILTERED_ARGS = new Set(['query_embedding', 'query_keywords', 'match_count', 'rrf_k']);
const FILTERED_ARGS = new Set([...UNFILTERED_ARGS, 'filter_document_types']);

function ilikeToRegExp(pattern: string): RegExp {
  let source = '';
  for (const ch of pattern) {
    if (ch === '%') source += '[\\s\\S]*';
    else if (ch === '_') source += '[\\s\\S]';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

/** websearch_to_tsquery('simple', q) for the plain keyword strings the
 *  extractor produces: whitespace-separated words are ANDed, `or` separates
 *  alternatives. */
function websearchGroups(keywords: string): string[][] {
  const groups: string[][] = [[]];
  for (const token of words(keywords)) {
    if (token === 'or') groups.push([]);
    else groups[groups.length - 1].push(token);
  }
  return groups.filter((g) => g.length > 0);
}

interface RankedId { id: string; rank: number }

function rankVector(rows: KnowledgeRowFixture[], query: number[], cap: number): RankedId[] {
  return rows
    .map((row) => ({ id: row.id, distance: cosineDistance(query, row.embedding) }))
    .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
    .slice(0, cap)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

function rankFts(rows: KnowledgeRowFixture[], keywords: string, cap: number): RankedId[] {
  const groups = websearchGroups(keywords);
  if (groups.length === 0) return [];
  return rows
    .map((row) => {
      // The production trigger indexes title and content (plus empty fields).
      const tokens = words(`${row.title} ${row.content}`);
      const present = new Set(tokens);
      const matches = groups.some((group) => group.every((t) => present.has(t)));
      const hits = matches ? tokens.filter((t) => groups.some((g) => g.includes(t))).length : 0;
      return { id: row.id, matches, hits };
    })
    .filter((entry) => entry.matches)
    .sort((a, b) => b.hits - a.hits || a.id.localeCompare(b.id))
    .slice(0, cap)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
}

function matchedBy(vectorRank: number | undefined, ftsRank: number | undefined): string {
  if (vectorRank && ftsRank) return 'both';
  return vectorRank ? 'vector' : 'fts';
}

/** The contract of match_knowledge_chunks[_by_type]: legs ranked over the
 *  eligible rows, each cut at 2N, fused by RRF, top N returned. */
function runRetrievalModel(
  rows: KnowledgeRowFixture[],
  args: Record<string, unknown>,
  documentTypes: string[] | null
) {
  const matchCount = Number(args.match_count ?? 20);
  const rrfK = Number(args.rrf_k ?? 60);
  const cap = matchCount * 2;
  const eligible = rows.filter(
    (row) =>
      row.embedding.length > 0 &&
      row.classification_status !== 'rejected' &&
      (documentTypes === null || documentTypes.includes(row.document_type))
  );
  const vec = rankVector(eligible, args.query_embedding as number[], cap);
  const fts = rankFts(eligible, String(args.query_keywords ?? ''), cap);
  const missing = cap + 1;
  const ids = [...new Set([...vec.map((v) => v.id), ...fts.map((f) => f.id)])];
  const byId = new Map(rows.map((row) => [row.id, row]));

  return ids
    .map((id) => {
      const vRank = vec.find((v) => v.id === id)?.rank;
      const fRank = fts.find((f) => f.id === id)?.rank;
      const row = byId.get(id)!;
      return {
        id,
        source_title: row.source_title,
        document_type: row.document_type,
        content: row.content,
        chunk_index: row.chunk_index,
        institution: null,
        province_tags: [],
        topic_tags: row.topic_tags,
        embedding_model_version: 'text-embedding-3-small',
        rrf_score: 1 / (rrfK + (vRank ?? missing)) + 1 / (rrfK + (fRank ?? missing)),
        vector_rank: vRank ?? missing,
        fts_rank: fRank ?? missing,
        matched_by: matchedBy(vRank, fRank),
      };
    })
    .sort((a, b) => b.rrf_score - a.rrf_score || a.id.localeCompare(b.id))
    .slice(0, matchCount);
}

class QueryBuilder implements PromiseLike<{ data: unknown; error: { message: string } | null }> {
  private readonly record: RecordedQuery;
  private columns: string[] = [];

  constructor(
    private readonly rows: KnowledgeRowFixture[],
    table: string,
    private readonly log: Array<RecordedQuery | RecordedRpc>
  ) {
    this.record = { kind: 'select', table, filters: [] };
  }

  select(columns: string) { this.columns = columns.split(',').map((c) => c.trim()); return this; }
  order(column: string, options?: { ascending?: boolean }) {
    this.record.order = { column, ascending: options?.ascending ?? true };
    return this;
  }
  limit(count: number) { this.record.limit = count; return this; }
  ilike(column: string, value: string) { this.record.filters.push({ op: 'ilike', column, value }); return this; }
  in(column: string, values: string[]) { this.record.filters.push({ op: 'in', column, values: [...values] }); return this; }

  private execute() {
    this.log.push(this.record);
    if (this.record.table !== 'knowledge_chunks') {
      return { data: null, error: { message: `unexpected table ${this.record.table}` } };
    }
    let result = [...this.rows];
    for (const filter of this.record.filters) {
      if (filter.op === 'ilike') {
        const re = ilikeToRegExp(filter.value);
        result = result.filter((row) => re.test(String((row as unknown as Record<string, unknown>)[filter.column] ?? '')));
      } else {
        result = result.filter((row) => filter.values.includes(String((row as unknown as Record<string, unknown>)[filter.column])));
      }
    }
    if (this.record.order) {
      const { column, ascending } = this.record.order;
      result.sort((a, b) => {
        const av = String((a as unknown as Record<string, unknown>)[column]);
        const bv = String((b as unknown as Record<string, unknown>)[column]);
        return (ascending ? 1 : -1) * av.localeCompare(bv) || a.id.localeCompare(b.id);
      });
    }
    if (this.record.limit !== undefined) result = result.slice(0, this.record.limit);
    const data = result.map((row) =>
      Object.fromEntries(this.columns.map((c) => [c, (row as unknown as Record<string, unknown>)[c]]))
    );
    return { data, error: null };
  }

  then<TResult1, TResult2>(
    onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }
}

export function createFakeKnowledgeClient(
  rows: KnowledgeRowFixture[],
  options: FakeKnowledgeClientOptions = {}
) {
  const log: Array<RecordedQuery | RecordedRpc> = [];
  const filteredAvailable = options.filteredRpcAvailable ?? true;

  const client = {
    from: (table: string) => new QueryBuilder(rows, table, log),
    rpc: async (name: string, args: Record<string, unknown>) => {
      log.push({
        kind: 'rpc',
        name,
        argNames: Object.keys(args).sort(),
        matchCount: Number(args.match_count),
        keywords: String(args.query_keywords ?? ''),
        filterDocumentTypes: args.filter_document_types,
      });
      // PostgREST resolves a function by name AND argument names: an unknown
      // combination is a "function not found" error, never a silent match.
      const notFound = { data: null, error: { message: `PGRST202 Could not find the function public.${name}` } };
      const argNames = Object.keys(args);
      if (name === UNFILTERED_RPC) {
        if (!argNames.every((a) => UNFILTERED_ARGS.has(a))) return notFound;
        return { data: runRetrievalModel(rows, args, null), error: null };
      }
      if (name === FILTERED_RPC) {
        if (!filteredAvailable || !argNames.every((a) => FILTERED_ARGS.has(a))) return notFound;
        const types = args.filter_document_types;
        // SQL: document_type = any(null or '{}') matches nothing.
        const list = Array.isArray(types) ? types.map(String) : [];
        return { data: runRetrievalModel(rows, args, options.filteredRpcIgnoresFilter ? null : list), error: null };
      }
      return notFound;
    },
  };

  return { client, log };
}
