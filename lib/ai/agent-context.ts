import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { getManifestoSourceTitlesForQuery, isDocumentKnowledgeQuery, normalizeKnowledgeSourceTitle, searchKnowledgeBaseHybrid, searchPmgContent } from '@/lib/knowledge/search';
import { extractKeywords } from '@/lib/knowledge/extract-keywords';
import { createBudgetSignal, withAbortSignal } from '@/lib/ingestion/rss-run';
import { tagProvinces } from '@/lib/geo/tagger';
import { blankLeadingDateline } from '@/lib/geo/dateline';
import type { AgentContext, AgentWatchlistEntity } from '@/types';

type RelatedEntity = { id?: string | null; name?: string | null } | null;

type WatchlistRow = {
  entity_id?: string | null;
  entities?: RelatedEntity | RelatedEntity[];
};

type ArticleRow = {
  id?: string | null;
  title?: string | null;
  content?: string | null;
  summary?: string | null;
  source_name?: string | null;
  platform?: string | null;
  published_at?: string | null;
  created_at?: string | null;
  issue_categories?: unknown;
  dominant_themes?: unknown;
  entity_mentions?: unknown;
  metadata?: unknown;
  url?: string | null;
  /** Provinces whose name aliases APPEAR IN THE TEXT — a place mentioned, not
   *  where the event happened. Selected so geographic focus can be judged from
   *  the article itself rather than from this tag alone. */
  province_tags?: unknown;
};

type EntityMentionRow = {
  entity_id?: string | null;
  entity_name?: string | null;
  name?: string | null;
  sentiment_score?: number | null;
};

type AlertRuleRow = {
  id?: string | null;
  entity_id?: string | null;
  alert_name?: string | null;
};

type AlertEventRow = {
  alert_id?: string | null;
  entity_id?: string | null;
  condition_type?: string | null;
  actual_value?: number | null;
  threshold_value?: number | null;
  triggered_at?: string | null;
};

type NarrativeRow = {
  entity_id?: string | null;
  detected_at?: string | null;
  shift_type?: string | null;
  magnitude?: number | string | null;
  narrative_tag?: string | null;
  source_count?: number | null;
  /** The articles the shift was computed from. Requested so geographic
   *  applicability can be established from the shift's OWN evidence rather than
   *  from the entity's identity. */
  sample_article_ids?: string[] | null;
};

type EntityRegistryRow = {
  id?: string | null;
  name?: string | null;
  slug?: string | null;
  type?: string | null;
  keywords?: unknown;
  metadata?: unknown;
};

type HistoricalArticleCandidate = {
  article: ArticleRow;
  match_reason: string;
  match_rank: number;
};

type QueryTimeWindow = '24h' | '48h' | '7d' | 'latest' | 'historical_fallback';

type DerivedQueryTimeWindow = {
  label: QueryTimeWindow;
  startIso: string | null;
};

type BuildAgentContextOptions = {
  pinnedArticleId?: string;
};

type ProxyRiskCandidate = NonNullable<AgentContext['proxy_risk_candidates']>[number];

const QUERY_STOPWORDS = new Set([
  'what',
  'who',
  'how',
  'is',
  'are',
  'the',
  'about',
  'tell',
  'me',
  'know',
  'latest',
  'coverage',
  'explain',
  'compare',
  'relationship',
  'between',
  'connected',
  'with',
  'and',
]);

const RISK_CATEGORY_PATTERN = /\b(corruption|protest|governance|crime|policy[-_\s]?crisis|legal|regulatory|controversy|backlash|public backlash)\b/i;

function getRelatedEntity(value: WatchlistRow['entities']): RelatedEntity {
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function getArticleTime(article: ArticleRow): string | null {
  return article.published_at ?? article.created_at ?? null;
}

function getArticleTimeMs(article: ArticleRow): number {
  const time = getArticleTime(article);
  return time ? Date.parse(time) || 0 : 0;
}

function dedupeSortArticles(rows: ArticleRow[], limit: number): ArticleRow[] {
  const byId = new Map<string, ArticleRow>();
  for (const row of rows) {
    const key = row.id ?? row.url ?? row.title ?? '';
    if (key && !byId.has(key)) {
      byId.set(key, row);
    }
  }

  return [...byId.values()]
    .sort((a, b) => getArticleTimeMs(b) - getArticleTimeMs(a))
    .slice(0, limit);
}

function getMentions(value: unknown): EntityMentionRow[] {
  return Array.isArray(value) ? value as EntityMentionRow[] : [];
}

/** The calendar day the business actually operates in. context_window_date is
 *  UTC-derived and names the previous day for the first two hours of every
 *  SAST day, which is exactly when "today" questions are most ambiguous. */
export function sastCalendarDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/** Per-article excerpt ceiling for recency-only articles.
 *
 *  This was written when stored RSS bodies were short teasers (median ~154
 *  characters), so 400 bounded the pathological case rather than the common
 *  one. Recovering full feed bodies changed that: a recovered body of 4,245
 *  characters loses 91% of itself here. That is acceptable for an article the
 *  question did not ask about, and not acceptable for one it did — hence the
 *  separate ceiling below. */
export const ARTICLE_EXCERPT_MAX_CHARS = 400;

/** Per-article excerpt ceiling for question-matched articles.
 *
 *  A HEAD WINDOW, not passage selection: it takes the first 1,000 characters
 *  of the stored body, so a figure that sits beyond 1,000 characters is still
 *  missed. It is sized from measured evidence — in the two articles behind the
 *  2026-09-09 acceptance failure the requested figures ended at 768 and 848
 *  characters — not from a general claim about where facts live. Genuine
 *  question-aware passage selection is the larger change this does not make.
 *
 *  This is a per-article ceiling, NOT an entitlement: TOTAL_EXCERPT_BUDGET_CHARS
 *  still bounds the sum, so with three or more matched articles competing, some
 *  receive less than 1,000 characters and some receive none. */
export const RELEVANT_ARTICLE_EXCERPT_MAX_CHARS = 1_000;

/** Characters of an article treated as its LEAD for geographic classification.
 *  News convention puts the place a story is about in the headline and opening
 *  paragraph; a province named further down is usually comparison, background
 *  or biography. 400 is the ordinary excerpt window, so this reads the same
 *  span the model would otherwise have seen alone. */
const GEO_LEAD_CHARS = 400;

/**
 * How strongly an article is ABOUT a queried province, as distinct from
 * mentioning it.
 *
 *   primary     the province appears in the lead and no other province does
 *   shared      the province appears in the lead alongside others
 *   incidental  the article carries the province tag, but the lead is about
 *               somewhere else — the tag came from a passing mention
 *   none        not tagged with the queried province at all
 *
 * Deliberately NOT tag-count based. A single tag does not prove a story is
 * local, and nine tags do not disqualify one: a national weather warning that
 * names the province in its headline is shared, not incidental, and a
 * single-tagged article whose only mention is a politician's former job is
 * incidental despite the lone tag. Position in the text is the signal, because
 * that is what distinguishes reporting from reference.
 *
 * This is a bounded heuristic over text already retrieved. It is not
 * place-resolution, and it cannot tell a dateline from a quotation.
 */
export type GeoFocus = 'primary' | 'shared' | 'incidental' | 'none';

/**
 * Lexical overlap between a question's terms and an article, on the same
 * title-weighted basis the relevance ladder already ranks by. Exposed as a
 * SCORE rather than the ladder's binary flag: the flag says only that a
 * conjunction of substrings matched somewhere, which is true of a biosphere
 * reserve for "local government issues", and a binary signal cannot express
 * that one article matched three terms in its headline and another matched one
 * in its footer.
 */
export function scoreTermOverlap(
  article: Pick<ArticleRow, 'title' | 'content' | 'summary'>,
  terms: string[]
): number {
  if (terms.length === 0) return 0;
  const title = (article.title ?? '').toLowerCase();
  const body = `${article.content ?? ''} ${article.summary ?? ''}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 2;
    if (body.includes(term)) score += 1;
  }
  return score;
}

/**
 * What role an article may play as evidence.
 *
 *   local       reporting from the queried province, by lead position
 *   relevant    question-matched, on a question that named no province
 *   out_of_area question-matched, but the lead is about somewhere else
 *   recency     eligible and recent, with no established claim to either
 *
 * When no province is named the classification collapses to the previous
 * relevant/recency split, so questions that never had a geographic scope keep
 * exactly the behaviour they had.
 */
/**
 * Whether a supporting signal has an established claim to be LOCAL evidence.
 *
 *   local           every sampled source was read AND reports from the queried
 *                   province — established FOR THE SAMPLE, see the caveat below
 *   partial         some sampled sources report from the province and the rest
 *                   do not, or could not be read. Deliberately one state for
 *                   both: an unread source is not a confirmed non-local source,
 *                   and claiming otherwise reports an absence of evidence as
 *                   evidence of absence. Either way the metric is wider than
 *                   the area.
 *   not_established no sampled source could be established as local, or the
 *                   read failed. NOT a finding that none exists.
 *   not_scoped      the question named no province, so the question does not arise
 *
 * SCOPE CAVEAT, which is why 'partial' exists as its own state.
 * sample_article_ids is a SAMPLE of the articles a shift was computed over, not
 * the whole set. So a shift can only ever be characterised through the sources
 * that were sampled, and one local sample says nothing about the remainder.
 * Treating "one sample is local" as "the metric is local" turned a mixed
 * national aggregate into a local finding — the same error as reading a
 * national statistic as a provincial one, arrived at from the other end.
 */
export type LocalApplicability = 'local' | 'partial' | 'not_established' | 'not_scoped';

/** Sample articles read per request to establish narrative locality. Five
 *  narratives carrying three ids each is fifteen rows; the cap bounds the
 *  pathological case without adding a second round trip in the normal one. */
const NARRATIVE_SAMPLE_LOOKUP_LIMIT = 60;

export function narrativeKey(shift: { entity_id?: string | null; detected_at?: string | null }): string {
  return `${shift.entity_id ?? ''}@${shift.detected_at ?? ''}`;
}

/**
 * Establishes, per narrative shift, whether its own evidence is local.
 *
 * One extra read of articles already referenced by the shifts, projected to the
 * few columns the classifier needs. Returns 'not_established' when the sample
 * ids are missing or unreadable: an unverifiable signal is not promoted, and it
 * is not discarded either.
 */
export async function classifyNarrativeLocality(
  supabase: SupabaseClient,
  shifts: NarrativeRow[],
  queriedProvinces: string[]
): Promise<Map<string, LocalApplicability>> {
  const out = new Map<string, LocalApplicability>();
  if (queriedProvinces.length === 0) {
    for (const shift of shifts) out.set(narrativeKey(shift), 'not_scoped');
    return out;
  }
  for (const shift of shifts) out.set(narrativeKey(shift), 'not_established');

  const ids = uniqueStrings(
    shifts.flatMap((s) => (Array.isArray(s.sample_article_ids) ? s.sample_article_ids : []))
  ).slice(0, NARRATIVE_SAMPLE_LOOKUP_LIMIT);
  if (ids.length === 0) return out;

  const read = await readSampleArticles(supabase, ids);

  // An empty result is not a failure and a failure is not an empty result. Both
  // leave applicability unestablished, but only one of them is worth an
  // operator's attention, so they are logged and counted apart.
  console.log('[agent/context] narrative locality lookup', {
    outcome: read.outcome,
    sample_ids_requested: ids.length,
    rows_returned: read.rows.length,
    shifts: shifts.length,
    // Deliberately no exception message: a database error string can carry row
    // values, identifiers and connection detail. The outcome and the error's
    // CLASS are what a reader needs.
    error_kind: read.errorKind ?? null,
  });
  if (read.outcome !== 'ok') return out;

  const localIds = new Set<string>();
  const readableIds = new Set<string>();
  for (const row of read.rows) {
    if (!row.id) continue;
    readableIds.add(row.id);
    const focus = classifyGeoFocus(row, queriedProvinces);
    if (focus === 'primary' || focus === 'shared') localIds.add(row.id);
  }

  for (const shift of shifts) {
    const verdict = classifySample(shift.sample_article_ids, readableIds, localIds);
    if (verdict) out.set(narrativeKey(shift), verdict);
  }
  return out;
}

/**
 * One shift's sample, against the sources that could be read and those that are
 * local. Returns null to leave the caller's default of 'not_established' in
 * place, so "no local source" and "nothing readable" are not written twice.
 *
 * An unreadable id is a GAP in the sample, not a local source, so it cannot
 * count towards a wholly-local verdict either — an incomplete sample is at best
 * partial.
 */
function classifySample(
  sampleIds: string[] | null | undefined,
  readableIds: Set<string>,
  localIds: Set<string>
): 'local' | 'partial' | null {
  const sample = Array.isArray(sampleIds) ? sampleIds : [];
  const readable = sample.filter((id) => readableIds.has(id));
  const localCount = readable.filter((id) => localIds.has(id)).length;
  if (localCount === 0) return null;
  const mixed = readable.length > localCount || sample.length > readable.length;
  return mixed ? 'partial' : 'local';
}

/** Deadline for the optional narrative-source read. It is an OPTIONAL leg: the
 *  answer must not wait on it, and a stalled database must not hold a paid
 *  request open. Matched to the relevance leg's per-query budget. */
const NARRATIVE_LOCALITY_TIMEOUT_MS = 1_500;

type SampleRead = {
  outcome: 'ok' | 'error' | 'timeout';
  rows: ArticleRow[];
  errorKind?: string;
};

/**
 * Bounded read of the articles a narrative shift was computed from.
 *
 * Cancellation is REQUESTED through an abort signal and the result is also
 * RACED against a timer, because a client that ignores the signal would
 * otherwise keep the request open indefinitely. Requesting cancellation without
 * racing it is a request, not a bound.
 *
 * Never throws. Distinguishes a failure from an honest empty result, and logs
 * only the error's class — never its message, which can carry row values and
 * connection detail.
 */
async function readSampleArticles(supabase: SupabaseClient, ids: string[]): Promise<SampleRead> {
  const budget = createBudgetSignal(Date.now() + NARRATIVE_LOCALITY_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<SampleRead>((resolve) => {
      timer = setTimeout(() => resolve({ outcome: 'timeout', rows: [] }), NARRATIVE_LOCALITY_TIMEOUT_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

    const query = (async (): Promise<SampleRead> => {
      try {
        const res = await withAbortSignal(
          supabase
            .from('articles')
            .select('id, title, content, summary, province_tags')
            .in('id', ids),
          budget.signal
        );
        if (res.error) return { outcome: 'error', rows: [], errorKind: 'query_error' };
        return { outcome: 'ok', rows: (res.data ?? []) as ArticleRow[] };
      } catch (err) {
        return { outcome: 'error', rows: [], errorKind: err instanceof Error ? err.name : 'unknown' };
      }
    })();

    return await Promise.race([query, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    budget.dispose();
  }
}

export type EvidenceTier = 'local' | 'relevant' | 'out_of_area' | 'recency';

export function classifyEvidenceTier(input: {
  provinceScoped: boolean;
  geoFocus: GeoFocus;
  questionRelevant: boolean;
  overlapScore: number;
}): EvidenceTier {
  if (!input.provinceScoped) return input.questionRelevant ? 'relevant' : 'recency';
  if (input.geoFocus === 'incidental' || input.geoFocus === 'none') {
    return input.questionRelevant ? 'out_of_area' : 'recency';
  }
  return input.questionRelevant || input.overlapScore > 0 ? 'local' : 'recency';
}

export function classifyGeoFocus(
  article: Pick<ArticleRow, 'title' | 'content' | 'summary' | 'province_tags'>,
  queriedProvinces: string[]
): GeoFocus {
  if (queriedProvinces.length === 0) return 'none';
  const tags = Array.isArray(article.province_tags) ? article.province_tags as string[] : [];
  const taggedWithQueried = tags.some((t) => queriedProvinces.includes(t));

  // cleanStoredText bounds its SCAN at maxChars * 8, not its output, so the
  // cleaned body must be cut to the lead window explicitly. Reading further
  // turned a passing "Cape Town" 530 characters into a Johannesburg story into
  // a shared classification, which is the error this whole signal exists to
  // avoid.
  const body = (cleanStoredText(article.summary, GEO_LEAD_CHARS)
    || cleanStoredText(article.content, GEO_LEAD_CHARS)).slice(0, GEO_LEAD_CHARS);
  // A place named only in a newsroom dateline says where the copy was filed,
  // not where the story happened: "JOHANNESBURG -" made an Eastern Cape
  // municipal row local to Gauteng. The dateline is blanked AFTER the cut, with
  // spaces of equal length, so the window neither grows nor shifts, and the
  // title and any other mention of the same place still count.
  const lead = `${article.title ?? ''} ${blankLeadingDateline(body)}`;
  const leadProvinces = tagProvinces(lead);
  const queriedInLead = leadProvinces.some((p) => queriedProvinces.includes(p));
  const othersInLead = leadProvinces.some((p) => !queriedProvinces.includes(p));

  if (queriedInLead) return othersInLead ? 'shared' : 'primary';
  return taggedWithQueried ? 'incidental' : 'none';
}

/** Builds a bounded, single-line excerpt from text ALREADY IN THE DATABASE.
 *  Nothing here fetches a website. Returns null when nothing was stored, so
 *  the renderer can say so rather than implying empty content is a body. */
/** Strips stored markup and collapses whitespace. Input is length-bounded
 *  before any pattern runs, so a pathological body cannot turn cleaning into a
 *  scan proportional to its whole length. */
function cleanStoredText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, maxChars * 8)
    // Bounded tag body — an unterminated '<' cannot scan to end of input.
    .replace(/<[^<>]{0,2000}>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[^\S\n]+|\n+/g, ' ')
    .trim();
}

export function buildArticleExcerpt(
  article: Pick<ArticleRow, 'content' | 'summary'>,
  maxChars = ARTICLE_EXCERPT_MAX_CHARS
): { excerpt: string | null; truncated: boolean; sourceChars: number } {
  // summary is preferred, but only once it is CLEANED and proven non-empty.
  // A `??` on the raw value picks an empty string, a whitespace-only string or
  // a markup-only string over a perfectly good body, because all three are
  // non-null. Validate first, then fall back.
  const fromSummary = cleanStoredText(article.summary, maxChars);
  const cleaned = fromSummary || cleanStoredText(article.content, maxChars);

  // Length of the STORED field this excerpt was cut from, as stored: raw
  // characters, markup included. It is deliberately not a cleaned length,
  // because cleaning the whole body would undo the bounded scan above. It
  // exists so diagnostics can report how much text was available without
  // logging any of it, so an over- rather than under-statement is the safe
  // direction.
  const sourceChars = (fromSummary ? article.summary : article.content) ?? '';

  if (!cleaned) return { excerpt: null, truncated: false, sourceChars: 0 };
  const chars = typeof sourceChars === 'string' ? sourceChars.length : 0;
  if (cleaned.length <= maxChars) return { excerpt: cleaned, truncated: false, sourceChars: chars };
  const cut = cleaned.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return {
    excerpt: (lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trim(),
    truncated: true,
    sourceChars: chars,
  };
}

function getCategory(article: ArticleRow): string | null {
  const categories = Array.isArray(article.issue_categories)
    ? article.issue_categories
    : Array.isArray(article.dominant_themes)
      ? article.dominant_themes
      : [];

  const text = categories
    .filter((c): c is string => typeof c === 'string' && c.length > 0)
    .slice(0, 3)
    .join(', ');

  return text || null;
}

function getMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0 ? [value] : [];
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function getEntityAliases(entity: EntityRegistryRow): string[] {
  const metadata = getMetadata(entity.metadata);
  return uniqueStrings([
    ...asStringArray(entity.keywords),
    ...asStringArray(metadata.aliases),
    ...asStringArray(metadata.alias),
  ]).slice(0, 8);
}

function getEntityDescription(entity: EntityRegistryRow): string | null {
  const metadata = getMetadata(entity.metadata);
  const description = metadata.description ?? metadata.summary ?? metadata.bio;
  return typeof description === 'string' && description.trim().length > 0
    ? description.trim().slice(0, 300)
    : null;
}

function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripEntityLookupPrefix(query: string): string {
  return query
    .trim()
    .replace(/^(what do you know about|tell me about|who is|what is|coverage on|latest on|explain)\s+/i, '')
    .replace(/^compare\s+/i, '')
    .replace(/^relationship between\s+/i, '')
    .replace(/^how is\s+/i, '')
    .replace(/(?<!\s)\s+connected to\s+/i, ' ')
    .trim();
}

function getQuerySearchTerms(query?: string): string[] {
  if (!query?.trim()) return [];

  const stripped = stripEntityLookupPrefix(query);
  const normalizedQuery = normalizeSearchText(query);
  const normalizedStripped = normalizeSearchText(stripped);
  const tokens = normalizedStripped
    .split(' ')
    .filter((token) => token.length >= 3 && !QUERY_STOPWORDS.has(token));

  return uniqueStrings([
    normalizedStripped,
    normalizedQuery,
    ...tokens,
  ]).filter((term) => term.length >= 3).slice(0, 12);
}

function isEntitySpecificQuery(query?: string): boolean {
  if (!query?.trim()) return false;
  const normalized = normalizeSearchText(query);

  return (
    /^(what do you know about|tell me about|who is|what is|coverage on|latest on|explain)\s+\S+/.test(normalized) ||
    /^compare\s+\S+/.test(normalized) ||
    /^relationship between\s+\S+/.test(normalized) ||
    /^how is\s+\S+\s+connected to\s+\S+/.test(normalized)
  );
}

function deriveQueryTimeWindow(userQuery?: string, now = Date.now()): DerivedQueryTimeWindow {
  const normalized = normalizeSearchText(userQuery ?? '');
  const dayMs = 24 * 60 * 60 * 1000;

  if (/\b(today|overnight|morning brief|morning intelligence brief|intelligence brief|brief me|this morning|last 24 hours|24h|risk score today)\b/.test(normalized)) {
    return { label: '24h', startIso: new Date(now - dayMs).toISOString() };
  }

  if (/\b(this week|last 7 days|week)\b/.test(normalized)) {
    return { label: '7d', startIso: new Date(now - 7 * dayMs).toISOString() };
  }

  if (/\blatest\b/.test(normalized)) {
    return { label: 'latest', startIso: null };
  }

  return { label: '48h', startIso: new Date(now - 2 * dayMs).toISOString() };
}

/**
 * Question-aware retrieval bounds.
 *
 * Recency alone cannot surface the evidence that answers a question: the window
 * and province legs order by published_at and cut at fifty, so an article
 * ranked below that by date is unreachable however well it matches. These
 * bounds keep the extra leg cheap: at most RELEVANCE_MAX_TERMS terms, at most
 * RELEVANCE_MAX_QUERIES bounded queries, and at most RELEVANCE_CANDIDATE_LIMIT
 * rows RETURNED per query — inside the same time/province eligibility the
 * recency leg uses. Rows returned is not rows examined: PostgreSQL still
 * filters the eligible set to find them, so the deadlines below, not this
 * limit, are what bound execution.
 */
const RELEVANCE_MIN_TERMS = 2;
const RELEVANCE_MAX_TERMS = 6;
const RELEVANCE_MIN_TERM_CHARS = 4;
/** Caps rows RETURNED. It does not cap rows EXAMINED: PostgreSQL still filters
 *  the eligible set until it has this many matches, or until the set is
 *  exhausted, so a selective conjunction can scan the whole window to return
 *  few rows. Execution is bounded by the deadlines below, not by this. */
const RELEVANCE_CANDIDATE_LIMIT = 40;
const RELEVANCE_KEEP = 12;
/** Per-query and whole-leg deadlines. The leg is an optimisation: if it cannot
 *  finish inside its budget the recency evidence must still be served. */
const RELEVANCE_QUERY_TIMEOUT_MS = 1_500;
const RELEVANCE_TOTAL_TIMEOUT_MS = 3_000;
/** Hard ceiling on queries this leg may issue, whatever the ladder does. */
const RELEVANCE_MAX_QUERIES = 4;

/** Words that carry no discriminating power in a news corpus. Kept small on
 *  purpose: over-filtering silently removes real search terms. */
const RELEVANCE_STOPWORDS = new Set([
  'about', 'after', 'again', 'been', 'being', 'come', 'could', 'did', 'does',
  'doing', 'down', 'each', 'from', 'have', 'having', 'here', 'how', 'into',
  'just', 'like', 'made', 'make', 'many', 'more', 'most', 'much', 'must',
  'need', 'only', 'other', 'over', 'said', 'same', 'should', 'since', 'some',
  'such', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they',
  'this', 'those', 'through', 'under', 'very', 'were', 'what', 'when', 'where',
  'which', 'while', 'will', 'with', 'would', 'your',
]);

/**
 * Turns untrusted question text into safe search terms.
 *
 * The question is user input and must never reach a filter expression as
 * syntax. Every character outside [a-z0-9] is a separator, so PostgREST
 * metacharacters — comma, dot, colon, parentheses, asterisk, percent — cannot
 * survive into a pattern. Terms are then deduplicated, stopword-filtered and
 * capped, so the resulting query is bounded regardless of input length.
 *
 * Term ORDER is a positional heuristic, not measured selectivity: extracted
 * keywords lead because the extractor tends to emit proper nouns first, and the
 * raw question only tops up the list. Nothing here measures how many documents
 * a term actually matches, so "more selective" below means "assumed more
 * selective by position", and the ladder is built to survive that assumption
 * being wrong rather than to rely on it.
 */
export function buildRelevanceTerms(keywords: string, question: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const source of [keywords, question]) {
    for (const raw of (source || '').toLowerCase().split(/[^a-z0-9]+/)) {
      if (raw.length < RELEVANCE_MIN_TERM_CHARS) continue;
      if (RELEVANCE_STOPWORDS.has(raw)) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      terms.push(raw);
      if (terms.length >= RELEVANCE_MAX_TERMS) return terms;
    }
  }
  return terms;
}

/** Deterministic relevance order: more matched terms first, then newer, then
 *  by id so equal rows never reorder between runs. Title matches count double
 *  because a headline term is a stronger signal than one body mention. */
function rankByTermOverlap(rows: ArticleRow[], terms: string[]): ArticleRow[] {
  return rows
    .map((row) => {
      const title = (row.title ?? '').toLowerCase();
      const content = `${row.content ?? ''} ${row.summary ?? ''}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (title.includes(t)) score += 2;
        if (content.includes(t)) score += 1;
      }
      return { row, score, at: getArticleTimeMs(row), id: row.id ?? row.url ?? '' };
    })
    .sort((a, b) => (b.score - a.score) || (b.at - a.at) || a.id.localeCompare(b.id))
    .map((x) => x.row);
}

/** Relevance results first, recency results after, deduplicated on the same
 *  identity the rest of the pipeline uses. Order is significant: evidence that
 *  matches the question must survive the downstream budget before evidence
 *  that is merely recent. */
function mergeRelevanceFirst(relevant: ArticleRow[], recent: ArticleRow[], cap: number): ArticleRow[] {
  const out: ArticleRow[] = [];
  const seen = new Set<string>();
  for (const a of [...relevant, ...recent]) {
    const key = a.id ?? a.url ?? a.title ?? '';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
    if (out.length >= cap) break;
  }
  return out;
}

function formatQueryWindowLabel(window: QueryTimeWindow): string {
  if (window === '24h') return 'last 24 hours';
  if (window === '7d') return 'last 7 days';
  if (window === 'latest') return 'latest available articles';
  if (window === 'historical_fallback') return 'historical fallback';
  return 'last 48 hours';
}

function isTimestampInWindow(timestamp: string | null | undefined, window: DerivedQueryTimeWindow): boolean {
  if (!timestamp) return false;
  if (window.label === 'latest') return true;
  return Boolean(window.startIso && Date.parse(timestamp) >= Date.parse(window.startIso));
}

function isArticleInWindow(article: ArticleRow, window: DerivedQueryTimeWindow): boolean {
  return isTimestampInWindow(getArticleTime(article), window);
}

function getLatestTimestamp(values: Array<string | null | undefined>): string | null {
  const latest = values
    .map((value) => value ? Date.parse(value) : 0)
    .filter((value) => value > 0)
    .sort((a, b) => b - a)[0];

  return latest ? new Date(latest).toISOString() : null;
}

function isNegativeNarrativeShift(shiftType?: string | null): boolean {
  const normalized = normalizeSearchText(shiftType ?? '');
  return /\b(negative|decline|critical|risk)\b/.test(normalized);
}

function isVolumeSpike(shift: NarrativeRow): boolean {
  const text = normalizeSearchText(`${shift.shift_type ?? ''} ${shift.narrative_tag ?? ''}`);
  return /\bvolume spike\b/.test(text);
}

function isRiskCategory(category?: string | null): boolean {
  return Boolean(category && RISK_CATEGORY_PATTERN.test(category));
}

function isAtWindowEdge(timestamp: string, window: DerivedQueryTimeWindow): boolean {
  if (!window.startIso || window.label === 'latest') return false;
  const startMs = Date.parse(window.startIso);
  const timeMs = Date.parse(timestamp);
  if (!startMs || !timeMs) return false;

  const totalMs = Date.now() - startMs;
  return timeMs - startMs <= Math.max(totalMs * 0.1, 60 * 60 * 1000);
}

function confidenceRank(confidence: ProxyRiskCandidate['confidence']): number {
  if (confidence === 'HIGH') return 0;
  if (confidence === 'MEDIUM') return 1;
  return 2;
}

function dedupeProxyRiskCandidates(candidates: ProxyRiskCandidate[]): ProxyRiskCandidate[] {
  const byKey = new Map<string, ProxyRiskCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.entity_name}|${candidate.signal_type}|${candidate.timestamp}|${candidate.evidence}`;
    const existing = byKey.get(key);
    if (!existing || confidenceRank(candidate.confidence) < confidenceRank(existing.confidence)) {
      byKey.set(key, candidate);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => confidenceRank(a.confidence) - confidenceRank(b.confidence) || Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, 10);
}

function queryAllowsSocial(query?: string): boolean {
  const normalized = normalizeSearchText(query ?? '');
  return /\b(bluesky|social|twitter|x post|posts|post)\b/.test(normalized);
}

function scoreEntityMatch(entity: EntityRegistryRow, terms: string[]): number {
  if (terms.length === 0) return 0;

  const fields = [
    { value: entity.name ?? '', weight: 100 },
    { value: entity.slug?.replace(/-/g, ' ') ?? '', weight: 90 },
    ...getEntityAliases(entity).map((alias) => ({ value: alias, weight: 70 })),
    { value: getEntityDescription(entity) ?? '', weight: 35 },
  ]
    .map((field) => ({ ...field, value: normalizeSearchText(field.value) }))
    .filter((field) => field.value.length >= 3);

  let score = 0;
  for (const term of terms) {
    const normalizedTerm = normalizeSearchText(term);
    if (normalizedTerm.length < 3) continue;

    for (const field of fields) {
      if (field.value === normalizedTerm) {
        score += field.weight;
      } else if (field.value.includes(normalizedTerm)) {
        score += Math.round(field.weight * 0.8);
      } else if (normalizedTerm.includes(field.value) && field.value.length >= 4) {
        score += Math.round(field.weight * 0.7);
      }
    }
  }

  return score;
}

function topSourcesForEntity(entityId: string, articles: ArticleRow[]): string[] {
  const counts = new Map<string, number>();
  for (const article of articles) {
    const mentions = getMentions(article.entity_mentions);
    if (!mentions.some((m) => m.entity_id === entityId)) continue;
    const source = article.source_name ?? 'Unknown';
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([source]) => source);
}

function getArticleEntityNames(article: ArticleRow, entityNameById: Map<string, string>): string[] {
  return uniqueStrings(getMentions(article.entity_mentions)
    .map((mention) => {
      if (mention.entity_id && entityNameById.has(mention.entity_id)) return entityNameById.get(mention.entity_id);
      return mention.entity_name ?? mention.name ?? null;
    })
    .filter(Boolean) as string[]);
}

function getArticleMentionLabels(article: ArticleRow, entityNameById: Map<string, string>): string[] {
  return uniqueStrings(getMentions(article.entity_mentions).map((mention) => {
    const name = mention.entity_id && entityNameById.has(mention.entity_id)
      ? entityNameById.get(mention.entity_id)
      : mention.entity_name ?? mention.name ?? mention.entity_id ?? null;
    const sentiment = typeof mention.sentiment_score === 'number'
      ? ` sentiment=${mention.sentiment_score}`
      : '';
    return name ? `${name}${sentiment}` : '';
  }));
}

function getSafePinnedMetadata(value: unknown): string[] {
  const metadata = getMetadata(value);
  const allowedKeys = ['videoId', 'channelId', 'channelHandle', 'channelName', 'viewCount', 'likeCount', 'commentCount'];

  return allowedKeys
    .map((key) => {
      const raw = metadata[key];
      if (typeof raw !== 'string' && typeof raw !== 'number') return null;
      return `${key}: ${String(raw).slice(0, 120)}`;
    })
    .filter((item): item is string => Boolean(item));
}

function buildPinnedArticleContext(
  requestedArticleId: string,
  article: ArticleRow | null,
  entityNameById: Map<string, string>
): NonNullable<AgentContext['pinned_article']> {
  if (!article) {
    return {
      found: false,
      id: requestedArticleId,
      label: 'PINNED ARTICLE SIGNAL',
      transcript_note: 'Pinned article/video context was requested, but no matching OpenPulse article record was found.',
    };
  }

  const isYoutube = article.platform === 'youtube';
  const content = (article.summary || article.content || '').trim();

  return {
    found: true,
    id: article.id ?? requestedArticleId,
    label: isYoutube ? 'PINNED YOUTUBE SIGNAL' : 'PINNED ARTICLE SIGNAL',
    title: article.title ?? null,
    source_name: article.source_name ?? null,
    platform: article.platform ?? null,
    published_at: article.published_at ?? null,
    created_at: article.created_at ?? null,
    url: article.url ?? null,
    content_snippet: content ? content.slice(0, 1200) : null,
    entity_mentions: getArticleMentionLabels(article, entityNameById),
    safe_metadata: getSafePinnedMetadata(article.metadata),
    transcript_note: isYoutube
      ? 'OpenPulse has metadata/title/source for this YouTube item, but no transcript is stored for this video.'
      : null,
  };
}

function structuredMatchReason(
  article: ArticleRow,
  entityMatches: NonNullable<AgentContext['entity_registry_matches']>,
  terms: string[]
): string | null {
  const entityNameByRegistryId = new Map(entityMatches.map((entity) => [entity.id, entity.name]));
  const mentions = getMentions(article.entity_mentions);

  for (const mention of mentions) {
    if (mention.entity_id && entityNameByRegistryId.has(mention.entity_id)) {
      return `entity_mentions match: ${entityNameByRegistryId.get(mention.entity_id)}`;
    }

    const mentionName = normalizeSearchText(mention.entity_name ?? mention.name ?? '');
    if (mentionName && terms.some((term) => mentionName.includes(term) || term.includes(mentionName))) {
      return `entity_mentions match: ${mention.entity_name ?? mention.name}`;
    }
  }

  return null;
}

function textMatchReason(article: ArticleRow, terms: string[]): string | null {
  const title = normalizeSearchText(article.title ?? '');
  const content = normalizeSearchText(article.content ?? '');
  const source = normalizeSearchText(article.source_name ?? '');

  for (const term of terms) {
    if (title.includes(term)) return 'title match';
    if (content.includes(term)) return 'content match';
    if (source.includes(term)) return 'source_name match';
  }

  return null;
}

function dedupeHistoricalCandidates(
  candidates: HistoricalArticleCandidate[],
  limit: number
): HistoricalArticleCandidate[] {
  const byKey = new Map<string, HistoricalArticleCandidate>();
  for (const candidate of candidates) {
    const key = candidate.article.id ?? candidate.article.url ?? candidate.article.title ?? '';
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing || candidate.match_rank < existing.match_rank) {
      byKey.set(key, candidate);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.match_rank - b.match_rank || getArticleTimeMs(b.article) - getArticleTimeMs(a.article))
    .slice(0, limit);
}

async function loadEntityRegistryMatches(
  supabase: SupabaseClient,
  userQuery?: string
): Promise<NonNullable<AgentContext['entity_registry_matches']>> {
  const terms = getQuerySearchTerms(userQuery);
  if (terms.length === 0) return [];

  const { data, error } = await supabase
    .from('entities')
    .select('id, name, slug, type, keywords, metadata')
    .eq('active', true)
    .limit(1000);

  if (error || !data) return [];

  return (data as EntityRegistryRow[])
    .map((entity) => ({
      entity,
      score: scoreEntityMatch(entity, terms),
    }))
    .filter((item) => item.score > 0 && item.entity.id && item.entity.name && item.entity.slug)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ entity }) => ({
      id: entity.id as string,
      name: entity.name as string,
      type: entity.type ?? 'unknown',
      slug: entity.slug as string,
      aliases: getEntityAliases(entity),
      description: getEntityDescription(entity),
    }));
}

async function loadRelevantHistoricalArticles(
  supabase: SupabaseClient,
  userQuery: string | undefined,
  entityMatches: NonNullable<AgentContext['entity_registry_matches']>,
  cutoffIso: string,
  entityNameById: Map<string, string>
): Promise<NonNullable<AgentContext['relevant_historical_articles']>> {
  if (!userQuery?.trim()) return [];
  if (!isEntitySpecificQuery(userQuery) && entityMatches.length === 0) return [];

  const terms = getQuerySearchTerms(userQuery);
  if (terms.length === 0) return [];

  const historicalArticleFields = 'id, title, content, source_name, platform, published_at, created_at, issue_categories, dominant_themes, entity_mentions, url';
  const allowSocial = queryAllowsSocial(userQuery);
  const cutoffMs = Date.parse(cutoffIso);
  const candidates: HistoricalArticleCandidate[] = [];

  for (const entity of entityMatches) {
    let query = supabase
      .from('articles')
      .select(historicalArticleFields)
      .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entity.id }]))
      .order('published_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(15);

    if (!allowSocial) {
      query = query.neq('platform', 'bluesky');
    }

    const { data, error } = await query;
    if (error || !data) continue;

    for (const article of data as ArticleRow[]) {
      if (getArticleTimeMs(article) < cutoffMs) continue;
      candidates.push({
        article,
        match_reason: `entity_mentions match: ${entity.name}`,
        match_rank: 0,
      });
    }
  }

  const structuredEntityNames = uniqueStrings(entityMatches.flatMap((entity) => [entity.name, ...entity.aliases])).slice(0, 10);
  for (const entityName of structuredEntityNames) {
    let query = supabase
      .from('articles')
      .select(historicalArticleFields)
      .filter('entity_mentions', 'cs', JSON.stringify([{ entity_name: entityName }]))
      .order('published_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(10);

    if (!allowSocial) {
      query = query.neq('platform', 'bluesky');
    }

    const { data, error } = await query;
    if (error || !data) continue;

    for (const article of data as ArticleRow[]) {
      if (getArticleTimeMs(article) < cutoffMs) continue;
      candidates.push({
        article,
        match_reason: `entity_mentions match: ${entityName}`,
        match_rank: 0,
      });
    }
  }

  if (candidates.length === 0) {
    console.log('[agent/context] entity_mentions fallback: text search used');

    let query = supabase
      .from('articles')
      .select(historicalArticleFields)
      .gte('created_at', cutoffIso)
      .order('created_at', { ascending: false })
      .limit(250);

    if (!allowSocial) {
      query = query.neq('platform', 'bluesky');
    }

    const { data, error } = await query;
    if (!error && data) {
      for (const article of data as ArticleRow[]) {
        if (getArticleTimeMs(article) < cutoffMs) continue;

        const structuredReason = structuredMatchReason(article, entityMatches, terms);
        const textReason = textMatchReason(article, terms);
        if (!structuredReason && !textReason) continue;

        candidates.push({
          article,
          match_reason: structuredReason ?? textReason ?? 'title/content/source text match',
          match_rank: structuredReason ? 0 : 1,
        });
      }
    }
  }

  return dedupeHistoricalCandidates(candidates, 10).map(({ article, match_reason }) => {
    // This path already selected content and then discarded it, so the model
    // saw a headline where a stored excerpt was available.
    // Historical articles are a last-180-days recency fallback and carry no
    // question_relevant flag, so they keep the ordinary ceiling.
    const { excerpt, truncated, sourceChars } = buildArticleExcerpt(article);
    return {
      id: article.id ?? null,
      title: (article.title || '').slice(0, 140),
      source: (article.source_name || 'Unknown').slice(0, 50),
      source_type: 'article',
      platform: article.platform ?? null,
      published_at: article.published_at || null,
      created_at: article.created_at || null,
      category: getCategory(article),
      url: article.url ?? null,
      entity_names: getArticleEntityNames(article, entityNameById),
      entity_mentions: getArticleMentionLabels(article, entityNameById),
      match_reason,
      excerpt,
      excerpt_truncated: truncated,
      excerpt_source_chars: sourceChars,
    };
  });
}

function buildProxyRiskCandidates(
  articles: ArticleRow[],
  alertEvents: AlertEventRow[],
  narratives: NarrativeRow[],
  entityNameById: Map<string, string>,
  alertNameById: Map<string, string | null>,
  window: DerivedQueryTimeWindow,
  /** Locality per narrative, keyed by narrativeKey. Narrative-derived proxy
   *  candidates inherit the locality of the shift they came from: a signal that
   *  is not established as local does not become local by being relabelled a
   *  risk candidate. */
  narrativeLocality: Map<string, LocalApplicability> = new Map(),
  /** Provinces the question named, for article-derived candidates. */
  queriedProvinces: string[] = []
): ProxyRiskCandidate[] {
  const candidates: ProxyRiskCandidate[] = [];

  for (const event of alertEvents) {
    if (!isTimestampInWindow(event.triggered_at, window)) continue;
    const timestamp = event.triggered_at ?? '';
    const entityName = event.entity_id ? entityNameById.get(event.entity_id) ?? 'Unknown' : 'Unknown';
    candidates.push({
      entity_name: entityName,
      signal_type: 'alert_event',
      local_applicability: queriedProvinces.length > 0 ? 'not_established' : 'not_scoped',
      derived_signal: false,
      timestamp,
      evidence: `${alertNameById.get(event.alert_id ?? '') ?? event.condition_type ?? 'alert'} at ${timestamp}`,
      reason: `${event.condition_type ?? 'alert'} crossed threshold ${event.threshold_value ?? 'unknown'} with actual value ${event.actual_value ?? 'unknown'}`,
      confidence: isAtWindowEdge(timestamp, window) ? 'LOW' : 'HIGH',
    });
  }

  for (const narrative of narratives) {
    if (!isTimestampInWindow(narrative.detected_at, window)) continue;
    const timestamp = narrative.detected_at ?? '';
    const entityName = narrative.entity_id ? entityNameById.get(narrative.entity_id) ?? 'Unknown' : 'Unknown';
    const applicability = narrativeLocality.get(narrativeKey(narrative))
      ?? (queriedProvinces.length > 0 ? 'not_established' : 'not_scoped');

    if (isNegativeNarrativeShift(narrative.shift_type)) {
      candidates.push({
        entity_name: entityName,
        signal_type: 'negative_narrative_shift',
        timestamp,
        evidence: `${narrative.narrative_tag ?? narrative.shift_type ?? 'negative narrative shift'} at ${timestamp}`,
        reason: 'negative narrative shift inside the selected OpenPulse time window',
        confidence: isAtWindowEdge(timestamp, window) ? 'LOW' : 'HIGH',
        local_applicability: applicability,
        derived_signal: true,
      });
    } else if (isVolumeSpike(narrative)) {
      candidates.push({
        entity_name: entityName,
        signal_type: 'volume_spike',
        timestamp,
        evidence: `${narrative.narrative_tag ?? narrative.shift_type ?? 'volume spike'} at ${timestamp}`,
        reason: 'volume spike inside the selected OpenPulse time window',
        confidence: 'LOW',
        local_applicability: applicability,
        derived_signal: true,
      });
    }
  }

  for (const article of articles) {
    if (!isArticleInWindow(article, window)) continue;

    const timestamp = getArticleTime(article);
    if (!timestamp) continue;

    const title = article.title || 'Untitled article';
    const source = article.source_name || 'Unknown source';
    const evidence = `[${source}, ${timestamp}] "${title}"`;
    const category = getCategory(article);
    const mentions = getMentions(article.entity_mentions);
    // An article-derived signal is local when the ARTICLE reports from the
    // queried province, judged the same way article evidence is judged.
    const articleFocus = queriedProvinces.length > 0
      ? classifyGeoFocus(article, queriedProvinces)
      : 'none';
    const articleIsLocal = articleFocus === 'primary' || articleFocus === 'shared';
    let articleApplicability: LocalApplicability = 'not_scoped';
    if (queriedProvinces.length > 0) {
      articleApplicability = articleIsLocal ? 'local' : 'not_established';
    }

    for (const mention of mentions) {
      const entityName = mention.entity_id && entityNameById.has(mention.entity_id)
        ? entityNameById.get(mention.entity_id)
        : mention.entity_name ?? mention.name ?? null;
      if (!entityName) continue;

      if (typeof mention.sentiment_score === 'number' && mention.sentiment_score < -0.2) {
        candidates.push({
          entity_name: entityName,
          signal_type: 'negative_sentiment_entity_mention',
          timestamp,
          evidence,
          reason: `negative entity sentiment (${mention.sentiment_score}) inside the selected OpenPulse time window`,
          confidence: isAtWindowEdge(timestamp, window) ? 'LOW' : 'MEDIUM',
          local_applicability: articleApplicability,
          derived_signal: true,
        });
      }

      if (isRiskCategory(category)) {
        candidates.push({
          entity_name: entityName,
          signal_type: 'risk_category_article',
          timestamp,
          evidence,
          reason: `article category indicates proxy risk: ${category}`,
          derived_signal: true,
          confidence: isAtWindowEdge(timestamp, window) ? 'LOW' : 'MEDIUM',
          local_applicability: articleApplicability,
        });
      }
    }
  }

  return dedupeProxyRiskCandidates(candidates);
}

function entityHasExactQueryMatch(
  entity: NonNullable<AgentContext['entity_registry_matches']>[number],
  userQuery?: string
): boolean {
  if (!userQuery?.trim()) return false;
  const lookupText = normalizeSearchText(stripEntityLookupPrefix(userQuery));
  const candidateNames = [
    entity.name,
    entity.slug.replace(/-/g, ' '),
    ...entity.aliases,
  ].map(normalizeSearchText);

  return candidateNames.some((name) => name.length >= 3 && (lookupText === name || lookupText.includes(name)));
}

function articleDirectlyMentionsEntity(article: ArticleRow, entity: NonNullable<AgentContext['entity_registry_matches']>[number]): boolean {
  const entityNames = [entity.name, ...entity.aliases].map(normalizeSearchText);
  return getMentions(article.entity_mentions).some((mention) => {
    if (mention.entity_id === entity.id) return true;
    const mentionName = normalizeSearchText(mention.entity_name ?? mention.name ?? '');
    return mentionName.length >= 3 && entityNames.some((name) => mentionName === name || mentionName.includes(name));
  });
}

function historicalArticleDirectlyMentionsEntity(
  article: NonNullable<AgentContext['relevant_historical_articles']>[number],
  entity: NonNullable<AgentContext['entity_registry_matches']>[number]
): boolean {
  const entityNames = [entity.name, ...entity.aliases].map(normalizeSearchText);
  const mentionText = article.entity_mentions.map(normalizeSearchText);
  const matchReason = normalizeSearchText(article.match_reason);

  return (
    matchReason.includes('entity mentions match') ||
    mentionText.some((mention) => entityNames.some((name) => mention === name || mention.includes(name)))
  );
}

function buildEntityConfidenceSignals(
  entityMatches: NonNullable<AgentContext['entity_registry_matches']>,
  articles: ArticleRow[],
  historicalArticles: NonNullable<AgentContext['relevant_historical_articles']>,
  userQuery?: string
): NonNullable<AgentContext['entity_confidence_signals']> {
  return entityMatches.map((entity) => {
    const recentDirectArticleMatch = articles.some((article) => articleDirectlyMentionsEntity(article, entity));
    const historicalDirectArticleMatch = historicalArticles.some((article) => historicalArticleDirectlyMentionsEntity(article, entity));

    return {
      entity_name: entity.name,
      exact_entity_registry_match: entityHasExactQueryMatch(entity, userQuery),
      recent_direct_article_match: recentDirectArticleMatch,
      historical_direct_article_match: historicalDirectArticleMatch,
      structured_entity_mentions_match: recentDirectArticleMatch || historicalDirectArticleMatch,
    };
  });
}

// ============================================================
// SESSION & MEMORY FUNCTIONS
// ============================================================

export async function loadClientMemory(
  clientId: string,
  supabase: SupabaseClient
): Promise<string> {
  try {
    const { data: prefs } = await supabase
      .from('client_preferences')
      .select('watched_entity_ids, frequently_queried_topics, preferred_entities')
      .eq('client_id', clientId)
      .single();

    if (!prefs) return '';

    const lines: string[] = [];

    if (prefs.preferred_entities?.length > 0) {
      lines.push(`Client focus entities: ${prefs.preferred_entities.join(', ')}`);
    }

    if (prefs.frequently_queried_topics?.length > 0) {
      lines.push(`Frequently asked about: ${prefs.frequently_queried_topics.join(', ')}`);
    }

    return lines.length > 0
      ? `\n\nCLIENT INTELLIGENCE PROFILE:\n${lines.join('\n')}`
      : '';
  } catch {
    return '';
  }
}

/**
 * Bounded conversation retention.
 *
 * TWENTY MESSAGES — ten user/assistant exchanges. The previous code sliced to
 * ten but was handed only the newest pair, so the bound never applied and the
 * stored history was replaced rather than extended. The number is stated here
 * once and enforced on both the read and the write.
 */
export const SESSION_HISTORY_MAX_MESSAGES = 20;

/** Bounded retries for the compare-and-set write below. */
const SESSION_WRITE_MAX_ATTEMPTS = 3;

/**
 * Deadlines for session storage.
 *
 * Every database call gets a per-operation deadline and the whole persistence
 * attempt gets a total. Both are enforced with a race against a timer as well
 * as an abort signal: the signal asks the client to cancel, the race is what
 * guarantees this process stops waiting even if the client ignores it.
 *
 * Racing does NOT cancel work already running on the server. A write that times
 * out is therefore INDETERMINATE — it may have committed — and is reported as
 * such rather than as a failure to save.
 */
export const SESSION_OP_TIMEOUT_MS = 1_500;
export const SESSION_TOTAL_TIMEOUT_MS = 4_000;

type Deadline = { readonly at: number };
const deadlineIn = (ms: number): Deadline => ({ at: Date.now() + ms });
const remaining = (d: Deadline): number => d.at - Date.now();

/**
 * Runs one database call under the smaller of its own deadline and what is left
 * of the total. Returns `timedOut` rather than throwing, so the caller can
 * distinguish "did not finish in time" from "failed".
 */
async function withSessionDeadline<T>(
  total: Deadline,
  run: (signal?: AbortSignal) => PromiseLike<T>,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  const ms = Math.min(SESSION_OP_TIMEOUT_MS, Math.max(0, remaining(total)));
  if (ms <= 0) return { timedOut: true };

  const budget = createBudgetSignal(Date.now() + ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

    // Classification must not depend on who wins the race.
    //
    // A client can answer our abort three different ways: reject, resolve with
    // a PostgREST error, or ignore it and keep running. Reading only the race
    // result made the same deadline look like a write error in the first two
    // cases and a timeout in the third. What decides is whether OUR deadline
    // fired — if it did, the outcome is a timeout and the write is
    // indeterminate, whatever the client returned.
    const attempt = Promise.resolve(run(budget.signal))
      .then((value) => ({ timedOut: false as const, value }))
      .catch((err) => {
        if (budget.signal.aborted) return { timedOut: true as const };
        throw err;                       // a real failure, not our deadline
      });
    // The losing promise keeps running; swallow its outcome so an abort-deaf
    // client cannot surface as an unhandled rejection later.
    attempt.catch(() => undefined);

    const raced = await Promise.race([attempt, timeout]);
    // Deliberately conservative: if the deadline had already fired by the time
    // this settled, report a timeout even for a result that looks successful.
    // Over-reporting "indeterminate" is safe; claiming a definite outcome we
    // cannot support is not.
    if (!raced.timedOut && budget.signal.aborted) return { timedOut: true };
    return raced;
  } finally {
    if (timer) clearTimeout(timer);
    budget.dispose();
  }
}

/**
 * Stable identity for one exchange.
 *
 * Text-tail comparison was wrong twice over: it missed a retry that arrived
 * after another exchange, and it could not tell two genuinely separate but
 * identically worded exchanges apart. The caller supplies an id per request, so
 * repeats of the SAME request are idempotent while distinct requests are both
 * kept even when their text matches. When no id is supplied a deterministic
 * fingerprint of the content is used, which keeps direct callers idempotent.
 *
 * DEDUPLICATION HORIZON: the retained window only — the newest
 * SESSION_HISTORY_MAX_MESSAGES messages. A retry arriving after the original
 * has aged out of that window cannot be recognised and will append again.
 */
function contentFingerprint(exchange: SessionMessage[]): string {
  let hash = 0x811c9dc5;
  const text = exchange.map((m) => `${m.role}\u0000${m.content}`).join('\u0001');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fp_${hash.toString(16)}_${text.length}`;
}

export type SessionMessage = {
  role: string;
  content: string;
  /** Exchange identity, carried in the existing jsonb column so no schema
   *  change is needed. Absent on rows written before this change. */
  eid?: string;
};

export type SessionLoadOutcome = {
  messages: SessionMessage[];
  /** True only when the read itself FAILED. An empty session is not a failure,
   *  and conflating the two is what let a broken read look like a new
   *  conversation. */
  unavailable: boolean;
};

export type SessionSaveOutcome =
  | { ok: true; stored: number; created: boolean; duplicate: boolean }
  /** `timeout` is INDETERMINATE: the write may have committed on the server.
   *  It is deliberately not reported as "not saved". */
  | { ok: false; code: 'read_error' | 'write_error' | 'conflict_exhausted' | 'timeout' };

function isSessionMessage(value: unknown): value is SessionMessage {
  if (!value || typeof value !== 'object') return false;
  const m = value as { role?: unknown; content?: unknown; eid?: unknown };
  return typeof m.role === 'string' && typeof m.content === 'string'
    && (m.eid === undefined || typeof m.eid === 'string');
}

/** Strictly greater than the previous token, so a compare-and-set can never
 *  match its own write within the same clock tick. */
function nextUpdatedAt(previous?: string): string {
  const prev = previous ? Date.parse(previous) : NaN;
  const now = Date.now();
  return new Date(Number.isNaN(prev) ? now : Math.max(now, prev + 1)).toISOString();
}

/** True when this exchange is already in the retained window, by identity.
 *  Scans the whole window, not just the tail, so a retry that arrives after
 *  another exchange is still recognised. */
function windowContainsExchange(existing: SessionMessage[], eid: string): boolean {
  return existing.some((m) => m.eid === eid);
}

/**
 * Reads a session's history. Scoped by (client_id, session_id), which is the
 * table's unique key, so one client can never read another's conversation.
 */
export async function loadAgentSession(
  clientId: string,
  sessionId: string,
  supabase: SupabaseClient
): Promise<SessionLoadOutcome> {
  const total = deadlineIn(SESSION_OP_TIMEOUT_MS);
  try {
    const outcome = await withSessionDeadline(total, (signal) =>
      withAbortSignal(
        supabase
          .from('agent_sessions')
          .select('messages')
          .eq('client_id', clientId)
          .eq('session_id', sessionId),
        signal,
      ).maybeSingle());

    if (outcome.timedOut) {
      console.error('[agent/session] history read timed out', { limit_ms: SESSION_OP_TIMEOUT_MS });
      return { messages: [], unavailable: true };
    }
    const { data, error } = outcome.value as { data: unknown; error: unknown };
    if (error) {
      // Sanitised: a driver message can carry row content. Code only.
      console.error('[agent/session] history read failed', { code: sanitizeCode(error) });
      return { messages: [], unavailable: true };
    }
    const raw = (data as { messages?: unknown } | null)?.messages;
    const messages = Array.isArray(raw) ? raw.filter(isSessionMessage) : [];
    return { messages: messages.slice(-SESSION_HISTORY_MAX_MESSAGES), unavailable: false };
  } catch (err) {
    console.error('[agent/session] history read threw', { code: sanitizeCode(err) });
    return { messages: [], unavailable: true };
  }
}

/** Short, well-formed codes only — never a driver message, which can contain
 *  SQL text and row values. */
function sanitizeCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^\w{1,20}$/.test(code) ? code : 'unspecified';
}

/**
 * Appends one completed exchange, keeping the newest
 * SESSION_HISTORY_MAX_MESSAGES messages.
 *
 * Concurrency is handled with a compare-and-set on updated_at rather than a
 * blind upsert: two requests in the same session would otherwise read the same
 * history and the later write would erase the earlier exchange. A losing writer
 * re-reads and retries, bounded, so no exchange is silently dropped.
 *
 * Returns an outcome rather than swallowing failure, so the caller can report
 * honestly instead of implying a conversation was saved.
 */
export async function appendAgentSession(
  clientId: string,
  sessionId: string,
  exchange: SessionMessage[],
  supabase: SupabaseClient,
  options: { exchangeId?: string } = {}
): Promise<SessionSaveOutcome> {
  const eid = options.exchangeId ?? contentFingerprint(exchange);
  const tagged = exchange.map((m) => ({ role: m.role, content: m.content, eid }));
  const total = deadlineIn(SESSION_TOTAL_TIMEOUT_MS);

  for (let attempt = 1; attempt <= SESSION_WRITE_MAX_ATTEMPTS; attempt += 1) {
    if (remaining(total) <= 0) {
      console.error('[agent/session] persistence exhausted its total budget', {
        attempt, limit_ms: SESSION_TOTAL_TIMEOUT_MS,
      });
      return { ok: false, code: 'timeout' };
    }

    let existing: SessionMessage[] = [];
    let token: string | undefined;
    try {
      const read = await withSessionDeadline(total, (signal) =>
        withAbortSignal(
          supabase
            .from('agent_sessions')
            .select('messages, updated_at')
            .eq('client_id', clientId)
            .eq('session_id', sessionId),
          signal,
        ).maybeSingle());
      if (read.timedOut) {
        console.error('[agent/session] save read timed out', { attempt, limit_ms: SESSION_OP_TIMEOUT_MS });
        return { ok: false, code: 'timeout' };
      }
      const { data, error } = read.value as { data: unknown; error: unknown };
      if (error) {
        console.error('[agent/session] save read failed', { attempt, code: sanitizeCode(error) });
        return { ok: false, code: 'read_error' };
      }
      const row = data as { messages?: unknown; updated_at?: string } | null;
      if (row) {
        existing = Array.isArray(row.messages) ? row.messages.filter(isSessionMessage) : [];
        token = row.updated_at;
      }
    } catch (err) {
      console.error('[agent/session] save read threw', { attempt, code: sanitizeCode(err) });
      return { ok: false, code: 'read_error' };
    }

    if (windowContainsExchange(existing, eid)) {
      return { ok: true, stored: existing.length, created: false, duplicate: true };
    }

    const next = [...existing, ...tagged].slice(-SESSION_HISTORY_MAX_MESSAGES);
    const updated_at = nextUpdatedAt(token);

    try {
      if (!token) {
        const ins = await withSessionDeadline(total, (signal) =>
          withAbortSignal(
            supabase
              .from('agent_sessions')
              .insert({ client_id: clientId, session_id: sessionId, messages: next, updated_at }),
            signal,
          ).select('id'));
        if (ins.timedOut) {
          // INDETERMINATE: the insert may have committed. Reported as a timeout,
          // never as "not saved".
          console.error('[agent/session] insert timed out; state indeterminate', {
            attempt, limit_ms: SESSION_OP_TIMEOUT_MS,
          });
          return { ok: false, code: 'timeout' };
        }
        const res = ins.value as { data?: unknown[] | null; error?: unknown };
        if (!res.error) return { ok: true, stored: next.length, created: true, duplicate: false };
        // Another request created the row first: retry as an update so its
        // exchange is preserved rather than overwritten.
        if (sanitizeCode(res.error) !== '23505') {
          console.error('[agent/session] insert failed', { attempt, code: sanitizeCode(res.error) });
          return { ok: false, code: 'write_error' };
        }
        continue;
      }

      const upd = await withSessionDeadline(total, (signal) =>
        withAbortSignal(
          supabase
            .from('agent_sessions')
            .update({ messages: next, updated_at })
            .eq('client_id', clientId)
            .eq('session_id', sessionId)
            .eq('updated_at', token),
          signal,
        ).select('id'));
      if (upd.timedOut) {
        console.error('[agent/session] update timed out; state indeterminate', {
          attempt, limit_ms: SESSION_OP_TIMEOUT_MS,
        });
        return { ok: false, code: 'timeout' };
      }
      const res = upd.value as { data?: unknown[] | null; error?: unknown };
      if (res.error) {
        console.error('[agent/session] update failed', { attempt, code: sanitizeCode(res.error) });
        return { ok: false, code: 'write_error' };
      }
      if ((res.data?.length ?? 0) === 1) {
        return { ok: true, stored: next.length, created: false, duplicate: false };
      }
      // Zero rows: a concurrent write moved the token. Re-read and retry.
    } catch (err) {
      console.error('[agent/session] write threw', { attempt, code: sanitizeCode(err) });
      return { ok: false, code: 'write_error' };
    }
  }

  console.error('[agent/session] gave up after concurrent writes', {
    attempts: SESSION_WRITE_MAX_ATTEMPTS,
  });
  return { ok: false, code: 'conflict_exhausted' };
}

export async function updateClientPreferences(
  clientId: string,
  query: string,
  entitiesReferenced: string[],
  supabase: SupabaseClient
): Promise<void> {
  try {
    const { data: existing } = await supabase
      .from('client_preferences')
      .select('*')
      .eq('client_id', clientId)
      .single();

    const topics: string[] = existing?.frequently_queried_topics || [];
    const entities: string[] = existing?.preferred_entities || [];

    // Add new entities if not already tracked
    const updatedEntities = [...new Set([...entities, ...entitiesReferenced])].slice(0, 20);

    // Extract topic from query (simple keyword extraction)
    const queryWords = query.toLowerCase().split(' ');
    const topicKeywords = ['sentiment', 'narrative', 'coalition', 'election',
      'corruption', 'policy', 'leadership', 'protest', 'budget'];
    const detectedTopics = topicKeywords.filter((k) => queryWords.includes(k));
    const updatedTopics = [...new Set([...topics, ...detectedTopics])].slice(0, 10);

    await supabase
      .from('client_preferences')
      .upsert({
        client_id: clientId,
        preferred_entities: updatedEntities,
        frequently_queried_topics: updatedTopics,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'client_id' });
  } catch (err) {
    console.error('Failed to update preferences:', err);
  }
}

export async function buildAgentContext(
  clientId: string,
  userQueryOrSupabase?: string | SupabaseClient,
  _supabase?: SupabaseClient,
  options: BuildAgentContextOptions = {}
): Promise<AgentContext> {
  const userQuery = typeof userQueryOrSupabase === 'string' ? userQueryOrSupabase : undefined;
  const now = Date.now();
  const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const oneEightyDaysAgo = new Date(now - 180 * 24 * 60 * 60 * 1000).toISOString();
  const queryTimeWindow = deriveQueryTimeWindow(userQuery, now);
  const isDocumentGroundedQuery = userQuery ? isDocumentKnowledgeQuery(userQuery) : false;
  const manifestoSourceTitles = userQuery ? getManifestoSourceTitlesForQuery(userQuery) : [];

  const fallback: AgentContext = {
    client: { id: clientId, name: 'Client', plan: 'free' },
    client_memory: [],
    pinned_article: null,
    query_time_window: queryTimeWindow.label,
    query_time_window_start: queryTimeWindow.startIso,
    latest_timestamp_used: null,
    watchlist: [],
    recent_alerts: [],
    top_articles: [],
    entity_registry_matches: [],
    entity_confidence_signals: [],
    relevant_historical_articles: [],
    recent_narratives: [],
    proxy_risk_candidates: [],
    older_context: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
    article_context_label: 'latest available articles',
    context_window_date: new Date().toISOString().split('T')[0],
    context_window_date_sast: sastCalendarDate(),
    user_query: userQuery ?? null,
    is_document_grounded_query: isDocumentGroundedQuery,
    manifesto_source_titles: manifestoSourceTitles,
    has_knowledge_base_evidence: false,
    knowledge_chunks: [],
    pmg_records: [],
  };

  try {
    const supabase = _supabase ?? createServiceClient();
    if (!supabase) return fallback;

    // Stage clock starts before the initial batch so nothing in context
    // building is outside the measurement.
    const stageStart = Date.now();
    let stageMark = stageStart;
    const stageMs: Record<string, number> = {};
    const mark = (name: string): void => {
      const now = Date.now();
      stageMs[name] = now - stageMark;
      stageMark = now;
    };

    const [clientRes, watchlistRes, memoryRes, statsRes, alertRulesRes] = await Promise.allSettled([
      supabase.from('clients').select('id, name, plan').eq('id', clientId).single(),
      supabase.from('client_watchlist').select('entity_id, entities(id, name)').eq('client_id', clientId).limit(20),
      supabase
        .from('client_memory')
        .select('memory_key, memory_value')
        .eq('client_id', clientId)
        .order('updated_at', { ascending: false })
        .limit(50),
      supabase.from('articles').select('id', { count: 'exact', head: true }),
      supabase.from('alerts').select('id, entity_id, alert_name').eq('client_id', clientId),
    ]);

    const client = clientRes.status === 'fulfilled' ? clientRes.value.data : null;
    const watchlistRaw = (watchlistRes.status === 'fulfilled' ? watchlistRes.value.data || [] : []) as WatchlistRow[];
    const memoryRows = memoryRes.status === 'fulfilled' ? memoryRes.value.data || [] : [];
    const total = statsRes.status === 'fulfilled' ? statsRes.value.count || 0 : 0;
    const alertRules = (alertRulesRes.status === 'fulfilled' ? alertRulesRes.value.data || [] : []) as AlertRuleRow[];

    // Content-free stage timing. Durations only — no query text, no article
    // bodies, no memory, no credentials — so a slow stage can be located
    // without logging anything sensitive.
    mark('initial_read_batch_ms');

    const entity_registry_matches = await loadEntityRegistryMatches(supabase, userQuery);
    mark('entity_registry_ms');
    console.log('[agent/context] entity registry match count', { count: entity_registry_matches.length });

    // Extracted ONCE per agent query and consumed by three retrieval legs —
    // article relevance, knowledge_chunks and PMG. Moved above article
    // retrieval so the article leg can reuse it; still one provider call.
    // extractKeywords degrades to a simplified question internally, never throws.
    const retrievalQuery = userQuery ?? 'South Africa politics';
    const retrievalKeywords = await extractKeywords(retrievalQuery);
    mark('keyword_extraction_ms');

    /**
     * Supporting retrieval, started here and awaited later.
     *
     * Knowledge and parliamentary search depend ONLY on the extracted keywords,
     * which exist now. They do not depend on article retrieval, on historical
     * lookup, or on each other. Running them after those stages made the
     * request pay for all three in sequence — measured at 3.9s and 7.9s behind
     * 1.4s and 6.1s of unrelated work.
     *
     * Each leg owns its try/catch and resolves to a value, never rejects, so a
     * failure in one removes only its own evidence. Neither leg is dropped for
     * being unnecessary to a particular question; they are simply no longer
     * serialised behind work they do not need.
     *
     * These durations OVERLAP the stages that follow. The timing log labels
     * them as concurrent and never adds them into a sequential total.
     */
    const supportingStart = Date.now();
    let knowledgeMs = 0;
    let pmgMs = 0;

    const knowledgePromise: Promise<Array<{
      document_name: string; chunk_text: string; source_type?: string; section?: string;
    }>> = (async () => {
      const begun = Date.now();
      try {
        const kbLimit = isDocumentGroundedQuery
          ? manifestoSourceTitles.length > 1
            ? Math.min(18, Math.max(6, manifestoSourceTitles.length * 3))
            : 6
          : 10;
        const kbChunkLength = isDocumentGroundedQuery
          ? manifestoSourceTitles.length > 1
            ? 850
            : 1000
          : 1200;
        const kbResponse = await searchKnowledgeBaseHybrid(retrievalQuery, kbLimit, retrievalKeywords);
        const chunks = kbResponse.results.map((r) => ({
          document_name: r.source ? normalizeKnowledgeSourceTitle(r.source) : 'Knowledge base',
          source_type: r.source_type,
          section: r.section,
          chunk_text: r.content.slice(0, kbChunkLength),
        }));
        console.log('[agent/context] knowledge retrieval', {
          isDocumentGroundedQuery,
          hasKnowledgeBaseEvidence: chunks.length > 0,
          count: chunks.length,
          manifesto_sources: manifestoSourceTitles,
          sources: kbResponse.sources.map(normalizeKnowledgeSourceTitle),
          vector_used: kbResponse.vectorAttempted,
          keyword_fallback_used: kbResponse.keywordFallbackUsed,
          source_title_fallback_used: kbResponse.sourceTitleFallbackUsed,
        });
        return chunks;
      } catch (err) {
        console.error('[agent/context] knowledge retrieval failed', {
          message: err instanceof Error ? err.message : String(err),
        });
        return [];
      } finally {
        knowledgeMs = Date.now() - begun;
      }
    })();

    const pmgPromise: Promise<NonNullable<AgentContext['pmg_records']>> = (async () => {
      const begun = Date.now();
      try {
        const pmgResults = await searchPmgContent(retrievalQuery, 6, retrievalKeywords);
        return pmgResults.map((r) => ({
          document_name: (r.title || 'Untitled parliamentary record').slice(0, 200),
          chunk_text: r.body.slice(0, 1200),
          content_type: r.content_type,
          committee_name: r.committee_name,
          published_at: r.published_at,
          source_url: r.source_url,
          source_attribution: r.source_attribution,
        }));
      } catch (err) {
        console.error('[agent/context] pmg retrieval failed', {
          message: err instanceof Error ? err.message : String(err),
        });
        return [];
      } finally {
        pmgMs = Date.now() - begun;
      }
    })();

    // content and summary are selected so the ordinary evidence sections can
    // carry a bounded excerpt. Feed bodies are often a short teaser, so what
    // is stored is an excerpt, never a guaranteed full article.
    // province_tags is requested, not merely filtered on. The province filter is a
    // server-side overlap test, so the column was never returned and the assembled
    // context could not tell an article ABOUT the province from one that mentions
    // it once. Reading it back costs one column and makes that distinction possible.
    const articleFields = 'id, title, content, summary, source_name, platform, published_at, created_at, issue_categories, dominant_themes, entity_mentions, url, province_tags';
    const articleWindowStartIso = queryTimeWindow.label === 'latest' ? null : queryTimeWindow.startIso;

    // Phase A geo retrieval: if the query names a province, boost articles tagged
    // with that province to the top. province_tags coverage grows over time, so a
    // thin province result falls back to and is topped up from general articles.
    const detectedProvinces = tagProvinces(userQuery ?? '');
    const hasProvinceFilter = detectedProvinces.length > 0;
    const provinceOverlapValue = `{${detectedProvinces.join(',')}}`;

    const fetchRecentArticles = async (applyProvinceFilter: boolean): Promise<ArticleRow[]> => {
      let recentPublishedQuery = supabase
          .from('articles')
          .select(articleFields)
          .neq('platform', 'bluesky')
          .order('published_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .limit(50);
      let recentCreatedQuery = supabase
          .from('articles')
          .select(articleFields)
          .neq('platform', 'bluesky')
          .is('published_at', null)
          .order('created_at', { ascending: false })
          .limit(50);

      if (articleWindowStartIso) {
        recentPublishedQuery = recentPublishedQuery.gte('published_at', articleWindowStartIso);
        recentCreatedQuery = recentCreatedQuery.gte('created_at', articleWindowStartIso);
      }

      if (applyProvinceFilter) {
        recentPublishedQuery = recentPublishedQuery.filter('province_tags', 'ov', provinceOverlapValue);
        recentCreatedQuery = recentCreatedQuery.filter('province_tags', 'ov', provinceOverlapValue);
      }

      const [recentPublishedRes, recentCreatedRes] = await Promise.all([
        recentPublishedQuery,
        recentCreatedQuery,
      ]);

      return dedupeSortArticles([
        ...((recentPublishedRes.data ?? []) as ArticleRow[]),
        ...((recentCreatedRes.data ?? []) as ArticleRow[]),
      ], 50);
    };

    /**
     * Question-aware leg. Runs inside the SAME eligibility as the recency leg
     * — platform, time window and province filter — so it can only surface
     * articles the recency leg was already allowed to return, never widen the
     * corpus.
     *
     * Terms are ANDed, not ORed. A disjunction over a common term such as a
     * province name matches hundreds of rows and is then cut by the same
     * published_at ordering, which reproduces the very failure this fixes. A
     * conjunction of the terms assumed most selective by position (see
     * buildRelevanceTerms — this is a heuristic, nothing measures corpus
     * selectivity) is narrow enough that the
     * matching article survives its own limit.
     *
     * Tiers relax the conjunction only when it returns nothing, so the common
     * case is one query and the worst case is RELEVANCE_MAX_QUERIES. Every
     * tier matches each term against the title OR the body, which covers both
     * teaser-only sources and questions whose discriminating terms are split
     * across headline and body.
     */
    /**
     * Question-aware leg, bounded in queries and in time.
     *
     * Runs inside the SAME eligibility as the recency leg — platform, time
     * window and province filter — so it can only reorder what the recency leg
     * was already allowed to return, never widen the corpus.
     *
     * Terms are ANDed, not ORed. A disjunction over a common term such as a
     * province name matches hundreds of rows and is then cut by the same
     * published_at ordering, which reproduces the very failure this fixes.
     *
     * The ladder runs MOST selective first. A tier that returns exactly the row
     * cap was chosen by the limit rather than by relevance, so a tighter tier
     * must be tried BEFORE it — which is only possible if tighter tiers run
     * first. Saturation is reported, not hidden: when the tightest non-empty
     * tier is still saturated, this leg cannot rank inside the database and
     * says so.
     */
    const fetchRelevantArticles = async (
      terms: string[]
    ): Promise<{
      rows: ArticleRow[];
      saturated: boolean;
      queries: number;
      timedOut: boolean;
      /** Tiers whose query RETURNED an error. Distinct from a tier that
       *  succeeded with zero rows: one is a broken retrieval leg, the other is
       *  an honest "nothing matches", and collapsing them would let a failing
       *  database look like a corpus with no relevant articles. */
      errors: number;
    }> => {
      // Each term must appear in the title OR the body, and every term must
      // match: repeated or() clauses are ANDed. A question's discriminating
      // terms are routinely split across the two — a year in the headline, the
      // department in the body — and a single-column conjunction misses the
      // article entirely, then falls back to a looser tier that saturates on
      // recency. Terms are whitelisted to [a-z0-9] upstream, so building this
      // expression cannot carry filter syntax out of the question text.
      const ladder: string[][] = [];
      if (terms.length > 3) ladder.push(terms.slice(0, RELEVANCE_MAX_TERMS));
      if (terms.length >= 3) ladder.push(terms.slice(0, 3));
      ladder.push(terms.slice(0, 2));
      ladder.push(terms.slice(0, 1));

      const legDeadlineAt = Date.now() + RELEVANCE_TOTAL_TIMEOUT_MS;
      let queries = 0;
      let errors = 0;

      for (const tierTerms of ladder) {
        if (queries >= RELEVANCE_MAX_QUERIES) break;
        const remainingMs = legDeadlineAt - Date.now();
        if (remainingMs <= 0) return { rows: [], saturated: false, queries, timedOut: true, errors };

        // Abort, not Promise.race: postgrest-js hands the signal to fetch, so
        // the HTTP request is torn down rather than merely abandoned. That
        // stops this process waiting and releases the socket; it does NOT
        // guarantee PostgreSQL stops executing the statement already in
        // flight, which is the server's decision once the client disconnects.
        const budget = createBudgetSignal(Date.now() + Math.min(RELEVANCE_QUERY_TIMEOUT_MS, remainingMs));
        try {
          let query = supabase
            .from('articles')
            .select(articleFields)
            .neq('platform', 'bluesky')
            .order('published_at', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false })
            .limit(RELEVANCE_CANDIDATE_LIMIT);

          if (articleWindowStartIso) query = query.gte('published_at', articleWindowStartIso);
          if (hasProvinceFilter) query = query.filter('province_tags', 'ov', provinceOverlapValue);
          for (const term of tierTerms) {
            query = query.or(`title.ilike.*${term}*,content.ilike.*${term}*`);
          }

          const res = await withAbortSignal(query, budget.signal) as {
            data?: unknown; error?: { code?: unknown; message?: unknown } | null;
          };
          queries += 1;

          // PostgREST reports failure in `error` with `data: null`. Reading
          // `data ?? []` first would turn a broken query into "no matches",
          // silently degrading retrieval instead of falling back.
          if (res.error) {
            errors += 1;
            // Sanitised on purpose: a driver message can carry SQL text and row
            // values. Only a short, well-formed code is kept; never the message.
            const rawCode = res.error.code;
            const code = typeof rawCode === 'string' && /^\w{1,20}$/.test(rawCode)
              ? rawCode
              : 'unspecified';
            console.error('[agent/context] relevance query returned an error', {
              terms: tierTerms.length,
              code,
              tier_index: queries,
            });
            continue;
          }

          const rows = (res.data ?? []) as ArticleRow[];
          if (rows.length > 0) {
            return {
              rows: rankByTermOverlap(rows, terms).slice(0, RELEVANCE_KEEP),
              saturated: rows.length >= RELEVANCE_CANDIDATE_LIMIT,
              queries,
              timedOut: false,
              errors,
            };
          }
        } catch (err) {
          queries += 1;
          // A failed, aborted or never-settling tier costs this tier only. The
          // ladder continues while budget remains, and recency evidence is
          // never put at risk by this optimisation.
          console.error('[agent/context] relevance tier failed', {
            terms: tierTerms.length,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          budget.dispose();
        }
      }
      return { rows: [], saturated: false, queries, timedOut: false, errors };
    };

    const relevanceTerms = buildRelevanceTerms(retrievalKeywords, userQuery ?? '');
    let relevantArticles: ArticleRow[] = [];
    let relevanceSaturated = false;
    let relevanceQueries = 0;
    let relevanceTimedOut = false;
    let relevanceErrors = 0;
    if (relevanceTerms.length >= RELEVANCE_MIN_TERMS) {
      try {
        const outcome = await fetchRelevantArticles(relevanceTerms);
        relevantArticles = outcome.rows;
        relevanceSaturated = outcome.saturated;
        relevanceQueries = outcome.queries;
        relevanceTimedOut = outcome.timedOut;
        relevanceErrors = outcome.errors;
      } catch (err) {
        // A failed relevance leg must never cost the recency evidence.
        console.error('[agent/context] relevance article fetch failed',
          err instanceof Error ? err.message : String(err));
        relevantArticles = [];
      }
    }
    const relevantKeys = new Set(
      relevantArticles.map((a) => a.id ?? a.url ?? a.title ?? '').filter(Boolean)
    );

    let articleContextLabel = formatQueryWindowLabel(queryTimeWindow.label);
    let articles: ArticleRow[];

    if (hasProvinceFilter) {
      let provinceArticles: ArticleRow[] = [];
      try {
        provinceArticles = await fetchRecentArticles(true);
      } catch (err) {
        console.error('[agent/context] province-filtered article fetch failed', err instanceof Error ? err.message : String(err));
        provinceArticles = [];
      }

      if (provinceArticles.length < 5) {
        // Thin province coverage: keep province matches on top, fill the rest with general articles.
        const generalArticles = await fetchRecentArticles(false);
        const seen = new Set(provinceArticles.map((a) => a.id ?? a.url ?? a.title ?? ''));
        const filler = generalArticles.filter((a) => !seen.has(a.id ?? a.url ?? a.title ?? ''));
        articles = [...provinceArticles, ...filler].slice(0, 50);
      } else {
        articles = provinceArticles;
      }

      console.log('[agent/context] province filter applied', {
        provinces: detectedProvinces,
        province_article_count: provinceArticles.length,
        merged_count: articles.length,
      });
    } else {
      articles = await fetchRecentArticles(false);
    }

    if (queryTimeWindow.label === '48h' && articles.length < 10) {
      const fallbackRes = await supabase
        .from('articles')
        .select(articleFields)
        .neq('platform', 'bluesky')
        .order('published_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(50);
      if (!fallbackRes.error && fallbackRes.data) {
        articles = dedupeSortArticles(fallbackRes.data as ArticleRow[], 50);
        articleContextLabel = 'latest available articles';
      }
    }
    // Relevance first, recency after. Both legs obey the same eligibility, so
    // this reorders evidence — it never introduces an article the window and
    // province rules excluded.
    if (relevantArticles.length > 0) {
      articles = mergeRelevanceFirst(relevantArticles, articles, 50);
    }

    mark('article_retrieval_ms');
    console.log('[agent/context] recent article count', {
      count: articles.length,
      window: articleContextLabel,
      relevance_terms: relevanceTerms.length,
      relevance_matched: relevantArticles.length,
      relevance_queries: relevanceQueries,
      relevance_saturated: relevanceSaturated,
      relevance_timed_out: relevanceTimedOut,
      relevance_query_errors: relevanceErrors,
      relevance_in_context: articles.filter((a) => relevantKeys.has(a.id ?? a.url ?? a.title ?? '')).length,
    });

    let pinnedArticleRow: ArticleRow | null = null;
    let pinnedArticleUnavailable = false;
    const pinnedArticleId = options.pinnedArticleId?.trim();
    if (pinnedArticleId) {
      const { data: pinnedArticle, error: pinnedArticleError } = await supabase
        .from('articles')
        .select('id, title, source_name, platform, published_at, created_at, url, content, summary, entity_mentions, metadata')
        .eq('id', pinnedArticleId)
        .maybeSingle();

      if (pinnedArticleError) {
        pinnedArticleUnavailable = true;
        console.error('[agent/context] pinned article lookup failed', {
          message: pinnedArticleError.message,
        });
      } else if (pinnedArticle) {
        pinnedArticleRow = pinnedArticle as ArticleRow;
      } else {
        pinnedArticleUnavailable = true;
      }
    }

    const entityNameById = new Map<string, string>();
    const watchlistEntityIds: string[] = [];
    for (const row of watchlistRaw) {
      const entity = getRelatedEntity(row.entities);
      const entityId = entity?.id ?? row.entity_id ?? '';
      if (!entityId) continue;
      watchlistEntityIds.push(entityId);
      if (entity?.name) {
        entityNameById.set(entityId, entity.name);
      }
    }
    for (const entity of entity_registry_matches) {
      entityNameById.set(entity.id, entity.name);
    }

    const alertIds = alertRules
      .map((a) => a.id)
      .filter((id): id is string => Boolean(id));
    const alertNameById = new Map(alertRules
      .filter((a): a is AlertRuleRow & { id: string } => Boolean(a.id))
      .map((a) => [a.id, a.alert_name ?? null]));

    const loadAlertEvents = async (cutoffIso: string | null, limit: number): Promise<AlertEventRow[]> => {
      if (alertIds.length === 0) return [];
      let query = supabase
        .from('alert_events')
        .select('alert_id, entity_id, condition_type, actual_value, threshold_value, triggered_at')
        .in('alert_id', alertIds)
        .order('triggered_at', { ascending: false })
        .limit(limit);

      if (cutoffIso) {
        query = query.gte('triggered_at', cutoffIso);
      }

      const res = await query;
      return !res.error && res.data ? res.data as AlertEventRow[] : [];
    };

    const alertEvents = await loadAlertEvents(oneDayAgo, 20);
    const proxyAlertEvents = queryTimeWindow.label === '24h'
      ? alertEvents
      : await loadAlertEvents(queryTimeWindow.startIso, 30);
    console.log('[agent/context] recent alert count', { count: alertEvents.length });

    let narrativeQuery = supabase
      .from('narrative_shifts')
      .select('entity_id, detected_at, shift_type, magnitude, narrative_tag, source_count, sample_article_ids')
      .eq('is_active', true)
      .order('detected_at', { ascending: false })
      .limit(20);

    if (queryTimeWindow.startIso) {
      narrativeQuery = narrativeQuery.gte('detected_at', queryTimeWindow.startIso);
    }

    if (watchlistEntityIds.length > 0) {
      narrativeQuery = narrativeQuery.in('entity_id', watchlistEntityIds);
    }

    const narrativeRes = await narrativeQuery;
    const narrativeRows = (!narrativeRes.error && narrativeRes.data ? narrativeRes.data : []) as NarrativeRow[];
    console.log('[agent/context] recent narrative count', { count: narrativeRows.length });

    const extraEntityIds = new Set<string>();
    for (const rule of alertRules) if (rule.entity_id) extraEntityIds.add(rule.entity_id);
    for (const event of alertEvents) if (event.entity_id) extraEntityIds.add(event.entity_id);
    for (const event of proxyAlertEvents) if (event.entity_id) extraEntityIds.add(event.entity_id);
    for (const shift of narrativeRows) if (shift.entity_id) extraEntityIds.add(shift.entity_id);
    for (const entity of entity_registry_matches) extraEntityIds.add(entity.id);
    for (const article of articles) {
      for (const mention of getMentions(article.entity_mentions)) {
        if (mention.entity_id) extraEntityIds.add(mention.entity_id);
      }
    }
    if (pinnedArticleRow) {
      for (const mention of getMentions(pinnedArticleRow.entity_mentions)) {
        if (mention.entity_id) extraEntityIds.add(mention.entity_id);
      }
    }

    const missingEntityIds = [...extraEntityIds].filter((id) => !entityNameById.has(id));
    if (missingEntityIds.length > 0) {
      const { data: entities } = await supabase
        .from('entities')
        .select('id, name')
        .in('id', missingEntityIds);
      for (const entity of (entities ?? []) as Array<{ id: string; name: string | null }>) {
        if (entity.name) {
          entityNameById.set(entity.id, entity.name);
        }
      }
    }

    const pinned_article = pinnedArticleId
      ? buildPinnedArticleContext(pinnedArticleId, pinnedArticleUnavailable ? null : pinnedArticleRow, entityNameById)
      : null;

    const relevant_historical_articles = await loadRelevantHistoricalArticles(
      supabase,
      userQuery,
      entity_registry_matches,
      oneEightyDaysAgo,
      entityNameById
    );
    console.log('[agent/context] relevant historical article count', { count: relevant_historical_articles.length });

    const narrativesByEntity = new Map<string, string[]>();
    for (const shift of narrativeRows) {
      if (!shift.entity_id) continue;
      const label = shift.narrative_tag ?? shift.shift_type ?? 'narrative shift';
      const existing = narrativesByEntity.get(shift.entity_id) ?? [];
      narrativesByEntity.set(shift.entity_id, [...existing, label].slice(0, 5));
    }

    const watchlist: AgentWatchlistEntity[] = watchlistEntityIds.map((entityId) => ({
      entity_id: entityId,
      entity_name: entityNameById.get(entityId) ?? 'Unknown',
      weighted_score: 0,
      raw_score: 0,
      trend: 'stable' as const,
      active_narratives: narrativesByEntity.get(entityId) ?? [],
      top_sources: topSourcesForEntity(entityId, articles),
    }));

    const recent_alerts: AgentContext['recent_alerts'] = alertEvents.map((e) => ({
      alert_name: e.alert_id ? alertNameById.get(e.alert_id) ?? null : null,
      entity_name: e.entity_id ? entityNameById.get(e.entity_id) ?? 'Unknown' : 'Unknown',
      condition_type: e.condition_type ?? 'unknown',
      actual_value: e.actual_value ?? 0,
      threshold_value: e.threshold_value ?? 0,
      triggered_at: e.triggered_at ?? '',
    }));

    // Geographic applicability of a narrative shift is decided by the articles
    // the shift was computed from, not by who the entity is. A national party
    // has shifts every day; that says nothing about whether any of the coverage
    // driving one is reporting from the province the question named. Where the
    // sample articles cannot be read, applicability is NOT ESTABLISHED — never
    // assumed either way.
    // Measured separately and reported inside the existing stage rather than
    // as a new stage, so historical_and_signals_ms keeps the meaning it had in
    // the recorded baselines and the added cost is still visible.
    const localityStart = Date.now();
    const narrativeLocality = await classifyNarrativeLocality(
      supabase, narrativeRows, hasProvinceFilter ? detectedProvinces : []
    );
    const narrativeLocalityMs = Date.now() - localityStart;

    const recent_narratives: AgentContext['recent_narratives'] = narrativeRows.map((shift) => ({
      entity_name: shift.entity_id ? entityNameById.get(shift.entity_id) ?? 'Unknown' : 'Unknown',
      shift_type: shift.shift_type ?? 'unknown',
      magnitude: Number(shift.magnitude ?? 0),
      narrative_tag: shift.narrative_tag ?? null,
      source_count: shift.source_count ?? 0,
      detected_at: shift.detected_at ?? '',
      local_applicability: narrativeLocality.get(narrativeKey(shift)) ?? 'not_scoped',
    }));

    const proxy_risk_candidates = buildProxyRiskCandidates(
      articles,
      proxyAlertEvents,
      narrativeRows,
      entityNameById,
      alertNameById,
      queryTimeWindow,
      narrativeLocality,
      hasProvinceFilter ? detectedProvinces : []
    );
    mark('historical_and_signals_ms');
    console.log('[agent/context] proxy risk candidate count', { count: proxy_risk_candidates.length });

    const top_articles: AgentContext['top_articles'] = articles.map((a) => {
      const mentions = getMentions(a.entity_mentions);
      const entityNames = mentions
        .map((m) => {
          if (m.entity_id && entityNameById.has(m.entity_id)) return entityNameById.get(m.entity_id);
          return m.entity_name ?? m.name ?? null;
        })
        .filter(Boolean) as string[];
      const maxScore = mentions.length > 0
        ? Math.max(...mentions.map((m) => Math.abs(m.sentiment_score ?? 0)))
        : 0;

      // Relevance, geography and tier are all decided HERE, before the body is
      // cut, and the cut is made once from the stored body. A matched article is
      // never built from the 400-character string and then re-expanded: there is
      // nothing to expand, the discarded characters are gone. That is why the
      // cap is chosen at the single point where the source row is still in hand.
      //
      // The wider ceiling follows the TIER, not the lexical flag. Letting a
      // substring conjunction alone earn it gave a Johannesburg podcast 995
      // characters in a Western Cape question while the Cape Town sanitation
      // story it displaced kept 397.
      const questionRelevant = relevantKeys.has(a.id ?? a.url ?? a.title ?? '');
      const geoFocus = classifyGeoFocus(a, detectedProvinces);
      const overlapScore = scoreTermOverlap(a, relevanceTerms);
      const evidenceTier = classifyEvidenceTier({
        provinceScoped: hasProvinceFilter,
        geoFocus,
        questionRelevant,
        overlapScore,
      });
      const widerExcerpt = evidenceTier === 'local' || evidenceTier === 'relevant';
      const { excerpt, truncated, sourceChars } = buildArticleExcerpt(
        a,
        widerExcerpt ? RELEVANT_ARTICLE_EXCERPT_MAX_CHARS : ARTICLE_EXCERPT_MAX_CHARS
      );

      return {
        id: a.id ?? null,
        title: (a.title || '').slice(0, 100),
        source: (a.source_name || 'Unknown').slice(0, 50),
        source_type: 'article' as const,
        platform: a.platform ?? null,
        // published_at stays exactly as stored. A null here means the source
        // gave no publication date; created_at is our ingestion time and is
        // never substituted for it.
        published_at: a.published_at || null,
        created_at: a.created_at || null,
        category: getCategory(a),
        url: a.url ?? null,
        sentiment_score: isNaN(maxScore) ? 0 : maxScore,
        entity_names: entityNames,
        entity_mentions: getArticleMentionLabels(a, entityNameById),
        excerpt,
        excerpt_truncated: truncated,
        excerpt_source_chars: sourceChars,
        question_relevant: questionRelevant,
        geo_focus: geoFocus,
        relevance_score: overlapScore,
        evidence_tier: evidenceTier,
      };
    });

    const entity_confidence_signals = buildEntityConfidenceSignals(
      entity_registry_matches,
      articles,
      relevant_historical_articles,
      userQuery
    );

    const older_context: string[] = [];
    if (relevant_historical_articles.length > 0) {
      older_context.push('Relevant historical articles are a separate last-180-days fallback and must not be treated as current evidence.');
    }
    if (queryTimeWindow.label === '48h' && articleContextLabel === 'latest available articles') {
      older_context.push('Current article retrieval fell back to latest available articles because fewer than 10 articles were found in the default 48-hour window.');
    }

    // Started above, alongside the parliamentary leg; only the wait happens here.
    const knowledgeWaitStart = Date.now();
    const knowledge_chunks = await knowledgePromise;
    const knowledgeWaitMs = Date.now() - knowledgeWaitStart;
    console.log('[agent/context] knowledge chunk count', { count: knowledge_chunks.length });

    // PMG parliamentary records: additional context source alongside
    // knowledge_chunks and articles. source_attribution is CC BY 3.0 ZA
    // licensing metadata and must reach the model context.
    const pmgWaitStart = Date.now();
    const pmg_records = await pmgPromise;
    const pmgWaitMs = Date.now() - pmgWaitStart;

    console.log('[agent/context] context stage timings', {
      // SEQUENTIAL stages. These run one after another and may be added.
      initial_read_batch_ms: stageMs.initial_read_batch_ms,
      entity_registry_ms: stageMs.entity_registry_ms,
      keyword_extraction_ms: stageMs.keyword_extraction_ms,
      article_retrieval_ms: stageMs.article_retrieval_ms,
      historical_and_signals_ms: stageMs.historical_and_signals_ms,
      // Contained WITHIN historical_and_signals_ms above, not additional to it.
      narrative_locality_ms: narrativeLocalityMs,
      // CONCURRENT with the two stages above and with each other. These are
      // durations, not slices of the timeline, and must NOT be summed into a
      // sequential total.
      concurrent_knowledge_ms: knowledgeMs,
      concurrent_pmg_ms: pmgMs,
      // Time actually spent blocked at the await points — what the overlap did
      // not already absorb.
      knowledge_wait_ms: knowledgeWaitMs,
      pmg_wait_ms: pmgWaitMs,
      supporting_span_ms: Date.now() - supportingStart,
      // Wall clock for the whole of context building. Not the sum of the above.
      context_elapsed_ms: Date.now() - stageStart,
    });
    console.log('[agent/context] pmg record count', { count: pmg_records.length });

    const articlesLast24h = articles.filter((a) => {
      const time = getArticleTime(a);
      return time ? Date.parse(time) >= Date.parse(oneDayAgo) : false;
    }).length;
    const latestTimestampUsed = getLatestTimestamp([
      ...articles.map(getArticleTime),
      ...alertEvents.map((event) => event.triggered_at),
      ...narrativeRows.map((shift) => shift.detected_at),
      ...proxy_risk_candidates.map((candidate) => candidate.timestamp),
    ]);

    return {
      client: { id: clientId, name: client?.name || 'Client', plan: client?.plan || 'free' },
      client_memory: (memoryRows as Array<{ memory_key: string; memory_value: string }>),
      pinned_article,
      query_time_window: queryTimeWindow.label,
      query_time_window_start: queryTimeWindow.startIso,
      latest_timestamp_used: latestTimestampUsed,
      watchlist,
      recent_alerts,
      top_articles,
      entity_registry_matches,
      entity_confidence_signals,
      relevant_historical_articles,
      recent_narratives,
      proxy_risk_candidates,
      older_context,
      pipeline_stats: { total_articles: total, articles_last_24h: articlesLast24h, active_feeds: 0 },
      article_context_label: articleContextLabel,
      context_window_date: new Date().toISOString().split('T')[0],
      context_window_date_sast: sastCalendarDate(),
      user_query: userQuery ?? null,
      is_document_grounded_query: isDocumentGroundedQuery,
      manifesto_source_titles: manifestoSourceTitles,
      has_knowledge_base_evidence: knowledge_chunks.length > 0,
      knowledge_chunks,
      pmg_records,
    };
  } catch (err) {
    console.error('[agent-context] buildAgentContext failed completely, using fallback:', err);
    return fallback;
  }
}
