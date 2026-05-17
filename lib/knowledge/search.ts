import { createClient } from '@supabase/supabase-js';
import { embedText } from './embed';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const DEFAULT_KNOWLEDGE_LIMIT = 10;
const CANDIDATE_LIMIT = 1200;
const KNOWLEDGE_SELECT = [
  'id',
  'content',
  'chunk_text',
  'source',
  'document_name',
  'source_type',
  'document_type',
  'section',
  'chunk_index',
  'created_at',
].join(', ');

const STOPWORDS = new Set([
  'according',
  'about',
  'around',
  'between',
  'does',
  'from',
  'have',
  'into',
  'mean',
  'must',
  'need',
  'role',
  'said',
  'says',
  'that',
  'the',
  'their',
  'this',
  'what',
  'when',
  'where',
  'which',
  'with',
]);

const DOCUMENT_TRIGGER_PATTERNS = [
  /\bconstitution\b/i,
  /\bchapter\s*9\b/i,
  /\bpopia\b/i,
  /\bprotection\s+of\s+personal\s+information\b/i,
  /\bact\b/i,
  /\bgnu\b/i,
  /\bstatement\s+of\s+intent\b/i,
  /\bmanifesto\b/i,
  /\breport\b/i,
  /\bdocument\b/i,
  /\bgovernance\b/i,
  /\blegal\b/i,
  /\blaw\b/i,
  /\bpolicy\b/i,
  /\bsona\b/i,
  /\bbudget\b/i,
  /\biec\b/i,
  /\bstats\s+sa\b/i,
  /\bzondo\b/i,
];

export type KnowledgeRetrievalMethod = 'vector' | 'keyword' | 'source_title';

export interface SearchResult {
  id?: string;
  content: string;
  source: string;
  source_type: string;
  section?: string;
  chunk_index?: number | null;
  similarity: number;
  retrieval_method: KnowledgeRetrievalMethod;
}

export interface KnowledgeSearchResponse {
  results: SearchResult[];
  vectorAttempted: boolean;
  keywordFallbackUsed: boolean;
  sourceTitleFallbackUsed: boolean;
  sources: string[];
}

type KnowledgeRow = {
  id?: string | null;
  content?: string | null;
  chunk_text?: string | null;
  source?: string | null;
  document_name?: string | null;
  source_type?: string | null;
  document_type?: string | null;
  section?: string | null;
  chunk_index?: number | null;
  created_at?: string | null;
};

type RankedResult = SearchResult & {
  keywordScore: number;
  sourceScore: number;
  vectorRank: number;
};

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[-_/]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => normalizeText(value)).filter(Boolean))];
}

export function isDocumentKnowledgeQuery(query: string): boolean {
  return DOCUMENT_TRIGGER_PATTERNS.some((pattern) => pattern.test(query));
}

function expandedDocumentTerms(query: string): string[] {
  const normalized = normalizeText(query);
  const terms: string[] = [];

  if (/\bconstitution\b|\bchapter\s*9\b|\bstate institutions\b/.test(normalized)) {
    terms.push(
      'constitution',
      'chapter 9',
      'state institutions supporting constitutional democracy',
      'public protector',
      'human rights commission',
      'commission for gender equality',
      'auditor general',
      'electoral commission',
      'independent',
      'impartial',
      'without fear favour or prejudice'
    );
  }

  if (/\bpopia\b|\bprotection of personal information\b|\bpersonal information\b|\blawful processing\b/.test(normalized)) {
    terms.push(
      'popia',
      'protection of personal information',
      'lawful processing',
      'personal information',
      'processing of personal information',
      'accountable',
      'processing limitation',
      'specific purpose'
    );
  }

  if (/\bgnu\b|\bstatement of intent\b|\bcooperation\b|\bconsensus\b|\bsufficient consensus\b/.test(normalized)) {
    terms.push(
      'gnu',
      'statement of intent',
      'foundational principles',
      'consultation',
      'parties',
      'executive',
      'consensus',
      'sufficient consensus',
      'national interest',
      'cooperation'
    );
  }

  if (/\biec\b|\belectoral commission\b|\belection\b/.test(normalized)) {
    terms.push('iec', 'electoral commission', 'election', 'electoral');
  }

  if (/\bstats\s+sa\b|\bstatistics south africa\b/.test(normalized)) {
    terms.push('stats sa', 'statistics south africa');
  }

  if (/\bzondo\b/.test(normalized)) {
    terms.push('zondo', 'state capture', 'commission');
  }

  return terms;
}

function getQueryTerms(query: string): string[] {
  const normalized = normalizeText(query);
  const tokens = normalized
    .split(' ')
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));

  return uniqueStrings([
    normalized,
    ...tokens,
    ...expandedDocumentTerms(query),
  ]).slice(0, 40);
}

function rowContent(row: KnowledgeRow): string {
  return row.content ?? row.chunk_text ?? '';
}

function rowSource(row: KnowledgeRow): string {
  return row.source ?? row.document_name ?? '';
}

function rowSourceType(row: KnowledgeRow): string {
  return row.source_type ?? row.document_type ?? '';
}

function rowKey(result: SearchResult): string {
  return result.id
    ?? `${result.source}:${result.chunk_index ?? 'unknown'}:${result.content.slice(0, 120)}`;
}

function fieldScore(text: string, terms: string[], phraseWeight: number, tokenWeight: number): number {
  const normalized = normalizeText(text);
  if (!normalized) return 0;

  let score = 0;
  for (const term of terms) {
    if (term.length < 3 || !normalized.includes(term)) continue;
    score += term.includes(' ') ? phraseWeight : tokenWeight;
  }
  return score;
}

function scoreKeywordMatch(row: KnowledgeRow, terms: string[]): number {
  return (
    fieldScore(rowContent(row), terms, 14, 4) +
    fieldScore(row.section ?? '', terms, 9, 3) +
    fieldScore(rowSource(row), terms, 10, 4) +
    fieldScore(rowSourceType(row), terms, 6, 2)
  );
}

function scoreSourceTitleMatch(row: KnowledgeRow, terms: string[]): number {
  return (
    fieldScore(rowSource(row), terms, 18, 8) +
    fieldScore(row.document_name ?? '', terms, 18, 8) +
    fieldScore(rowSourceType(row), terms, 8, 4) +
    fieldScore(row.document_type ?? '', terms, 8, 4)
  );
}

function toRankedResult(
  row: KnowledgeRow,
  retrievalMethod: KnowledgeRetrievalMethod,
  similarity: number,
  terms: string[],
  vectorRank = Number.MAX_SAFE_INTEGER
): RankedResult {
  return {
    id: row.id ?? undefined,
    content: rowContent(row),
    source: rowSource(row),
    source_type: rowSourceType(row),
    section: row.section ?? undefined,
    chunk_index: row.chunk_index ?? null,
    similarity,
    retrieval_method: retrievalMethod,
    keywordScore: scoreKeywordMatch(row, terms),
    sourceScore: scoreSourceTitleMatch(row, terms),
    vectorRank,
  };
}

function mergeRankedResults(results: RankedResult[]): RankedResult[] {
  const byKey = new Map<string, RankedResult>();

  for (const result of results) {
    if (!result.content.trim()) continue;

    const key = rowKey(result);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, result);
      continue;
    }

    byKey.set(key, {
      ...existing,
      similarity: Math.max(existing.similarity, result.similarity),
      keywordScore: Math.max(existing.keywordScore, result.keywordScore),
      sourceScore: Math.max(existing.sourceScore, result.sourceScore),
      vectorRank: Math.min(existing.vectorRank, result.vectorRank),
      retrieval_method: existing.retrieval_method === 'vector' ? existing.retrieval_method : result.retrieval_method,
    });
  }

  return [...byKey.values()];
}

function sortResults(results: RankedResult[], documentQuery: boolean): RankedResult[] {
  if (documentQuery) {
    return results.sort((a, b) => {
      const aScore = a.keywordScore + a.sourceScore + a.similarity * 10 - a.vectorRank * 0.01;
      const bScore = b.keywordScore + b.sourceScore + b.similarity * 10 - b.vectorRank * 0.01;
      return bScore - aScore;
    });
  }

  return results.sort((a, b) => {
    const aVectorRank = a.vectorRank === Number.MAX_SAFE_INTEGER ? 10000 : a.vectorRank;
    const bVectorRank = b.vectorRank === Number.MAX_SAFE_INTEGER ? 10000 : b.vectorRank;
    return aVectorRank - bVectorRank || (b.keywordScore + b.sourceScore + b.similarity) - (a.keywordScore + a.sourceScore + a.similarity);
  });
}

async function fetchKnowledgeCandidates(): Promise<KnowledgeRow[]> {
  const { data, error } = await supabase
    .from('knowledge_base')
    .select(KNOWLEDGE_SELECT)
    .order('created_at', { ascending: false })
    .limit(CANDIDATE_LIMIT);

  if (error) {
    console.error('[knowledge/search] candidate fetch error:', error.message);
    return [];
  }

  return (data ?? []) as KnowledgeRow[];
}

async function searchByVector(query: string, limit: number, terms: string[]): Promise<RankedResult[]> {
  const queryEmbedding = await embedText(query);

  const { data, error } = await supabase.rpc('match_knowledge_base', {
    query_embedding: queryEmbedding,
    match_threshold: 0.35,
    match_count: limit,
  });

  if (error) {
    console.error('[knowledge/search] RPC error:', error.message);
    return [];
  }

  return ((data ?? []) as KnowledgeRow[])
    .map((row, index) => toRankedResult(
      row,
      'vector',
      Number((row as KnowledgeRow & { similarity?: number }).similarity ?? 0),
      terms,
      index
    ));
}

export async function searchKnowledgeBaseHybrid(
  query: string,
  limit = DEFAULT_KNOWLEDGE_LIMIT
): Promise<KnowledgeSearchResponse> {
  const trimmedQuery = query.trim();
  const effectiveLimit = Math.max(1, limit);
  const terms = getQueryTerms(trimmedQuery);
  const documentQuery = isDocumentKnowledgeQuery(trimmedQuery);
  const rankedResults: RankedResult[] = [];
  let vectorAttempted = false;
  let keywordFallbackUsed = false;
  let sourceTitleFallbackUsed = false;

  if (!trimmedQuery || terms.length === 0) {
    return {
      results: [],
      vectorAttempted,
      keywordFallbackUsed,
      sourceTitleFallbackUsed,
      sources: [],
    };
  }

  try {
    vectorAttempted = true;
    rankedResults.push(...await searchByVector(trimmedQuery, effectiveLimit, terms));
  } catch (err) {
    console.error('[knowledge/search] vector search error:', err instanceof Error ? err.message : String(err));
  }

  const shouldUseFallbacks = documentQuery || rankedResults.length < effectiveLimit;
  if (shouldUseFallbacks) {
    const candidates = await fetchKnowledgeCandidates();

    const keywordMatches = candidates
      .map((row) => ({ row, score: scoreKeywordMatch(row, terms) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, effectiveLimit * 3)
      .map((item) => toRankedResult(item.row, 'keyword', 0.45, terms));

    if (keywordMatches.length > 0) {
      keywordFallbackUsed = true;
      rankedResults.push(...keywordMatches);
    }

    const sourceMatches = candidates
      .map((row) => ({ row, score: scoreSourceTitleMatch(row, terms) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return scoreKeywordMatch(b.row, terms) - scoreKeywordMatch(a.row, terms);
      })
      .slice(0, effectiveLimit * 3)
      .map((item) => toRankedResult(item.row, 'source_title', 0.35, terms));

    if (sourceMatches.length > 0) {
      sourceTitleFallbackUsed = true;
      rankedResults.push(...sourceMatches);
    }
  }

  const results = sortResults(mergeRankedResults(rankedResults), documentQuery)
    .slice(0, effectiveLimit)
    .map(({ keywordScore: _keywordScore, sourceScore: _sourceScore, vectorRank: _vectorRank, ...result }) => result);

  return {
    results,
    vectorAttempted,
    keywordFallbackUsed,
    sourceTitleFallbackUsed,
    sources: [...new Set(results.map((result) => result.source).filter(Boolean))],
  };
}

export async function searchKnowledgeBase(
  query: string,
  limit = DEFAULT_KNOWLEDGE_LIMIT
): Promise<SearchResult[]> {
  const response = await searchKnowledgeBaseHybrid(query, limit);
  return response.results;
}
