import { requestedLegalSectionStart, selectEnumeratedPassage } from '@/lib/knowledge/enumerated-passage';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { embedText } from './embed';
import { extractKeywords } from './extract-keywords';
import { isKnowledgeDocumentType, type KnowledgeDocumentType } from './document-types';
import { PMG_ATTRIBUTION } from '@/lib/ingestion/pmg';

export type { KnowledgeDocumentType } from './document-types';

let supabase: SupabaseClient | null = null;

function getSupabaseClient(): SupabaseClient {
  if (!supabase) {
    supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }

  return supabase;
}

const DEFAULT_KNOWLEDGE_LIMIT = 10;
const CANDIDATE_LIMIT = 1200;
// knowledge_chunks columns (migrated from the legacy knowledge_base schema).
// Legacy names (chunk_text/source/document_name/source_type/section) no longer
// exist on knowledge_chunks and are resolved in-code via the row* helpers.
const KNOWLEDGE_SELECT = [
  'id',
  'content',
  'source_title',
  'title',
  'document_type',
  'topic_tags',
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
  /\bmanifestos?\b/i,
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

const CONSTITUTION_CHAPTER_9_QUERY_PATTERNS = [
  /\bstate\s+institutions\b/i,
  /\bchapter\s*9\b/i,
  /\bchapter\s+nine\b/i,
  /\bstate\s+institutions\s+supporting\s+constitutional\s+democracy\b/i,
  /\bchapter\s*9\s+institutions\b/i,
];

const CONSTITUTION_CHAPTER_9_TERMS = [
  'chapter 9',
  'chapter nine',
  'state institutions supporting constitutional democracy',
  'public protector',
  'south african human rights commission',
  'human rights commission',
  'commission for gender equality',
  'auditor general',
  'electoral commission',
  'independent',
  'impartial',
  'without fear favour or prejudice',
  'subject only to the constitution and the law',
  'organs of state',
  'assist and protect',
  'no person or organ of state may interfere',
  'accountable to the national assembly',
];

const CONSTITUTION_CHAPTER_9_LOOKUP_TERMS = [
  'Chapter 9',
  'State Institutions Supporting Constitutional Democracy',
  'Public Protector',
  'South African Human Rights Commission',
  'Human Rights Commission',
  'Commission for Gender Equality',
  'Auditor-General',
  'Auditor General',
  'Electoral Commission',
  'independent',
  'impartial',
  'without fear, favour or prejudice',
  'subject only to the Constitution and the law',
  'organs of state',
  'assist and protect',
  'no person or organ of state may interfere',
  'accountable to the National Assembly',
];

const MANIFESTO_QUERY_CONTEXT_TERMS = [
  'manifesto',
  'document',
  'policy',
  'policies',
  'focus',
  'focused',
  'focuses',
  'election',
  'elections',
  '2024',
  '2026',
];

const MANIFESTO_COMPARISON_TERMS = [
  'compare',
  'comparison',
  'versus',
  'vs',
];

const MANIFESTO_POLICY_CONTEXT_TERMS = [
  'crime',
  'immigration',
  'governance',
  'reform',
  'jobs',
  'economy',
  'economic',
  'employment',
  'corruption',
  'education',
  'health',
  'service delivery',
  'energy',
  'water',
  'housing',
  'coalition',
  'state',
];

const MANIFESTO_CHUNK_TERMS = [
  'manifesto',
  'priority',
  'priorities',
  'plan',
  'policy',
  'policies',
  'commitment',
  'commitments',
  'focus',
  'focused',
  'deliver',
  'economy',
  'jobs',
  'growth',
  'crime',
  'immigration',
  'foreign nationals',
  'border',
  'policing',
  'law enforcement',
  'corruption',
  'education',
  'health',
  'service delivery',
  'energy',
  'water',
  'housing',
  'governance',
];

/** Words that frame a question about a manifesto rather than name its topic. */
const MANIFESTO_QUESTION_FRAME_TERMS = new Set([
  'say',
  'manifestos',
  'position',
  'positions',
  'stance',
  'view',
  'views',
  'propose',
  'proposes',
  'proposal',
  'proposals',
  'promise',
  'promises',
  'party',
  'fighting',
]);

/** A passage that states the question's topic must outrank passages that only
 *  carry generic manifesto vocabulary, length or an early position. Together
 *  those can add about 215 points (every MANIFESTO_CHUNK_TERMS entry, both
 *  length bonuses and the position bonus), so one topic word outweighs them
 *  all, and a passage stating the whole topic phrase leads. */
const MANIFESTO_TOPIC_TOKEN_WEIGHT = 240;
const MANIFESTO_TOPIC_PHRASE_WEIGHT = 120;

const MANIFESTO_SOURCE_ALIASES: Array<{ sourceTitle: string; aliases: string[] }> = [
  { sourceTitle: 'DA 2024 Election Manifesto', aliases: ['DA', 'Democratic Alliance'] },
  { sourceTitle: 'ANC 2024 Election Manifesto', aliases: ['ANC', 'African National Congress'] },
  { sourceTitle: 'EFF 2024 Election Manifesto', aliases: ['EFF', 'Economic Freedom Fighters'] },
  { sourceTitle: 'MK Party 2024 Election Manifesto', aliases: ['MK', 'MK Party', 'uMkhonto weSizwe'] },
  { sourceTitle: 'IFP 2024 Election Manifesto', aliases: ['IFP', 'Inkatha Freedom Party'] },
  { sourceTitle: 'FF Plus 2024 Election Manifesto', aliases: ['FF Plus', 'FF+', 'Freedom Front Plus'] },
  { sourceTitle: 'Patriotic Alliance 2024 Election Manifesto', aliases: ['PA', 'Patriotic Alliance'] },
  { sourceTitle: 'UDM 2024 Election Manifesto', aliases: ['UDM'] },
  { sourceTitle: 'ACDP 2024 Election Manifesto', aliases: ['ACDP'] },
  { sourceTitle: 'BOSA 2024 Election Manifesto', aliases: ['BOSA', 'Build One South Africa'] },
  { sourceTitle: 'ActionSA 2024 Election Manifesto', aliases: ['ActionSA', 'Action SA'] },
  { sourceTitle: 'Rise Mzansi 2024 Election Manifesto', aliases: ['Rise Mzansi'] },
  { sourceTitle: 'GOOD 2024 Election Manifesto', aliases: ['GOOD'] },
  { sourceTitle: 'Al Jama-ah 2024 Election Manifesto', aliases: ['Al Jama-ah', 'Al Jamaah'] },
  { sourceTitle: 'ANC 2026 Local Government Elections Manifesto', aliases: ['ANC', 'African National Congress'] },
  { sourceTitle: 'DA 2026 Local Government Elections Manifesto', aliases: ['DA', 'Democratic Alliance'] },
  { sourceTitle: 'EFF 2026 Local Government Elections Manifesto (24 July 2026 edition)', aliases: ['EFF', 'Economic Freedom Fighters'] },
  { sourceTitle: 'IFP 2026 Local Government Elections Manifesto (V6)', aliases: ['IFP', 'Inkatha Freedom Party'] },
  { sourceTitle: 'ACDP 2026 Local Government Elections Manifesto', aliases: ['ACDP'] },
  { sourceTitle: 'UDM 2026 Local Government Elections Manifesto', aliases: ['UDM'] },
  { sourceTitle: 'FF Plus 2026 Local Government Elections Manifesto', aliases: ['FF Plus', 'FF+', 'Freedom Front Plus'] },
  { sourceTitle: 'ActionSA 2026 Local Government Elections Manifesto', aliases: ['ActionSA', 'Action SA'] },
  { sourceTitle: 'BOSA 2026 Local Government Elections Manifesto', aliases: ['BOSA', 'Build One South Africa'] },
];

export const CANONICAL_KNOWLEDGE_SOURCE_TITLES = [
  ...MANIFESTO_SOURCE_ALIASES.map((entry) => entry.sourceTitle),
  'Constitution of the Republic of South Africa, 1996',
  'Protection of Personal Information Act 4 of 2013',
  'GNU Statement of Intent 2024',
];

const NAMED_KNOWLEDGE_SOURCE_TITLES = [
  'Constitution of the Republic of South Africa, 1996',
  'Protection of Personal Information Act 4 of 2013',
  'GNU Statement of Intent 2024',
  'National Budget Speech 2026',
  'IEC 2021 Local Government Election Results',
  'IEC 2024 National and Provincial Election Results',
  'State Capture Implementation Progress Report (2025)',
  'Zondo Commission (State Capture) Report Part IV Vol 4: The Capture of Eskom (2022)',
  'My Vote Counts Analysis of IEC Party Funding Report 2023/24 (2025)',
  'State of the Nation Address 2025',
  'State of the Nation Address Highlights (2026)',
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
  matched_terms?: string[];
  // Populated by the hybrid RRF function (match_knowledge_chunks).
  rrf_score?: number;
  matched_by?: string;
}

export interface KnowledgeSearchResponse {
  results: SearchResult[];
  vectorAttempted: boolean;
  keywordFallbackUsed: boolean;
  sourceTitleFallbackUsed: boolean;
  sources: string[];
  /** The class restriction applied to every path, or null when none was asked for. */
  documentTypeFilter?: KnowledgeDocumentType[] | null;
  /** A filter was requested but the filtered vector RPC could not run. The
   *  vector leg then contributes nothing; it is never replaced by the
   *  unfiltered RPC, which would widen the requested class. */
  vectorFilterUnavailable?: boolean;
  /** Rows outside the requested classes removed by the final guard. Every path
   *  filters at the source, so anything above zero means a path leaked. */
  filterViolationsDropped?: number;
}

export interface KnowledgeSearchOptions {
  /**
   * Restricts EVERY retrieval path — the vector/FTS RPC, the broad keyword and
   * source-title scan, and the Constitution and manifesto fallbacks — to these
   * document classes. Omit it for the unrestricted behaviour. An empty list or
   * an unknown class is a caller error and throws before any query runs: an
   * empty filter must never be read as "no filter", which would widen it.
   */
  documentTypes?: readonly KnowledgeDocumentType[];
  /** Effective user qualifiers, separated from prior-answer search terms. */
  manifestoIdentityQuery?: string;
  /** Carry the resolved request domain through retrieval, including follow-ups. */
  documentQuery?: boolean;
}

export const FILTERED_KNOWLEDGE_RPC = 'match_knowledge_chunks_by_type';

/** Validates and canonicalises a filter; null means none was requested. */
export function resolveDocumentTypeFilter(options?: KnowledgeSearchOptions): KnowledgeDocumentType[] | null {
  const requested = options?.documentTypes;
  if (requested === undefined) return null;
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new TypeError('INVALID_DOCUMENT_TYPE_FILTER: documentTypes must be a non-empty list when given');
  }
  const unknown = requested.filter((t) => !isKnowledgeDocumentType(t));
  if (unknown.length > 0) {
    throw new TypeError(`INVALID_DOCUMENT_TYPE_FILTER: unknown document type(s) ${unknown.map(String).join(', ')}`);
  }
  return [...new Set(requested)].sort();
}

type KnowledgeRow = {
  id?: string | null;
  content?: string | null;
  // knowledge_chunks columns
  source_title?: string | null;
  title?: string | null;
  document_type?: string | null;
  topic_tags?: string[] | null;
  // legacy knowledge_base columns (kept optional for back-compat; unused at runtime)
  chunk_text?: string | null;
  source?: string | null;
  document_name?: string | null;
  source_type?: string | null;
  section?: string | null;
  chunk_index?: number | null;
  created_at?: string | null;
};

type RankedResult = SearchResult & {
  keywordScore: number;
  sourceScore: number;
  vectorRank: number;
  rpcOrder?: number;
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
  return DOCUMENT_TRIGGER_PATTERNS.some((pattern) => pattern.test(query))
    || findManifestoSourceTitles(query).length > 0
    || explicitlyNamedKnowledgeTitles(query).length > 0;
}

function explicitlyNamedKnowledgeTitles(query: string): string[] {
  const normalized = normalizeText(query);
  const titles = NAMED_KNOWLEDGE_SOURCE_TITLES.filter(title => normalized.includes(normalizeText(title)));
  const sectionQuestion = /(?:\bsection\s+|§\s*)\d{1,3}\b/i.test(query);
  if (sectionQuestion && /\bpopia\b/i.test(query)) titles.push('Protection of Personal Information Act 4 of 2013');
  if (sectionQuestion && /\bconstitution\b/i.test(query)) {
    titles.push('Constitution of the Republic of South Africa, 1996');
  }
  return [...new Set(titles)];
}

function isConstitutionChapter9Query(query: string): boolean {
  const normalized = normalizeText(query);
  return CONSTITUTION_CHAPTER_9_QUERY_PATTERNS.some((pattern) => pattern.test(query))
    || normalized.includes('chapter 9')
    || normalized.includes('chapter nine')
    || normalized.includes('state institutions supporting constitutional democracy');
}

function hasManifestoQueryContext(query: string): boolean {
  const normalized = normalizeText(query);
  if (MANIFESTO_QUERY_CONTEXT_TERMS.some((term) => normalized.includes(term))) return true;

  const isComparison = MANIFESTO_COMPARISON_TERMS.some((term) => hasNormalizedPhrase(normalized, term));
  const hasPolicyTopic = MANIFESTO_POLICY_CONTEXT_TERMS.some((term) => normalized.includes(term));
  return isComparison && hasPolicyTopic;
}

function hasNormalizedPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false;
  const pattern = new RegExp(`(^|\\s)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
  return pattern.test(text);
}

/** Constraints describe source identity, not dates or places mentioned inside
 * a passage. Unspecified cycles remain distinct sources; no latest-edition
 * assumption is made. A requested but unavailable edition yields no substitute. */
function manifestoIdentityConstraints(query: string) {
  const years = [...query.matchAll(/\b(?:19|20)\d{2}\b/g)].map(m => m[0]);
  const local = /\b(?:local government|municipal)(?: elections?)?\s+manifesto|\b(?:local government|municipal) elections?\b|\blge\b/i.test(query);
  const national = /\b(?:national|provincial)(?: and (?:national|provincial))?(?: elections?)?\s+manifesto|\b(?:national|provincial) elections?\b/i.test(query);
  const versions = [...query.matchAll(/\b(?:v|version\s*)(\d+)\b/gi)].map(m => `v${Number(m[1])}`);
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const dates = [
    ...[...query.matchAll(/\b(\d{1,2})[./](\d{1,2})(?:[./]20\d{2})?\b/g)].map(m => `${Number(m[1])}-${Number(m[2])}`),
    ...[...query.matchAll(/\b20\d{2}-(\d{2})-(\d{2})\b/g)].map(m => `${Number(m[2])}-${Number(m[1])}`),
    ...[...query.matchAll(/\b(\d{1,2})\s+([a-z]+)\b/gi)]
      .filter(m => months.includes(m[2].toLowerCase()))
      .map(m => `${Number(m[1])}-${months.indexOf(m[2].toLowerCase()) + 1}`),
  ];
  const unavailableLanguage = /\b(?:setswana|afrikaans|isizulu|isixhosa|sesotho)\b/i.test(query);
  const unknownEdition = /\bedition\b/i.test(query) && !dates.length && !versions.length
    && !/\b(?:19|20)\d{2}\s+edition\b/i.test(query);
  return (sourceTitle: string): boolean => {
    const source = normalizeText(sourceTitle);
    const year = source.match(/\b(?:19|20)\d{2}\b/)?.[0];
    const isLocal = source.includes('local government elections');
    if (years.length && (!year || !years.includes(year))) return false;
    if (local && !national && !isLocal) return false;
    if (national && !local && isLocal) return false;
    if (versions.length && !versions.some(v => hasNormalizedPhrase(source, v))) return false;
    if (dates.length && !(dates.includes('24-7') && source.includes('24 july 2026 edition'))) return false;
    // Only reviewed English editions are registered in this catalogue.
    if (unavailableLanguage || unknownEdition) return false;
    return true;
  };
}

type ManifestoAlias = typeof MANIFESTO_SOURCE_ALIASES[number];

/** True when the (already normalised) text names this entry's party alias. */
function entryNamedIn(entry: ManifestoAlias, normalizedText: string): boolean {
  return entry.aliases.some(alias => hasNormalizedPhrase(normalizedText, normalizeText(alias)));
}

function explicitlyNamesManifestoParty(entry: ManifestoAlias, query: string): boolean {
  return (entry.sourceTitle !== 'GOOD 2024 Election Manifesto' || /\bGOOD\b/.test(query))
    && entryNamedIn(entry, normalizeText(query));
}

function manifestoEntryMatchesQuery(entry: ManifestoAlias, query: string, clauses: string[], named: ManifestoAlias[]): boolean {
  const ownClauses = clauses.filter(clause => explicitlyNamesManifestoParty(entry, clause));
  const otherPartyClause = clauses.some(clause => !explicitlyNamesManifestoParty(entry, clause)
    && named.some(other => explicitlyNamesManifestoParty(other, clause)));
  const hasRejectingClause = ownClauses.some(clause => !manifestoIdentityConstraints(clause)(entry.sourceTitle));
  const separatelyNamed = otherPartyClause || hasRejectingClause;
  if (!separatelyNamed) return manifestoIdentityConstraints(query)(entry.sourceTitle);
  // A separately named party owns its own cycle, type and edition qualifiers.
  // Unnamed continuations still apply to shared subjects ("ANC 2024 and 2026").
  const sharedClauses = clauses.filter(clause => !named.some(other => explicitlyNamesManifestoParty(other, clause)));
  // A single election year is also shared in "ANC and DA 2024". Different
  // explicit years stay attached to their separately named subjects.
  const years = [...new Set(query.match(/\b(?:19|20)\d{2}\b/g) ?? [])];
  const sharedYear = years.length === 1 ? years[0] : '';
  return ownClauses.some(clause => manifestoIdentityConstraints([clause, ...sharedClauses, sharedYear].join(' '))(entry.sourceTitle));
}

function manifestoQuerySelection(query: string): { active: boolean; titles: string[] } {
  if (!hasManifestoQueryContext(query)) return { active: false, titles: [] };
  const named = MANIFESTO_SOURCE_ALIASES.filter(entry => explicitlyNamesManifestoParty(entry, query));
  const active = named.length > 0 || /\bmanifestos?\b/i.test(query);
  const catalogue = named.length ? named : MANIFESTO_SOURCE_ALIASES;
  const clauses = query.split(/;|\b(?:and|versus|with)\b|\bvs\b\.?/i);
  return { active, titles: active ? catalogue.filter(entry => manifestoEntryMatchesQuery(entry, query, clauses, named)).map(entry => entry.sourceTitle) : [] };
}

function findManifestoSourceTitles(query: string): string[] {
  const selection = manifestoQuerySelection(query);
  const named = MANIFESTO_SOURCE_ALIASES.filter(entry => explicitlyNamesManifestoParty(entry, query));
  if (named.length) return selection.titles.filter(title => named.some(entry => entry.sourceTitle === title));
  // A document survey can name its cycle without naming parties. Definitions
  // and ordinary uses of the word "good" must not become party comparisons.
  const normalized = normalizeText(query);
  const survey = MANIFESTO_COMPARISON_TERMS.some(term => hasNormalizedPhrase(normalized, term))
    || /\b(?:available|stored|ingested|contain|hold|have)\b/i.test(query);
  return survey && /\bmanifestos?\b/i.test(query) ? selection.titles : [];
}

export function getManifestoPartyNamesForQuery(query: string): string[] {
  return [...new Set(MANIFESTO_SOURCE_ALIASES.filter(entry => explicitlyNamesManifestoParty(entry, query))
    .map(entry => entry.aliases[0]))];
}

function guardManifestoIdentity(results: RankedResult[], query: string): RankedResult[] {
  const selection = manifestoQuerySelection(query);
  if (!selection.active) return results;
  const allowed = new Set(selection.titles.map(normalizeText));
  return results.filter(result => {
    if (result.source_type !== 'manifesto' && !/\bmanifesto\b/i.test(result.source)) return true;
    // Use the actual stored identity, never a fuzzy title-normalisation match
    // that could turn a different edition into an accepted source.
    return allowed.has(normalizeText(result.source));
  });
}

export function manifestoSourceMatchesQuery(title: string, query: string): boolean {
  return manifestoQuerySelection(query).titles.includes(title);
}

export function getManifestoSourceTitlesForQuery(query: string): string[] {
  return findManifestoSourceTitles(query);
}

export function normalizeKnowledgeSourceTitle(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) return source;

  const normalized = normalizeText(trimmed);
  for (const title of CANONICAL_KNOWLEDGE_SOURCE_TITLES) {
    if (normalized.includes(normalizeText(title))) return title;
  }

  return trimmed
    .replace(/(?<![\s(])\s*\([^)]*\)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function expandedDocumentTerms(query: string): string[] {
  const normalized = normalizeText(query);
  const terms: string[] = [];

  if (isConstitutionChapter9Query(query)) {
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
  return row.source_title ?? row.source ?? row.document_name ?? row.title ?? '';
}

function rowSourceType(row: KnowledgeRow): string {
  return row.document_type ?? row.source_type ?? '';
}

function rowKey(result: SearchResult): string {
  if (result.id) return `id:${result.id}`;
  return `content:${normalizeText(result.content).slice(0, 500)}`;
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

// Question framing is not passage subject matter. Keep this separate from
// STOPWORDS so candidate lookup and the established lexical weights stay put.
const PASSAGE_QUESTION_WORDS = new Set([
  'did', 'such', 'can', 'could', 'would', 'should', 'was', 'were', 'are',
  'has', 'had', 'how', 'why', 'who', 'whom', 'say', 'tell', 'give',
  'and', 'for', 'but', 'not', 'nor', 'its', 'our', 'out', 'will', 'would',
  'been', 'being', 'than', 'then', 'there', 'these', 'those', 'they', 'them',
  'you', 'your', 'also', 'any', 'all', 'each', 'both', 'other', 'some',
  'compare', 'comparison', 'compared', 'versus',
  'manifesto', 'manifestos', 'report', 'reports', 'document', 'documents',
  'position', 'positions',
]);
const PASSAGE_WINDOW_WORDS = 32;
const PASSAGE_PAIR_WEIGHT = 16;

/** Compile conservative whole-word inflections once per query. Short names
 * and acronyms match exactly; VAT must never match private. The matcher is
 * independent of each row's title, so identical passages get identical scores. */
function singularPassageTerm(term: string): string {
  if (term.length < 5) return term;
  if (term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (/(?:ches|shes|xes|zes|sses)$/.test(term)) return term.slice(0, -2);
  if (term.endsWith('s') && !/(?:ss|us|is)$/.test(term)) return term.slice(0, -1);
  return term;
}

function passageTermForms(term: string): string[] {
  if (term === 'pay' || term === 'paid') return ['pay', 'pays', 'paid', 'paying'];
  if (term.length < 5) return [term];
  const singular = singularPassageTerm(term);
  let plural = `${singular}s`;
  if (/[^aeiou]y$/.test(singular)) plural = `${singular.slice(0, -1)}ies`;
  else if (/(?:ch|sh|x|z|ss)$/.test(singular)) plural = `${singular}es`;
  return [term, singular, plural, term.endsWith('e') ? `${term}d` : `${term}ed`,
    `${term.endsWith('e') ? term.slice(0, -1) : term}ing`];
}

function passageMatcher(terms: string[]): Map<string, number[]> {
  const matcher = new Map<string, number[]>();
  const focus = [...new Set(terms.filter((term) => !term.includes(' ') && !STOPWORDS.has(term)
    && !PASSAGE_QUESTION_WORDS.has(term)))];
  focus.forEach((term, index) => {
    const forms = passageTermForms(term);
    // Inflections of the same word are one subject, even when the question
    // supplies more than one form. A token must not manufacture two matches.
    const shared = new Set(forms.flatMap((form) => matcher.get(form) ?? []));
    const group = shared.size > 0 ? Math.min(...shared) : index;
    if (shared.size > 1) {
      for (const [form, groups] of matcher) {
        if (groups.some((id) => shared.has(id))) matcher.set(form, [group]);
      }
    }
    for (const form of new Set(forms)) matcher.set(form, [group]);
  });
  return matcher;
}

type PassageWindow = { matches: number; start: number; end: number };

function updatePassageCounts(counts: Map<number, number>, hits: number[], delta: number): void {
  for (const hit of hits) {
    const count = (counts.get(hit) ?? 0) + delta;
    if (count === 0) counts.delete(hit);
    else counts.set(hit, count);
  }
}

function passageTermFrequencies(content: string, matcher: Map<string, number[]>): Map<number, number> {
  const frequencies = new Map<number, number>();
  for (const word of content.matchAll(/[a-z0-9]+/gi)) {
    for (const id of matcher.get(word[0].toLowerCase()) ?? []) {
      frequencies.set(id, (frequencies.get(id) ?? 0) + 1);
    }
  }
  return frequencies;
}

/** Retain actual matches, not preceding filler that could consume the
 * excerpt allowance before the selected words arrive. */
function matchedWindowStart(ring: Array<{ start: number; hits: number[] }>, amounts: number[], start: number, end: number): number {
  const firstMatch = Math.min(...ring.filter((entry) => entry.hits.length > 0).map((entry) => entry.start));
  return Math.min(firstMatch, ...amounts.filter((at) => at >= start && at < end));
}

function passageWindowScore(counts: Map<number, number>, frequencies: Map<number, number>, preferSpecific: boolean): number {
  if (!preferSpecific) return counts.size;
  return [...counts.keys()].reduce((sum, id) => sum + 1 / Math.sqrt(frequencies.get(id) ?? 1), 0);
}

/** One streaming word scan with a 32-word ring. No word-by-term cross product,
 * no per-word flatMap, and no array holding the whole tokenised document. */
function findPassageWindow(content: string, matcher: Map<string, number[]>, preferAmounts = false, preferSpecific = false, requireAmount = false, windowWords = PASSAGE_WINDOW_WORDS): PassageWindow {
  let best = { matches: 0, start: 0, end: 0 };
  if (matcher.size === 0) return best;
  // Amount questions need a quantity-bearing window, not only the words
  // naming the work or institution. Dates and footnote numbers alone do not
  // qualify. This selects evidence to read; it does not validate the amount.
  const amounts = preferAmounts
    ? [...content.matchAll(/\bR\s?\d|[$€£]\s?\d|\b\d[\d.,]*\s*(?:million|billion|trillion|percent)\b/gi)].map((m) => m.index!)
    : [];
  // Inverse square-root frequency rewards distinct, less-repeated query
  // terms within this chunk. Only excerpt selection enables this weighting;
  // candidate ranking still uses the established distinct-match count.
  const frequencies = preferSpecific ? passageTermFrequencies(content, matcher) : new Map<number, number>();
  let bestScore = 0;
  const counts = new Map<number, number>();
  const ring: Array<{ start: number; hits: number[] }> = [];
  let i = 0;
  for (const word of content.matchAll(/[a-z0-9]+/gi)) {
    const slot = i % windowWords;
    const previous = ring[slot];
    updatePassageCounts(counts, previous?.hits ?? [], -1);
    const hits = matcher.get(word[0].toLowerCase()) ?? [];
    ring[slot] = { start: word.index!, hits };
    updatePassageCounts(counts, hits, 1);
    const first = i < windowWords ? 0 : (slot + 1) % windowWords;
    const start = ring[first].start;
    const end = word.index! + word[0].length;
    const containsAmount = counts.size >= 2 && amounts.some((at) => at >= start && at < end);
    const matchedScore = passageWindowScore(counts, frequencies, preferSpecific);
    const score = matchedScore + (containsAmount ? matcher.size : 0);
    if (score > bestScore && (!requireAmount || containsAmount)) {
      bestScore = score;
      best = { matches: counts.size, start: matchedWindowStart(ring, containsAmount ? amounts : [], start, end), end };
    }
    i += 1;
  }
  return best;
}

function scoreDocumentKeywordMatch(row: KnowledgeRow, terms: string[], matcher?: Map<string, number[]>): number {
  const matches = matcher ? findPassageWindow(rowContent(row), matcher).matches : 0;
  return scoreKeywordMatch(row, terms) + (matches * (matches - 1) / 2) * PASSAGE_PAIR_WEIGHT;
}

/** Rerank a bounded shortlist, after the inexpensive whole-chunk scores.
 * This keeps proximity work from growing to every fetched row (up to 3,600).
 * Candidates below this window still retain their base lexical/title scores;
 * RPC hits are scored separately and never depend on this shortlist. */
const PROXIMITY_RERANK_LIMIT = 256;
function scoreKnowledgeCandidates(rows: KnowledgeRow[], terms: string[], matcher?: Map<string, number[]>) {
  const scored = rows.map((row) => ({ row,
    keywordScore: scoreKeywordMatch(row, terms), sourceScore: scoreSourceTitleMatch(row, terms),
  }));
  if (matcher) {
    const shortlist = [...scored].sort((a, b) =>
      (b.keywordScore + b.sourceScore) - (a.keywordScore + a.sourceScore)).slice(0, PROXIMITY_RERANK_LIMIT);
    for (const item of shortlist) {
      const matches = findPassageWindow(rowContent(item.row), matcher).matches;
      item.keywordScore += (matches * (matches - 1) / 2) * PASSAGE_PAIR_WEIGHT;
    }
  }
  return scored;
}

/** Conservative sentence and explicit bullet boundaries for source excerpts.
 * A semicolon ends a span only before another bullet, keeping internal
 * conditions with their action. Decimal points, paragraph numbers and common
 * abbreviated titles are not sentence endings.
 * This is extraction, not rewriting: every delivered span remains verbatim. */
function passageSentenceEnds(content: string): number[] {
  const ends: number[] = [];
  const boundaries = [
    ...content.matchAll(/[.!?]["'”’)\]]*(?=\s|$)/g),
    ...content.matchAll(/;(?=\s+(?:and\s+)?[•▪●]\s)/g),
  ].sort((a, b) => a.index! - b.index!);
  for (const match of boundaries) {
    const at = match.index!;
    if (content[at] === '.') {
      const token = content.slice(Math.max(0, at - 12), at).match(/[a-z0-9]{1,12}$/i)?.[0] ?? '';
      if (/^\d+$/.test(token) || /^(?:mr|mrs|ms|dr|prof|adv|sr|jr|no|vol|[a-z])$/i.test(token)) continue;
    }
    ends.push(at + match[0].length);
  }
  return ends;
}

function openingPassageExcerpt(content: string, limit: number, sentenceEnds: number[], completeOpening: boolean): string {
  if (!completeOpening || limit < 3) return content.slice(0, limit);
  let end = sentenceEnds.findLast(at => at <= limit - 2) ?? limit - 2;
  while (end > 0 && !sentenceEnds.includes(end) && !/\s/.test(content[end])) end -= 1;
  return `${content.slice(0, end).trimEnd()} …`;
}

function openingPassageStart(content: string, sentenceEnds: number[], completeOpening: boolean): number {
  return completeOpening && /^(?:and|of|or|with|from|just)\b/.test(content.trimStart())
    ? sentenceEnds[0] ?? 0 : 0;
}

/** Keep complete opening sentences and a verbatim later passage. Prefer
 * sentence boundaries around the selected window. If a source sentence is
 * longer than the allowance, mark the partial span explicitly. The opening
 * never ends on a dangling clause or negation before the omission marker. */
export function selectKnowledgeResultExcerpt(result: SearchResult, query: string, maxChars: number): string {
  const content = result.content;
  const limit = Math.max(0, Math.floor(maxChars));
  if (content.length <= limit) return content;
  const namedManifestos = findManifestoSourceTitles(query);
  const completeOpening = result.source_type === 'manifesto' && /\bmanifestos?\b/i.test(query);
  const topic = manifestoTopicTerms(query, namedManifestos);
  const excerptTerms = namedManifestos.length > 0 && topic.length > 0 ? topic : getQueryTerms(query);
  const matcher = passageMatcher(excerptTerms);
  const preferAmounts = /\bhow (much|many)\b|\bamount\b|\bpercentage\b/i.test(query);
  // Repeated names/headings should not outweigh a more specific query word
  // when choosing an excerpt. This changes no retrieval or relevance score.
  let window = findPassageWindow(content, matcher, preferAmounts, true);
  const sectionStart = result.source_type === 'legislation' ? requestedLegalSectionStart(content, query) : null;
  if (sectionStart !== null) window = { matches: Math.max(1, window.matches), start: sectionStart, end: Math.min(content.length, sectionStart + 180) };
  const sentenceEnds = passageSentenceEnds(content);
  if (window.matches === 0 || limit < 8) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);

  const enumeration = selectEnumeratedPassage(content, query, window.start, window.end, limit);
  if (enumeration !== null) return enumeration;
  let openingEnd = sentenceEnds.findLast((end) => end <= Math.floor(limit / 3)) ?? 0;
  if (window.end <= limit) {
    // Without an explicit manifesto topic, preserving the original prefix is
    // safer than trading it for a second window that may only share framing.
    if (namedManifestos.length === 0) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);
    // A complete short opening may already answer the question. Keep it,
    // but use the remaining allowance for another matching passage rather
    // than cutting through an unrelated intervening sentence.
    const firstEnd = sentenceEnds.find((end) => end >= window.end && end <= Math.floor(limit / 2));
    if (!firstEnd) {
      // The window ends inside the prefix but its own sentence does not, so the
      // raw prefix would cut through the matching sentence and drop the answer.
      // Render the window so its sentence survives inside the budget.
      return renderPassageExcerpt(content, window, limit, sentenceEnds, openingEnd, completeOpening);
    }
    // The rest of the existing prefix may contain the substantive commitment.
    // Search from the kept opening so it is not skipped in favour of later text.
    let later = findPassageWindow(content.slice(firstEnd), matcher, preferAmounts, true);
    // A one-topic request cannot produce two distinct topic matches. Retain
    // its complete opening point and a later source sentence rather than
    // filling the allowance with unrelated text between those points.
    const minimumLaterMatches = topic.length === 1 ? 1 : 2;
    if (later.matches < minimumLaterMatches) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);
    openingEnd = firstEnd;
    const continuationEnd = sentenceEnds.find((end) => end >= later.end + firstEnd && end <= Math.floor(limit * 2 / 3));
    if (continuationEnd) {
      // Keep an answering sentence already inside the prefix, while leaving
      // room for a further passage instead of replacing one with the other.
      openingEnd = continuationEnd;
      later = findPassageWindow(content.slice(openingEnd), matcher, preferAmounts, true);
    }
    if (later.matches < minimumLaterMatches) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);
    window = {...later, start: later.start + openingEnd, end: later.end + openingEnd};
  }
  return renderPassageExcerpt(content, window, limit, sentenceEnds, openingEnd, completeOpening);
}

function renderPassageExcerpt(content: string, window: PassageWindow, limit: number, sentenceEnds: number[], openingEnd: number, completeOpening: boolean): string {
  const separator = '\n[…]\n';
  const opening = content.slice(Math.min(openingEnd, openingPassageStart(content, sentenceEnds, completeOpening)), openingEnd).trim();
  // Reserve both partial-span markers before choosing boundaries.
  const available = limit - opening.length - separator.length - 4;
  if (available <= 0) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);
  const sentenceStarts = [0, ...sentenceEnds].map((end) => {
    while (end < content.length && /\s/.test(content[end])) end += 1;
    return end;
  });
  const desired = Math.max(0, Math.min(window.start - Math.floor(available / 4), content.length - available));
  const fittingStarts = sentenceStarts.filter((at) => at > openingEnd && at <= window.start && window.end - at <= available);
  let start = fittingStarts.find((at) => at >= desired) ?? fittingStarts.at(-1) ?? desired;
  while (start > 0 && start < window.start && !/\s/.test(content[start - 1])) start += 1;
  const selectedSentenceEnd = sentenceEnds.find((at) => at > start) ?? content.length;
  const selectedSentence = content.slice(start, selectedSentenceEnd);
  if (/\b(?:this|that|these|those)\s+(?:allocation|amount|funding|payment|sum|figure|finding|recommendation|decision|programme|policy|contract)s?\b/i.test(selectedSentence)) {
    // A quantity without its antecedent can acquire the wrong denominator.
    // Preserve the preceding sentence when it fits, without inventing context
    // or widening the excerpt allowance.
    const previousStart = sentenceStarts.findLast((at) => at > openingEnd && at < start);
    if (previousStart !== undefined && window.end - previousStart <= available) start = previousStart;
  }
  if (start <= opening.length) return openingPassageExcerpt(content, limit, sentenceEnds, completeOpening);
  let end = Math.min(content.length, start + available);
  end = sentenceEnds.findLast((at) => at <= end && at >= window.end) ?? end;
  while (end > window.end && end < content.length && !/\s/.test(content[end])) end -= 1;
  const prefix = sentenceStarts.includes(start) ? '' : '… ';
  const suffix = end < content.length ? ' …' : '';
  return `${opening}${separator}${prefix}${content.slice(start, end).trim()}${suffix}`;
}

/** A lexical relevance signal over delivered text, never proof of an answer.
 * Two distinct non-framing query words must occur within the same window.
 * Expanded discovery terms and document titles cannot confer this protection. */
export function hasKnowledgeQueryMatch(text: string, query: string): boolean {
  const terms = uniqueStrings(normalizeText(query).split(' '))
    .filter((term) => term.length >= 3 && term !== 'report' && term !== 'document');
  return findPassageWindow(text, passageMatcher(terms)).matches >= 2;
}

function scoreSourceTitleMatch(row: KnowledgeRow, terms: string[]): number {
  return (
    fieldScore(rowSource(row), terms, 18, 8) +
    fieldScore(row.title ?? row.document_name ?? '', terms, 18, 8) +
    fieldScore(rowSourceType(row), terms, 8, 4) +
    fieldScore(row.document_type ?? '', terms, 8, 4)
  );
}

function matchedManifestoTerms(row: KnowledgeRow, terms: string[], sourceTitle: string): string[] {
  const content = normalizeText(rowContent(row));
  const source = normalizeText(rowSource(row));
  const sourceTitleTerms = uniqueStrings([
    sourceTitle,
    ...sourceTitle.split(/\s+/),
    ...MANIFESTO_CHUNK_TERMS,
  ]);

  return uniqueStrings([...terms, ...sourceTitleTerms])
    .filter((term) => term.length >= 2 && (content.includes(term) || source.includes(term)))
    .slice(0, 16);
}

function isLowValueManifestoChunk(row: KnowledgeRow): boolean {
  const content = normalizeText(rowContent(row));
  const wordCount = content ? content.split(/\s+/).length : 0;
  const headingCount = (content.match(/\b(page|contents|table of contents|foreword|message from|vote|copyright)\b/g) ?? []).length;

  return (
    wordCount < 40 ||
    content.includes('table of contents') ||
    (content.includes('contents') && headingCount >= 3) ||
    (content.includes('election manifesto') && wordCount < 70) ||
    (content.includes('cover') && wordCount < 80)
  );
}

/**
 * The question's own topic: its words once every named party (titles and
 * aliases), the manifesto and comparison framing and generic question words
 * are removed. "What does the Al Jama-ah manifesto say about Muslim
 * marriages?" yields ['muslim', 'marriages']; a question with no topic yields [].
 */
function manifestoTopicTerms(query: string, namedSourceTitles: string[]): string[] {
  const partyTokens = new Set(
    MANIFESTO_SOURCE_ALIASES
      .filter((entry) => namedSourceTitles.includes(entry.sourceTitle))
      .flatMap((entry) => [entry.sourceTitle, ...entry.aliases])
      .flatMap((name) => normalizeText(name).split(' '))
  );
  const tokens = normalizeText(query)
    .split(' ')
    .filter((token) =>
      token.length >= 3 &&
      !STOPWORDS.has(token) &&
      !PASSAGE_QUESTION_WORDS.has(token) &&
      !partyTokens.has(token) &&
      !MANIFESTO_QUERY_CONTEXT_TERMS.includes(token) &&
      !MANIFESTO_COMPARISON_TERMS.includes(token) &&
      !MANIFESTO_QUESTION_FRAME_TERMS.has(token)
    );
  return [...new Set(tokens)];
}

/** Whole words only: a dominant bonus must not reward "vat" inside "private"
 *  or "land tax" inside "mainland taxation". `content` is already normalised
 *  to single-space-separated words. */
function manifestoTopicScore(content: string, topicTerms: string[]): number {
  if (topicTerms.length === 0) return 0;
  let score = topicTerms.filter((term) => passageTermForms(term).some(form => hasNormalizedPhrase(content, form))).length * MANIFESTO_TOPIC_TOKEN_WEIGHT;
  if (topicTerms.length > 1 && hasNormalizedPhrase(content, topicTerms.join(' '))) {
    score += MANIFESTO_TOPIC_PHRASE_WEIGHT;
  }
  // A passage that states the whole topic within one window answers the question
  // more directly than one that merely names the topic words in separate places.
  // Reward that proximity so generic vocabulary cannot outrank it.
  if (topicTerms.length > 1 && allTopicTermsTogether(content, topicTerms)) {
    score += MANIFESTO_TOPIC_PHRASE_WEIGHT;
  }
  return score;
}

function allTopicTermsTogether(content: string, topicTerms: string[]): boolean {
  const matcher = passageMatcher(topicTerms);
  const focus = [...new Set(topicTerms.filter((term) => !term.includes(' ') && matcher.has(term)))];
  if (focus.length < 2) return false;
  return findPassageWindow(content, matcher).matches >= focus.length;
}

function scoreManifestoRow(
  row: KnowledgeRow,
  terms: string[],
  sourceTitle: string,
  topicTerms: string[] = []
): number {
  const source = normalizeText(rowSource(row));
  const documentName = normalizeText(row.title ?? row.document_name ?? '');
  const target = normalizeText(sourceTitle);
  if (!source.includes(target) && !documentName.includes(target)) return 0;

  const content = normalizeText(rowContent(row));
  if (!content) return 0;

  const wordCount = content.split(/\s+/).length;
  let score = 160;

  score += fieldScore(content, terms, 12, 4);
  score += fieldScore(content, MANIFESTO_CHUNK_TERMS, 10, 3);
  score += fieldScore(source, terms, 16, 6);

  if (wordCount >= 120) score += 60;
  if (wordCount >= 250) score += 30;
  if (typeof row.chunk_index === 'number' && row.chunk_index > 0 && row.chunk_index <= 10) score += 20;
  if (isLowValueManifestoChunk(row)) score -= 220;
  score += manifestoTopicScore(content, topicTerms);

  return score;
}

function matchedConstitutionChapter9Terms(row: KnowledgeRow): string[] {
  const content = normalizeText(rowContent(row));
  return CONSTITUTION_CHAPTER_9_TERMS.filter((term) => content.includes(term));
}

function isTableOfContentsLike(row: KnowledgeRow): boolean {
  const content = normalizeText(rowContent(row));
  const chapterMatches = content.match(/\bchapter\s+\d+\b/g)?.length ?? 0;
  const hasSubstantiveChapter9Terms = [
    'independent',
    'impartial',
    'without fear favour or prejudice',
    'assist and protect',
    'no person or organ of state may interfere',
    'accountable to the national assembly',
  ].some((term) => content.includes(term));

  return (
    content.includes('table of contents') ||
    (content.includes('contents') && chapterMatches >= 3) ||
    (chapterMatches >= 5 && !hasSubstantiveChapter9Terms)
  );
}

function scoreConstitutionChapter9Row(row: KnowledgeRow): number {
  const source = normalizeText(rowSource(row));
  const content = normalizeText(rowContent(row));
  if (!source.includes('constitution')) return 0;

  const isChapter8CourtContext = content.includes('chapter 8') || content.includes('courts and administration of justice');
  const isChapter9Context = content.includes('chapter 9') || content.includes('state institutions supporting constitutional democracy');
  if (isChapter8CourtContext && !isChapter9Context) return 0;

  const matchedTerms = matchedConstitutionChapter9Terms(row);
  if (matchedTerms.length === 0) return 0;

  let score = 80 + matchedTerms.length * 18;

  if (content.includes('chapter 9')) score += 80;
  if (content.includes('state institutions supporting constitutional democracy')) score += 100;
  if (content.includes('independent') && content.includes('impartial')) score += 90;
  if (content.includes('without fear favour or prejudice')) score += 110;
  if (content.includes('subject only to the constitution and the law')) score += 100;
  if (content.includes('organs of state') && content.includes('assist and protect')) score += 110;
  if (content.includes('no person or organ of state may interfere')) score += 120;
  if (content.includes('accountable to the national assembly')) score += 110;
  if (isChapter8CourtContext) score -= 280;
  if (isTableOfContentsLike(row)) score -= 160;

  return score;
}

function toRankedResult(
  row: KnowledgeRow,
  retrievalMethod: KnowledgeRetrievalMethod,
  similarity: number,
  terms: string[],
  vectorRank = Number.MAX_SAFE_INTEGER,
  matchedTerms: string[] = [],
  matcher?: Map<string, number[]>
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
    matched_terms: matchedTerms,
    keywordScore: scoreDocumentKeywordMatch(row, terms, matcher),
    sourceScore: scoreSourceTitleMatch(row, terms),
    vectorRank,
  };
}

// Strips the internal ranking fields (keywordScore/sourceScore/vectorRank)
// so callers only see the public SearchResult shape.
function toSearchResult(ranked: RankedResult): SearchResult {
  const result: SearchResult = {
    id: ranked.id,
    content: ranked.content,
    source: ranked.source,
    source_type: ranked.source_type,
    section: ranked.section,
    chunk_index: ranked.chunk_index,
    similarity: ranked.similarity,
    retrieval_method: ranked.retrieval_method,
    matched_terms: ranked.matched_terms,
  };
  if (ranked.rrf_score !== undefined) result.rrf_score = ranked.rrf_score;
  if (ranked.matched_by !== undefined) result.matched_by = ranked.matched_by;
  return result;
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
      matched_terms: uniqueStrings([
        ...(existing.matched_terms ?? []),
        ...(result.matched_terms ?? []),
      ]),
      keywordScore: Math.max(existing.keywordScore, result.keywordScore),
      sourceScore: Math.max(existing.sourceScore, result.sourceScore),
      vectorRank: Math.min(existing.vectorRank, result.vectorRank),
      rpcOrder: existing.rpcOrder ?? result.rpcOrder,
      retrieval_method: existing.retrieval_method === 'vector' ? existing.retrieval_method : result.retrieval_method,
    });
  }

  return [...byKey.values()];
}

function prependPriorityResults(priority: RankedResult[], general: RankedResult[]): RankedResult[] {
  const seen = new Set<string>();
  const ordered: RankedResult[] = [];

  for (const result of [...priority, ...general]) {
    const key = rowKey(result);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(result);
  }

  return ordered;
}

function sortResults(results: RankedResult[], documentQuery: boolean): RankedResult[] {
  if (documentQuery) {
    // RPC scores are reciprocal ranks, whereas lexical scores are term counts.
    // Adding them makes one leg disappear. Alternate the two ranked lists,
    // skipping duplicates before spending a slot. The hybrid RPC retains its
    // own vector/FTS order. With six slots each leg can deliver its best three;
    // an empty leg gives all slots to the other. Dedicated document fallbacks
    // are still prepended by the caller.
    const rpc = results.filter((r) => r.rpcOrder !== undefined)
      .sort((a, b) => a.rpcOrder! - b.rpcOrder!);
    const lexical = [...results].filter((r) => r.keywordScore + r.sourceScore > 0)
      .sort((a, b) => (b.keywordScore + b.sourceScore) - (a.keywordScore + a.sourceScore));
    const seen = new Set<string>();
    const merged: RankedResult[] = [];
    const positions = [0, 0];
    while (positions[0] < rpc.length || positions[1] < lexical.length) {
      for (const [leg, rows] of [rpc, lexical].entries()) {
        while (positions[leg] < rows.length && seen.has(rowKey(rows[positions[leg]]))) positions[leg] += 1;
        const row = rows[positions[leg]++];
        if (!row) continue;
        seen.add(rowKey(row));
        merged.push(row);
      }
    }
    return merged;
  }

  return results.sort((a, b) => {
    const aVectorRank = a.vectorRank === Number.MAX_SAFE_INTEGER ? 10000 : a.vectorRank;
    const bVectorRank = b.vectorRank === Number.MAX_SAFE_INTEGER ? 10000 : b.vectorRank;
    return aVectorRank - bVectorRank || (b.keywordScore + b.sourceScore + b.similarity) - (a.keywordScore + a.sourceScore + a.similarity);
  });
}

/** Applies a class restriction in the query itself, before any ordering or
 *  limit, so the database never returns a row the caller excluded and a
 *  larger class cannot crowd a smaller one out of the candidate window. */
function knowledgeChunksQuery(documentTypes: KnowledgeDocumentType[] | null) {
  const query = getSupabaseClient().from('knowledge_chunks').select(KNOWLEDGE_SELECT);
  return documentTypes ? query.in('document_type', documentTypes) : query;
}

/** Rows per candidate query. Well below the API's response ceiling (1,000 by
 *  default), so a ceiling can never silently shorten a query's answer. */
const CANDIDATE_QUERY_LIMIT = 150;
/** Hard bound on candidate queries per question. */
const CANDIDATE_QUERY_BUDGET = 24;
/** Content lookups in the first round, one per term in priority order. */
const CANDIDATE_FIRST_ROUND_CONTENT = 16;
/** Queries held back from the first round for the second. */
const CANDIDATE_SECOND_ROUND_RESERVE = 4;
/** Longer terms are sentences, not something stored verbatim. */
const CANDIDATE_MAX_TERM_WORDS = 5;

/** The fields the keyword and source-title scores read. A row matching none of
 *  them scores zero and is discarded, so only matching rows need fetching. */
const CANDIDATE_MATCH_COLUMNS = ['content', 'source_title', 'title'] as const;

/**
 * The terms worth looking up, in priority order. An unsplit multi-word
 * question is never one of them: it is a scoring term, not text stored
 * verbatim. A one-word question is different - it IS a lexical token (VAT,
 * housing), and is kept.
 * Word length says nothing about which word carries the topic, so priority
 * comes from the retrieval keywords (supplied by the caller or extracted for
 * the hybrid search), then expanded document phrases, then the remaining
 * question words in the order the question uses them.
 */
function candidateSearchTerms(query: string, terms: string[], keywords: string | null): string[] {
  const wholeQuestion = normalizeText(query);
  const unsplitQuestion = wholeQuestion.includes(' ') ? wholeQuestion : null;
  const usable = uniqueStrings(terms).filter((term) =>
    term !== unsplitQuestion &&
    term.length >= 3 &&
    term.split(' ').length <= CANDIDATE_MAX_TERM_WORDS
  );
  const keywordText = ` ${normalizeText(keywords ?? '')} `;
  const inKeywords = (term: string) => keywordText.includes(` ${term} `);
  const keywordOrder = (term: string) => keywordText.indexOf(` ${term} `);
  const rank = (term: string) => {
    if (inKeywords(term)) return 0;
    return term.includes(' ') ? 1 : 2;
  };
  return usable
    .map((term, position) => ({ term, position }))
    .sort((a, b) =>
      rank(a.term) - rank(b.term) ||
      (rank(a.term) === 0 ? keywordOrder(a.term) - keywordOrder(b.term) : 0) ||
      a.position - b.position)
    .map((entry) => entry.term);
}

/** Terms are normalised (letters, digits, single spaces), so they contain no
 *  LIKE metacharacters. Joining words with % lets "self determination" match
 *  "self-determination", as the scorer's own normalisation would. */
function candidateLikePattern(term: string): string {
  return `%${term.split(' ').join('%')}%`;
}

function newestFirst(a: KnowledgeRow, b: KnowledgeRow): number {
  const at = a.created_at ?? '';
  const bt = b.created_at ?? '';
  if (at !== bt) return at < bt ? 1 : -1;
  return String(a.id ?? '').localeCompare(String(b.id ?? ''));
}

async function runCandidateQuery(
  documentTypes: KnowledgeDocumentType[] | null,
  filters: Array<{ column: string; pattern: string }>
): Promise<KnowledgeRow[]> {
  let query = knowledgeChunksQuery(documentTypes);
  for (const filter of filters) query = query.ilike(filter.column, filter.pattern);
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(CANDIDATE_QUERY_LIMIT);

  if (error) {
    console.error('[knowledge/search] candidate fetch error:', error.message);
    return [];
  }
  return (data ?? []) as KnowledgeRow[];
}

/**
 * Pairs of terms worth a combined lookup. A row containing two terms can only
 * be missing from the candidates if BOTH single-term lookups were cut off at
 * the row limit - otherwise the smaller lookup already returned every row that
 * has it. So only saturated terms are paired, with each other, highest
 * priority first. A term with few or no content matches (a framing word, say)
 * can never become a partner, whatever order the keywords arrived in.
 */
function combinedLookupPairs(searchTerms: string[], contentRows: KnowledgeRow[][]): Array<[string, string]> {
  const saturated = searchTerms.filter((_, index) => contentRows[index].length >= CANDIDATE_QUERY_LIMIT);
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < saturated.length; i++) {
    for (let j = i + 1; j < saturated.length; j++) pairs.push([saturated[i], saturated[j]]);
  }
  return pairs;
}

/**
 * Candidates for the keyword and source-title fallbacks, drawn from the whole
 * corpus by relevance rather than recency, in two rounds within
 * CANDIDATE_QUERY_BUDGET (24) queries of CANDIDATE_QUERY_LIMIT rows, each
 * carrying the document-type filter.
 *
 * First round (the budget less CANDIDATE_SECOND_ROUND_RESERVE): a content
 * lookup for every term up to CANDIDATE_FIRST_ROUND_CONTENT, then title
 * lookups - source_title and title, independently - for as many terms as fit,
 * in priority order. A question of up to six terms gets every lookup here.
 * Second round, with whatever budget remains: combined lookups for pairs of
 * saturated terms (combinedLookupPairs), then content lookups for terms beyond
 * the first round, then the title lookups the first round could not fit.
 * These compete: on a long question with many common terms, later content
 * terms, further pairs and later title lookups are dropped in that order.
 * The union is returned newest first, ties by id, so scoring ties resolve
 * exactly as they did when candidates were the newest rows.
 */
async function fetchKnowledgeCandidates(
  query: string,
  terms: string[],
  keywords: string | null,
  documentTypes: KnowledgeDocumentType[] | null
): Promise<KnowledgeRow[]> {
  const allTerms = candidateSearchTerms(query, terms, keywords);
  if (allTerms.length === 0) return [];
  const titleColumns = CANDIDATE_MATCH_COLUMNS.filter((column) => column !== 'content');
  const lookup = (column: string, term: string) =>
    runCandidateQuery(documentTypes, [{ column, pattern: candidateLikePattern(term) }]);

  const firstRoundBudget = CANDIDATE_QUERY_BUDGET - CANDIDATE_SECOND_ROUND_RESERVE;
  const firstContent = allTerms.slice(0, Math.min(CANDIDATE_FIRST_ROUND_CONTENT, firstRoundBudget));
  const titleTermsFitting = Math.floor((firstRoundBudget - firstContent.length) / titleColumns.length);
  const firstTitleTerms = allTerms.slice(0, titleTermsFitting);
  const firstTitles = firstTitleTerms.flatMap((term) => titleColumns.map((column) => ({ column, term })));

  const [contentRows, titleRows] = await Promise.all([
    Promise.all(firstContent.map((term) => lookup('content', term))),
    Promise.all(firstTitles.map(({ column, term }) => lookup(column, term))),
  ]);

  // Second round, in order of claim on the remaining budget: combined lookups
  // for saturated pairs, content for later terms, then remaining title lookups.
  let remaining = CANDIDATE_QUERY_BUDGET - firstContent.length - firstTitles.length;
  const pairs = combinedLookupPairs(firstContent, contentRows).slice(0, Math.max(0, remaining));
  remaining -= pairs.length;
  const laterContent = allTerms.slice(firstContent.length, firstContent.length + Math.max(0, remaining));
  remaining -= laterContent.length;
  const laterTitles = allTerms.slice(firstTitleTerms.length)
    .flatMap((term) => titleColumns.map((column) => ({ column, term })))
    .slice(0, Math.max(0, remaining));
  const [combined, laterRows, laterTitleRows] = await Promise.all([
    Promise.all(pairs.map(([first, second]) =>
      runCandidateQuery(documentTypes, [
        { column: 'content', pattern: candidateLikePattern(first) },
        { column: 'content', pattern: candidateLikePattern(second) },
      ]))),
    Promise.all(laterContent.map((term) => lookup('content', term))),
    Promise.all(laterTitles.map(({ column, term }) => lookup(column, term))),
  ]);

  const byId = new Map<string, KnowledgeRow>();
  for (const rows of [...contentRows, ...titleRows, ...combined, ...laterRows, ...laterTitleRows]) {
    for (const row of rows) {
      const key = row.id ?? `${rowSource(row)}:${row.chunk_index ?? 'unknown'}`;
      if (!byId.has(key)) byId.set(key, row);
    }
  }
  return [...byId.values()].sort(newestFirst);
}

async function fetchConstitutionChapter9Candidates(
  documentTypes: KnowledgeDocumentType[] | null
): Promise<KnowledgeRow[]> {
  const byKey = new Map<string, KnowledgeRow>();

  for (const term of CONSTITUTION_CHAPTER_9_LOOKUP_TERMS) {
    const { data, error } = await knowledgeChunksQuery(documentTypes)
      .ilike('source_title', '%Constitution%')
      .ilike('content', `%${term}%`)
      .limit(40);

    if (error) {
      console.error('[knowledge/search] Constitution Chapter 9 lookup error:', {
        term,
        message: error.message,
      });
      continue;
    }

    for (const row of (data ?? []) as KnowledgeRow[]) {
      const key = `${rowSource(row)}:${row.chunk_index ?? 'unknown'}:${normalizeText(rowContent(row)).slice(0, 500)}`;
      if (!byKey.has(key)) byKey.set(key, row);
    }
  }

  return [...byKey.values()];
}

async function fetchKnowledgeSourceCandidates(
  sourceTitle: string,
  documentTypes: KnowledgeDocumentType[] | null
): Promise<KnowledgeRow[]> {
  const [sourceRes, documentRes] = await Promise.all([
    knowledgeChunksQuery(documentTypes)
      .ilike('source_title', `%${sourceTitle}%`)
      .limit(CANDIDATE_LIMIT),
    knowledgeChunksQuery(documentTypes)
      .ilike('title', `%${sourceTitle}%`)
      .limit(CANDIDATE_LIMIT),
  ]);

  if (sourceRes.error) {
    console.error('[knowledge/search] named source lookup error:', {
      sourceTitle,
      message: sourceRes.error.message,
    });
  }
  if (documentRes.error) {
    console.error('[knowledge/search] named document lookup error:', {
      sourceTitle,
      message: documentRes.error.message,
    });
  }

  const byKey = new Map<string, KnowledgeRow>();
  for (const row of [
    ...((sourceRes.data ?? []) as KnowledgeRow[]),
    ...((documentRes.data ?? []) as KnowledgeRow[]),
  ]) {
    const key = `${rowSource(row)}:${row.chunk_index ?? 'unknown'}:${normalizeText(rowContent(row)).slice(0, 500)}`;
    if (!byKey.has(key)) byKey.set(key, row);
  }

  return [...byKey.values()];
}

async function searchNamedKnowledgeSources(
  query: string, sourceTitles: string[], limit: number, documentTypes: KnowledgeDocumentType[] | null,
): Promise<RankedResult[]> {
  let topic = normalizeText(query);
  for (const title of sourceTitles) topic = topic.replace(normalizeText(title), ' ');
  const terms = getQueryTerms(topic);
  const matcher = passageMatcher(terms);
  const groups = await Promise.all(sourceTitles.map(async title => {
    const candidates = await fetchKnowledgeSourceCandidates(title, documentTypes);
    return candidates.filter(row => normalizeText(rowSource(row)) === normalizeText(title))
      .map(row => ({ row, score: scoreDocumentKeywordMatch(row, terms, matcher)
        + (row.document_type === 'legislation' && requestedLegalSectionStart(rowContent(row), query) !== null ? 1000 : 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row }) => toRankedResult(row, 'source_title', 0.45, terms, Number.MAX_SAFE_INTEGER, [], matcher));
  }));
  // Comparisons must retain evidence from each explicitly named document.
  const results: RankedResult[] = [];
  for (let index = 0; index < limit; index += 1) {
    for (const group of groups) if (group[index]) results.push(group[index]);
  }
  return results;
}

async function searchConstitutionChapter9(
  limit: number,
  terms: string[],
  documentTypes: KnowledgeDocumentType[] | null
): Promise<RankedResult[]> {
  const candidates = await fetchConstitutionChapter9Candidates(documentTypes);
  const ranked = candidates
    .map((row) => ({ row, score: scoreConstitutionChapter9Row(row) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit, 6))
    .map((item) => {
      const result = toRankedResult(item.row, 'keyword', 0.99, terms, -1000, matchedConstitutionChapter9Terms(item.row));
      return {
        ...result,
        keywordScore: result.keywordScore + item.score,
        sourceScore: result.sourceScore + 50,
      };
    });

  const topMatchedTerms = uniqueStrings(ranked.flatMap((result) => matchedConstitutionChapter9Terms({
    id: result.id,
    content: result.content,
    source: result.source,
    source_type: result.source_type,
    section: result.section,
    chunk_index: result.chunk_index,
  }))).slice(0, 12);

  console.log('[knowledge/search] Constitution Chapter 9 fallback', {
    fallback_triggered: true,
    chunk_indexes_selected: ranked.map((result) => result.chunk_index ?? null),
    sources_selected: [...new Set(ranked.map((result) => result.source).filter(Boolean))],
    top_matched_terms: topMatchedTerms,
  });

  return ranked;
}

/** A single-topic request needs its detailed section as well as the overview.
 * Preserve the existing ordering, reserving at most two leading slots for
 * non-cover passages with several topic occurrences. The remaining slots use
 * the existing score; this avoids either generic theme lists or repetition
 * displacing the whole evidence set. This is lexical recall, not a support
 * judgement. Multi-topic requests keep their combined-topic ordering. */
function rankManifestoCandidates(
  candidates: KnowledgeRow[], terms: string[], sourceTitle: string, topicTerms: string[]
): Array<{ row: KnowledgeRow; score: number }> {
  const ranked = candidates.map(row => ({ row, score: scoreManifestoRow(row, terms, sourceTitle, topicTerms) }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score);
  if (topicTerms.length !== 1) return ranked;
  const matcher = passageMatcher(topicTerms);
  const focused = ranked.map(item => ({ ...item, frequency: [...passageTermFrequencies(normalizeText(rowContent(item.row)), matcher).values()]
    .reduce((total, count) => total + Math.min(12, count), 0) }))
    .filter(item => item.frequency >= 3 && !isLowValueManifestoChunk(item.row))
    .sort((a, b) => b.frequency - a.frequency || b.score - a.score).slice(0, 2);
  const focusedRows = new Set(focused.map(item => item.row));
  return [...focused, ...ranked.filter(item => !focusedRows.has(item.row))];
}

async function searchManifestoSources(
  query: string,
  sourceTitles: string[],
  limit: number,
  terms: string[],
  documentTypes: KnowledgeDocumentType[] | null
): Promise<RankedResult[]> {
  const perSourceResults: Array<{ sourceTitle: string; results: RankedResult[] }> = [];
  const topicTerms = manifestoTopicTerms(query, sourceTitles);

  for (const sourceTitle of sourceTitles) {
    const candidates = await fetchKnowledgeSourceCandidates(sourceTitle, documentTypes);
    const results = rankManifestoCandidates(candidates, terms, sourceTitle, topicTerms)
      .slice(0, Math.max(limit, 6))
      .map((item) => {
        const result = toRankedResult(
          item.row,
          'source_title',
          0.9,
          terms,
          -900,
          matchedManifestoTerms(item.row, terms, sourceTitle)
        );
        return {
          ...result,
          keywordScore: result.keywordScore + item.score,
          sourceScore: result.sourceScore + 80,
        };
      });

    perSourceResults.push({ sourceTitle, results });
  }

  const ranked: RankedResult[] = [];
  const maxRows = Math.max(0, ...perSourceResults.map((entry) => entry.results.length));

  for (let rowIndex = 0; rowIndex < maxRows; rowIndex += 1) {
    for (const entry of perSourceResults) {
      const result = entry.results[rowIndex];
      if (result) ranked.push(result);
    }
  }

  console.log('[knowledge/search] manifesto source fallback', {
    fallback_triggered: sourceTitles.length > 0,
    source_titles: sourceTitles,
    per_source_counts: perSourceResults.map((entry) => ({
      source_title: entry.sourceTitle,
      count: entry.results.length,
    })),
    chunk_indexes_selected: ranked.map((result) => result.chunk_index ?? null),
    sources_selected: [...new Set(ranked.map((result) => result.source).filter(Boolean))],
  });

  return ranked;
}

type MatchRow = KnowledgeRow & {
  rrf_score?: number | null;
  vector_rank?: number | null;
  fts_rank?: number | null;
  matched_by?: string | null;
};

interface VectorLeg {
  results: RankedResult[];
  /** The filtered RPC was requested and failed; nothing was substituted. */
  filteredRpcFailed: boolean;
  /** The keywords the hybrid search used (supplied or extracted). */
  keywords: string;
}

async function searchByVector(
  query: string,
  limit: number,
  terms: string[],
  preExtractedKeywords: string | undefined,
  documentTypes: KnowledgeDocumentType[] | null,
  matcher?: Map<string, number[]>
): Promise<VectorLeg> {
  // match_knowledge_chunks runs a vector leg and an FTS leg fused with RRF.
  // The FTS leg needs pre-extracted keywords — raw questions return no FTS hits.
  // Callers that already extracted keywords pass them in to avoid a duplicate
  // Groq call; extraction runs here only when none were supplied.
  const [queryEmbedding, queryKeywords] = await Promise.all([
    embedText(query),
    preExtractedKeywords !== undefined ? Promise.resolve(preExtractedKeywords) : extractKeywords(query),
  ]);

  // A class filter cannot be applied to the unfiltered RPC's output: its legs
  // are cut at 2 x match_count over ALL classes first, so a large class would
  // leave a small one nothing to keep. The filtered function ranks within the
  // requested classes. If it is unavailable the vector leg contributes nothing;
  // falling back to the unfiltered RPC would silently widen the request.
  const { data, error } = documentTypes
    ? await getSupabaseClient().rpc(FILTERED_KNOWLEDGE_RPC, {
      query_embedding: queryEmbedding,
      query_keywords: queryKeywords,
      match_count: limit,
      filter_document_types: documentTypes,
    })
    : await getSupabaseClient().rpc('match_knowledge_chunks', {
      query_embedding: queryEmbedding,
      query_keywords: queryKeywords,
      match_count: limit,
    });

  if (error) {
    console.error(
      documentTypes ? '[knowledge/search] filtered RPC error:' : '[knowledge/search] RPC error:',
      error.message
    );
    return { results: [], filteredRpcFailed: documentTypes !== null, keywords: queryKeywords };
  }

  const results = ((data ?? []) as MatchRow[])
    .map((row, index) => {
      const rrfScore = Number(row.rrf_score ?? 0);
      const vectorRank = typeof row.vector_rank === 'number' ? row.vector_rank : index;
      const ranked = toRankedResult(row, 'vector', rrfScore, terms, vectorRank, [], matcher);
      ranked.rpcOrder = index;
      ranked.rrf_score = rrfScore;
      ranked.matched_by = row.matched_by ?? undefined;
      return ranked;
    });
  return { results, filteredRpcFailed: false, keywords: queryKeywords };
}

/**
 * Every path already filters at its source. This guard is what makes a leak
 * impossible rather than merely unlikely, and the count is what keeps one from
 * being silent. It runs before the limit, so a dropped row never costs the
 * caller a permitted one.
 */
function guardDocumentTypes(
  assembled: RankedResult[],
  documentTypes: KnowledgeDocumentType[] | null
): { kept: RankedResult[]; dropped: number } {
  if (!documentTypes) return { kept: assembled, dropped: 0 };
  const allowed = new Set<string>(documentTypes);
  const kept = assembled.filter((result) => allowed.has(result.source_type));
  const dropped = assembled.length - kept.length;
  if (dropped > 0) {
    console.error('[knowledge/search] rows outside the requested document types reached assembly', {
      document_types: documentTypes,
      dropped,
    });
  }
  return { kept, dropped };
}

/** A contents listing identifies where evidence may be found. It cannot
 * support a payment or policy claim. Require repeated page-number leaders
 * dominating the chunk so a substantive passage with a short contents quote
 * is retained. Explicit requests for the contents keep these pointers. */
function isContentsListing(content: string): boolean {
  const entries = [...content.matchAll(/(?<!\.)\.{5,}/g)].filter(entry =>
    /^\s*\d{1,4}\b/.test(content.slice(entry.index! + entry[0].length)));
  return entries.length >= 3 && entries.reduce((total, entry) => total + entry[0].length, 0) >= content.length / 4;
}

/** Reserve the leading passage for the closest quantity-bearing match on a
 * narrow amount question. This changes ordering only; source and class guards
 * run first, and proximity remains a selection signal, never a factual verdict. */
function prioritizeAmountPassage(results: RankedResult[], query: string, terms: string[]): RankedResult[] {
  if (!/\b(?:how much|what amount)\b/i.test(query) || results.some(row => row.source_type === 'manifesto')) return results;
  const matcher = passageMatcher(terms);
  let bestIndex = 0;
  let bestMatches = 0;
  // A comparison names multiple populations and figures across a paragraph.
  // Other amount questions keep their narrower match window.
  const windowWords = /\b(?:compared|versus|vs)\b/i.test(query) ? PASSAGE_WINDOW_WORDS * 3 : PASSAGE_WINDOW_WORDS;
  for (const [index, row] of results.slice(0, PROXIMITY_RERANK_LIMIT).entries()) {
    if (!/\bR\s?\d|[$€£]\s?\d|\b\d[\d.,]*\s*(?:million|billion|trillion|percent)\b/i.test(row.content)) continue;
    const matches = findPassageWindow(row.content, matcher, true, false, true, windowWords).matches;
    if (matches > bestMatches) { bestMatches = matches; bestIndex = index; }
  }
  if (bestIndex === 0 || bestMatches < 2) return results;
  return [results[bestIndex], ...results.filter((_, index) => index !== bestIndex)];
}

export async function searchKnowledgeBaseHybrid(
  query: string,
  limit = DEFAULT_KNOWLEDGE_LIMIT,
  preExtractedKeywords?: string,
  options?: KnowledgeSearchOptions
): Promise<KnowledgeSearchResponse> {
  // Validated before anything else: a malformed filter must fail before a
  // single query or provider call, never degrade into an unfiltered search.
  const documentTypes = resolveDocumentTypeFilter(options);
  const trimmedQuery = query.trim();
  const effectiveLimit = Math.max(1, limit);
  const terms = getQueryTerms(trimmedQuery);
  const documentQuery = options?.documentQuery === true || isDocumentKnowledgeQuery(trimmedQuery);
  const matcher = documentQuery ? passageMatcher(terms) : undefined;
  const constitutionChapter9Query = isConstitutionChapter9Query(trimmedQuery);
  const namedKnowledgeTitles = explicitlyNamedKnowledgeTitles(trimmedQuery);
  const identityQuery = options?.manifestoIdentityQuery ?? trimmedQuery;
  if (options?.manifestoIdentityQuery !== undefined && !identityQuery.trim()) throw new TypeError('EMPTY_MANIFESTO_IDENTITY_QUERY');
  const manifestoSourceTitles = findManifestoSourceTitles(identityQuery);
  const rankedResults: RankedResult[] = [];
  let constitutionPriorityResults: RankedResult[] = [];
  let manifestoPriorityResults: RankedResult[] = [];
  let namedKnowledgePriorityResults: RankedResult[] = [];
  let vectorAttempted = false;
  let keywordFallbackUsed = false;
  let sourceTitleFallbackUsed = false;
  let vectorFilterUnavailable = false;
  // The fallback's lookup priority; replaced by extracted keywords when the
  // hybrid search had to extract them.
  let retrievalKeywords: string | null = preExtractedKeywords ?? null;

  if (!trimmedQuery || terms.length === 0) {
    return {
      results: [],
      vectorAttempted,
      keywordFallbackUsed,
      sourceTitleFallbackUsed,
      sources: [],
      documentTypeFilter: documentTypes,
      vectorFilterUnavailable,
      filterViolationsDropped: 0,
    };
  }

  try {
    vectorAttempted = true;
    const vectorLeg = await searchByVector(trimmedQuery, effectiveLimit, terms, preExtractedKeywords, documentTypes, matcher);
    rankedResults.push(...vectorLeg.results);
    vectorFilterUnavailable = vectorLeg.filteredRpcFailed;
    retrievalKeywords = vectorLeg.keywords;
  } catch (err) {
    console.error('[knowledge/search] vector search error:', err instanceof Error ? err.message : String(err));
  }

  if (constitutionChapter9Query) {
    constitutionPriorityResults = await searchConstitutionChapter9(effectiveLimit, terms, documentTypes);
    keywordFallbackUsed = keywordFallbackUsed || constitutionPriorityResults.length > 0;
  } else if (/\bconstitution\b/i.test(trimmedQuery)) {
    console.log('[knowledge/search] Constitution Chapter 9 fallback', {
      fallback_triggered: false,
      chunk_indexes_selected: [],
      sources_selected: [],
      top_matched_terms: [],
    });
  }

  if (manifestoSourceTitles.length > 0) {
    manifestoPriorityResults = await searchManifestoSources(
      trimmedQuery, manifestoSourceTitles, effectiveLimit, terms, documentTypes
    );
    sourceTitleFallbackUsed = sourceTitleFallbackUsed || manifestoPriorityResults.length > 0;
  }
  if (namedKnowledgeTitles.length > 0) {
    namedKnowledgePriorityResults = await searchNamedKnowledgeSources(trimmedQuery, namedKnowledgeTitles, effectiveLimit, documentTypes);
    sourceTitleFallbackUsed = sourceTitleFallbackUsed || namedKnowledgePriorityResults.length > 0;
  }

  const shouldUseFallbacks = documentQuery || rankedResults.length < effectiveLimit;
  if (shouldUseFallbacks) {
    const candidates = await fetchKnowledgeCandidates(trimmedQuery, terms, retrievalKeywords, documentTypes);
    const scoredCandidates = scoreKnowledgeCandidates(candidates, terms, matcher);

    const keywordMatches = scoredCandidates
      .map((item) => ({ row: item.row, score: item.keywordScore }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, effectiveLimit * 3)
      .map((item) => toRankedResult(item.row, 'keyword', 0.45, terms, Number.MAX_SAFE_INTEGER, [], matcher));

    if (keywordMatches.length > 0) {
      keywordFallbackUsed = true;
      rankedResults.push(...keywordMatches);
    }

    const sourceMatches = scoredCandidates
      .filter((item) => item.sourceScore > 0)
      .sort((a, b) => {
        if (b.sourceScore !== a.sourceScore) return b.sourceScore - a.sourceScore;
        return b.keywordScore - a.keywordScore;
      })
      .slice(0, effectiveLimit * 3)
      .map((item) => toRankedResult(item.row, 'source_title', 0.35, terms, Number.MAX_SAFE_INTEGER, [], matcher));

    if (sourceMatches.length > 0) {
      sourceTitleFallbackUsed = true;
      rankedResults.push(...sourceMatches);
    }
  }

  const sortedGeneralResults = sortResults(mergeRankedResults(rankedResults), documentQuery);
  const priorityResults = [...namedKnowledgePriorityResults, ...constitutionPriorityResults, ...manifestoPriorityResults];
  const assembledResults = priorityResults.length > 0
    ? prependPriorityResults(priorityResults, sortedGeneralResults)
    : sortedGeneralResults;

  const namedTitleSet = new Set(namedKnowledgeTitles.map(normalizeText));
  const sourceRestricted = namedTitleSet.size && !manifestoSourceTitles.length
    ? assembledResults.filter(result => namedTitleSet.has(normalizeText(result.source))) : assembledResults;
  const { kept: finalRankedResults, dropped: filterViolationsDropped } =
    guardDocumentTypes(guardManifestoIdentity(sourceRestricted, identityQuery), documentTypes);

  const contentsRequested = /\b(?:table of contents|contents page|chapter list)\b|\blist\b.*\b(?:chapters|sections)\b/i.test(trimmedQuery);
  const substantiveResults = documentQuery && !contentsRequested
    ? finalRankedResults.filter(result => !isContentsListing(result.content)) : finalRankedResults;
  const results = (documentQuery ? prioritizeAmountPassage(substantiveResults, trimmedQuery, terms) : substantiveResults)
    .slice(0, effectiveLimit)
    .map(toSearchResult);

  return {
    results,
    vectorAttempted,
    keywordFallbackUsed,
    sourceTitleFallbackUsed,
    sources: [...new Set(results.map((result) => result.source).filter(Boolean))],
    documentTypeFilter: documentTypes,
    vectorFilterUnavailable,
    filterViolationsDropped,
  };
}

export async function searchKnowledgeBase(
  query: string,
  limit = DEFAULT_KNOWLEDGE_LIMIT,
  options?: KnowledgeSearchOptions
): Promise<SearchResult[]> {
  const response = await searchKnowledgeBaseHybrid(query, limit, undefined, options);
  return response.results;
}

// ============================================================
// PMG parliamentary record search (pmg_content)
// ============================================================

const DEFAULT_PMG_LIMIT = 6;

export interface PmgSearchResult {
  id?: string;
  title: string;
  body: string;
  content_type: string;
  committee_name: string | null;
  published_at: string | null;
  source_url: string | null;
  // CC BY 3.0 ZA licensing requirement — must be surfaced wherever this
  // content appears; never null.
  source_attribution: string;
  fts_rank: number;
}

type PmgMatchRow = {
  id?: string | null;
  pmg_id?: string | null;
  content_type?: string | null;
  title?: string | null;
  body?: string | null;
  committee_name?: string | null;
  is_premium_committee?: boolean | null;
  published_at?: string | null;
  source_url?: string | null;
  source_attribution?: string | null;
  fts_rank?: number | null;
};

export async function searchPmgContent(
  query: string,
  limit = DEFAULT_PMG_LIMIT,
  preExtractedKeywords?: string
): Promise<PmgSearchResult[]> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return [];

  // Same keyword-extraction path as the knowledge_chunks FTS leg — the fts
  // column matches pre-extracted keywords, not raw natural-language questions.
  // Callers that already extracted keywords pass them in to avoid a duplicate
  // Groq call; extraction runs here only when none were supplied.
  const queryKeywords = preExtractedKeywords !== undefined
    ? preExtractedKeywords
    : await extractKeywords(trimmedQuery);
  if (!queryKeywords) return [];

  const { data, error } = await getSupabaseClient().rpc('match_pmg_content', {
    query_keywords: queryKeywords,
    match_count: Math.max(1, limit),
  });

  if (error) {
    console.error('[knowledge/search] PMG RPC error:', error.message);
    return [];
  }

  return ((data ?? []) as PmgMatchRow[])
    .filter((row) => `${row.title ?? ''}${row.body ?? ''}`.trim().length > 0)
    .map((row) => ({
      id: row.id ?? undefined,
      title: row.title ?? '',
      body: row.body ?? '',
      content_type: row.content_type ?? 'unknown',
      committee_name: row.committee_name ?? null,
      published_at: row.published_at ?? null,
      source_url: row.source_url ?? null,
      source_attribution: row.source_attribution ?? PMG_ATTRIBUTION,
      fts_rank: Number(row.fts_rank ?? 0),
    }));
}
