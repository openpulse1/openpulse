import type { SupabaseClient } from '@supabase/supabase-js';

const PMG_API_BASE = 'https://api.pmg.org.za';
const FETCH_TIMEOUT_MS = 15000;
const RESULTS_PER_PAGE = 50;

// Chunking bounds follow the knowledge_chunks convention: ~800-1200 chars per
// chunk with a small overlap so passages are not cut mid-sentence at
// boundaries. Retrieval slices context to 1200 chars, so chunks fit whole.
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;

// Chunking multiplies rows (a 250k-char hansard yields ~250 chunks), so
// upserts are batched to keep each PostgREST request bounded.
const UPSERT_BATCH_ROWS = 100;

// PMG restricts meeting reports of 13 National Assembly committees to paid
// subscribers for content from this year onward. Pre-cutoff content from
// those committees is free for everyone.
const PREMIUM_CUTOFF_YEAR = 2025;

// CC BY 3.0 ZA licence condition: PMG-derived content must always credit PMG.
export const PMG_ATTRIBUTION = 'Parliamentary Monitoring Group (pmg.org.za)';

// Free API content types ingested by OpenPulse. Each value doubles as the
// API endpoint path segment and the pmg_content.content_type value.
export const PMG_CONTENT_TYPES = [
  'committee-meeting',
  'hansard',
  'bill',
  'question_reply',
  'committee-question',
  'call-for-comment',
  'daily-schedule',
  'tabled-committee-report',
] as const;

export type PmgContentType = (typeof PMG_CONTENT_TYPES)[number];

// The 13 premium National Assembly committees (per pmg.org.za/committee-subscriptions).
// Matched as case-insensitive substrings because PMG committee names carry
// varying prefixes ("Portfolio Committee on Police", "Standing Committee on
// Finance", etc).
const PREMIUM_COMMITTEE_PATTERNS = [
  'police',
  'finance',
  'justice',
  'health',
  'electricity',
  'defence',
  'cooperative governance',
  'communications',
  'employment and labour',
  'international relations',
  'mineral',
  'trade, industry',
  'transport',
];

export function isPremiumCommittee(committeeName: string | null | undefined): boolean {
  if (!committeeName) return false;
  const name = committeeName.toLowerCase();
  return PREMIUM_COMMITTEE_PATTERNS.some((pattern) => name.includes(pattern));
}

// Structural/punctuation entities plus the Latin-1 accented letters that recur
// in SA parliamentary text (French/Afrikaans surnames, loan words). Unknown
// entities are left verbatim rather than dropped.
const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  hellip: '…', middot: '·', bull: '•', deg: '°', pound: '£', euro: '€',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ',
  ccedil: 'ç',
  egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë',
  igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ',
  ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü',
  yacute: 'ý', yuml: 'ÿ', szlig: 'ß',
  Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ',
  Ccedil: 'Ç',
  Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë',
  Ntilde: 'Ñ',
  Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü',
};

/**
 * Converts PMG HTML bodies to plain text. Block-level closers and <br> become
 * newlines so paragraph structure survives, remaining tags are dropped, and
 * common entities are decoded. Plain-text input passes through with only
 * whitespace normalisation.
 */
export function stripHtmlToText(html: string): string {
  return html
    .replace(/\r\n?/g, '\n')
    .replace(/<br[^<>]*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, '\n\n')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&#(\d+);/g, (match, code: string) => {
      const codePoint = Number(code);
      return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    })
    .replace(/&([a-zA-Z]+);/g, (match, name: string) => HTML_NAMED_ENTITIES[name] ?? match)
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits plain text into chunks of roughly CHUNK_SIZE chars, breaking at the
 * latest paragraph/sentence/word boundary in the final third of each window so
 * chunks do not cut mid-sentence, with CHUNK_OVERLAP chars carried into the
 * next chunk for continuity.
 */
export function chunkPlainText(text: string, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= chunkSize) return [trimmed];

  const minBreak = Math.floor((chunkSize * 2) / 3);
  const chunks: string[] = [];
  let start = 0;

  while (start < trimmed.length) {
    let end = Math.min(start + chunkSize, trimmed.length);

    if (end < trimmed.length) {
      const window = trimmed.slice(start, end);
      const breakAt = Math.max(
        window.lastIndexOf('\n'),
        window.lastIndexOf('. '),
        window.lastIndexOf(' ')
      );
      if (breakAt >= minBreak) {
        end = start + breakAt + 1;
      }
    }

    const chunk = trimmed.slice(start, end).trim();
    if (chunk) chunks.push(chunk);

    if (end >= trimmed.length) break;
    start = Math.max(end - overlap, start + 1);
  }

  return chunks;
}

interface PmgCommitteeRef {
  id?: number;
  name?: string | null;
}

interface PmgBillTypeRef {
  name?: string | null;
  description?: string | null;
}

// Fields vary per content type; only the ones the mapper reads are declared.
export interface PmgApiItem {
  id: number;
  title?: string | null;
  date?: string | null;
  body?: string | null;
  summary?: string | null;
  description?: string | null;
  committee?: PmgCommitteeRef | null;
  url?: string | null;
  pmg_url?: string | null;
  // question_reply, call-for-comment, daily-schedule and tabled-committee-report
  // expose no `date` field; their publication date lives in start_date.
  start_date?: string | null;
  // committee-question fields — the API exposes no title/body for this type;
  // content lives in question/answer with intro/code/question_to_name metadata.
  question?: string | null;
  answer?: string | null;
  intro?: string | null;
  code?: string | null;
  question_to_name?: string | null;
  // bill fields — the API exposes no descriptive body for bills at all; a
  // synthetic one is composed from these. `type` is an object on bills but a
  // plain string on meeting/hansard items.
  introduced_by?: string | null;
  date_of_introduction?: string | null;
  act_name?: string | null;
  type?: string | PmgBillTypeRef | null;
}

export interface PmgListResponse {
  count: number;
  next: string | null;
  results: PmgApiItem[];
}

export interface PmgContentInsert {
  pmg_id: string;
  content_type: PmgContentType;
  title: string | null;
  body: string | null;
  committee_name: string | null;
  is_premium_committee: boolean;
  published_at: string | null;
  source_url: string | null;
  source_attribution: string;
  chunk_index: number;
  total_chunks: number;
}

export interface PmgIngestResult {
  content_type: PmgContentType;
  pages_fetched: number;
  items_fetched: number;
  items_upserted: number;
  items_skipped_premium: number;
  chunk_rows_upserted: number;
}

export async function fetchPmgPage(
  contentType: PmgContentType,
  page: number,
  deadline = Date.now() + FETCH_TIMEOUT_MS
): Promise<PmgListResponse> {
  const url = `${PMG_API_BASE}/${contentType}/?page=${page}&per_page=${RESULTS_PER_PAGE}`;
  const controller = new AbortController();
  if (Date.now() >= deadline) throw new Error('PMG_DEADLINE');
  const timeout = setTimeout(() => controller.abort(), Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'OpenPulse/1.0 (SA Sentiment Intelligence)' },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`PMG API ${contentType} page ${page} returned ${response.status}`);
    }

    return (await response.json()) as PmgListResponse;
  } finally {
    clearTimeout(timeout);
  }
}

function billTypeLabel(type: PmgApiItem['type']): string | null {
  if (typeof type === 'string') return type;
  if (type && typeof type === 'object') return type.name ?? type.description ?? null;
  return null;
}

/**
 * Resolves the display title for an item. Most types expose `title`;
 * committee-question does not, so its intro/code/minister metadata is used.
 */
function extractPmgTitle(item: PmgApiItem, contentType: PmgContentType): string | null {
  if (item.title) return item.title;
  if (contentType === 'committee-question') {
    return item.intro ?? item.code ?? item.question_to_name ?? null;
  }
  return null;
}

// committee-question has no body field; its text lives in question + answer,
// with intro/minister metadata for context.
function buildCommitteeQuestionBody(item: PmgApiItem): string | null {
  const parts = [
    item.intro,
    item.question_to_name ? `Question to: ${item.question_to_name}` : null,
    item.question ? `Question: ${item.question}` : null,
    item.answer ? `Answer: ${item.answer}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join('\n\n') : null;
}

// bill has no descriptive text field at all; a body is synthesised from its
// structured metadata so it is searchable beyond the title alone.
function buildBillBody(item: PmgApiItem): string | null {
  const parts = [
    item.title,
    billTypeLabel(item.type) ? `Bill type: ${billTypeLabel(item.type)}` : null,
    item.introduced_by ? `Introduced by ${item.introduced_by}` : null,
    item.date_of_introduction ? `Date of introduction: ${item.date_of_introduction}` : null,
    item.act_name ? `Act: ${item.act_name}` : null,
    item.code ? `Code: ${item.code}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join('. ') : null;
}

/**
 * Resolves the raw (still-HTML) body for an item. committee-question and bill
 * have no usable body field and are composed from metadata; all other types
 * fall back through body → summary → description.
 */
function extractPmgRawBody(item: PmgApiItem, contentType: PmgContentType): string | null {
  if (contentType === 'committee-question') return buildCommitteeQuestionBody(item);
  if (contentType === 'bill') return buildBillBody(item);
  return item.body ?? item.summary ?? item.description ?? null;
}

/**
 * Maps a PMG API item to one or more pmg_content rows.
 * Returns [] when the item must not be ingested: premium-committee content
 * dated 2025+ (or undated — without a date we cannot prove it is pre-cutoff,
 * so it is skipped defensively; the API's auth layer should withhold it anyway).
 * Body text is stripped to plain text and split into chunks, one row per chunk
 * (chunk_index/total_chunks set accordingly). Items with no body still yield a
 * single title/metadata-only row so they remain retrievable.
 */
export function mapPmgItem(
  item: PmgApiItem,
  contentType: PmgContentType
): PmgContentInsert[] {
  const committeeName = item.committee?.name ?? null;
  // Most types carry `date`; the five that do not resolve through their own
  // date field — start_date (question_reply, call-for-comment, daily-schedule,
  // tabled-committee-report) or date_of_introduction (bill). Confirmed against
  // live API responses; no type carries more than one of these.
  const publishedAt = item.date ?? item.start_date ?? item.date_of_introduction ?? null;
  const premium = isPremiumCommittee(committeeName);

  if (premium) {
    const year = publishedAt ? new Date(publishedAt).getUTCFullYear() : null;
    if (year === null || Number.isNaN(year) || year >= PREMIUM_CUTOFF_YEAR) {
      return [];
    }
  }

  const title = extractPmgTitle(item, contentType);
  const rawBody = extractPmgRawBody(item, contentType);
  const plainBody = rawBody ? stripHtmlToText(rawBody) : '';
  const chunks = chunkPlainText(plainBody);

  const base = {
    pmg_id: String(item.id),
    content_type: contentType,
    title,
    committee_name: committeeName,
    is_premium_committee: premium,
    published_at: publishedAt,
    source_url: item.pmg_url ?? item.url ?? null,
    source_attribution: PMG_ATTRIBUTION,
  };

  if (chunks.length === 0) {
    return [{ ...base, body: null, chunk_index: 0, total_chunks: 1 }];
  }

  return chunks.map((chunk, index) => ({
    ...base,
    body: chunk,
    chunk_index: index,
    total_chunks: chunks.length,
  }));
}

async function upsertPmgRows(
  supabase: SupabaseClient,
  contentType: PmgContentType,
  rows: PmgContentInsert[]
): Promise<number> {
  let changedRows = 0;
  for (let offset = 0; offset < rows.length; offset += UPSERT_BATCH_ROWS) {
    const batch = rows.slice(offset, offset + UPSERT_BATCH_ROWS);
    const { data, error } = await supabase.rpc('upsert_pmg_chunks', { p_rows: batch });

    if (error) {
      throw new Error(`pmg_content upsert failed for ${contentType}: ${error.message}`);
    }
    if (!Number.isInteger(data) || data < 0 || data > batch.length) {
      throw new Error(`pmg_content upsert returned an invalid write count for ${contentType}`);
    }
    changedRows += data;
  }
  return changedRows;
}

/**
 * Ingests one PMG content type. Pages are newest-first and numbered from 0;
 * maxPages bounds each run so the daily cron tails recent activity instead of
 * walking 17 years of archive. Each source item expands into one row per body
 * chunk; dedup is handled by upsert on the
 * (pmg_id, content_type, chunk_index) unique constraint.
 */
export async function ingestPmgContentType(
  contentType: PmgContentType,
  supabase: SupabaseClient,
  maxPages: number = 3,
  deadline = Date.now() + 200_000
): Promise<PmgIngestResult> {
  const result: PmgIngestResult = {
    content_type: contentType,
    pages_fetched: 0,
    items_fetched: 0,
    items_upserted: 0,
    items_skipped_premium: 0,
    chunk_rows_upserted: 0,
  };

  for (let page = 0; page < maxPages; page++) {
    const response = await fetchPmgPage(contentType, page, deadline);
    result.pages_fetched++;
    result.items_fetched += response.results.length;

    const rows: PmgContentInsert[] = [];
    for (const item of response.results) {
      const itemRows = mapPmgItem(item, contentType);
      if (itemRows.length === 0) {
        result.items_skipped_premium++;
      } else {
        rows.push(...itemRows);
        result.items_upserted++;
      }
    }

    if (rows.length > 0) {
      result.chunk_rows_upserted += await upsertPmgRows(supabase, contentType, rows);
    }

    if (response.next === null) break;
  }

  return result;
}
