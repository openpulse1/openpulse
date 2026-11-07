import { hasWholeSourceRows } from '@/lib/knowledge/provenance';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { getManifestoSourceTitlesForQuery, hasKnowledgeQueryMatch, isDocumentKnowledgeQuery, normalizeKnowledgeSourceTitle, searchKnowledgeBaseHybrid, searchPmgContent, selectKnowledgeResultExcerpt } from '@/lib/knowledge/search';
import { extractKeywords } from '@/lib/knowledge/extract-keywords';
import { rerankPassages, type RerankPassage } from '@/lib/ai/rerank-bedrock';
import { admitShadowRerank } from '@/lib/ai/rerank-shadow-admission';
import { FULL_KNOWLEDGE_CHUNK_COUNT, MAX_FULL_KNOWLEDGE_CHUNK_CHARS } from '@/lib/knowledge/delivery-limits';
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
  /** Earlier turns, oldest first, in the order the model receives them. Used
   *  ONLY to work out what a referential message points at so that thing can be
   *  searched for — see resolveReferenceContext. Never rendered, never
   *  evidence, and never a source of any restriction decision. */
  conversation?: ReadonlyArray<{ role: string; content: string }>;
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

/** Longest stretch of a stored field read when scoring it against a question.
 *  Scoring used to scan whole bodies with includes(); tokenising is also linear,
 *  but a bound keeps a pathological row from costing more than any real one. */
const RELEVANCE_SCAN_CHARS = 20_000;

/** The stored text an article is scored on. */
type ScoredText = Pick<ArticleRow, 'title' | 'content' | 'summary'>;

/** Lowercase word tokens: every run of [a-z0-9]. "KwaZulu-Natal" is two words,
 *  "Council's" is "council" and "s". */
function wordTokens(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  return value.slice(0, RELEVANCE_SCAN_CHARS).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Lexical overlap between a question's terms and an article, on the same
 * title-weighted basis the relevance ladder already ranks by. Exposed as a
 * SCORE rather than the ladder's binary flag: the flag says only that a
 * conjunction of substrings matched somewhere, which is true of a biosphere
 * reserve for "local government issues", and a binary signal cannot express
 * that one article matched three terms in its headline and another matched one
 * in its footer.
 *
 * A term matches the START of a word, not any substring. includes() scored
 * "natal" inside "antenatal", "cape" inside "landscape" and "issues" inside
 * "tissues", so a question naming KwaZulu-Natal credited maternity reporting
 * with provincial relevance. Matching at the word start still admits the
 * inflections the old match relied on — "government" finds "governments",
 * "municipal" finds "municipality" — and rejects the fragments.
 */
export function scoreTermOverlap(
  article: ScoredText,
  terms: string[]
): number {
  if (terms.length === 0) return 0;
  const title = new Set(wordTokens(article.title));
  const body = new Set([...wordTokens(article.content), ...wordTokens(article.summary)]);
  const startsAWord = (words: Set<string>, term: string) => {
    for (const word of words) if (word.startsWith(term)) return true;
    return false;
  };
  let score = 0;
  for (const term of terms) {
    if (startsAWord(title, term)) score += 2;
    if (startsAWord(body, term)) score += 1;
  }
  return score;
}

/**
 * Whether a question explicitly asks about local government.
 *
 * Deliberately narrow. The words that name the subject — "local government",
 * "municipal", "service delivery", "councillor", "mayor" — have to be in the
 * question itself. "Government" alone is any sphere, "local" alone is any
 * place, and a bare "council" names the National Council of Provinces as
 * readily as a city council, so none of those is enough. A broad or national
 * question never reaches the municipal ranking below.
 */
export function asksAboutLocalGovernment(question: string): boolean {
  const text = ` ${(question ?? '').slice(0, 2_000).toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  return / local government /.test(text)
    || / municipal[a-z]* /.test(text)
    || / service delivery /.test(text)
    || / councill?ors? /.test(text)
    || / mayor(s|al)? /.test(text);
}

/**
 * How municipal reporting is actually written. A question asks about "local
 * government issues"; the reporting says a council approved a plan, a ward
 * councillor spoke, a mayoral committee published a decision. None of those
 * words is in the question, so term overlap alone scored a council's housing
 * decision at zero while a blood-donation appeal scored six on the province's
 * name repeated in its headline and first sentence.
 *
 * A short, fixed list — the institutions and duties that make a story
 * municipal — and not a topic taxonomy: water, housing and roads are also
 * provincial and national subjects, so they are not cues. Each entry is a word
 * sequence; `prefix` lets the LAST word match at a word start. Families count
 * once per field, so "council" five times is still one family. Place names are
 * deliberately absent: a municipality's name is also a place, and a place
 * mention must not earn municipal authority.
 */
const MUNICIPAL_CUES: ReadonlyArray<{ family: string; words: readonly string[]; prefix?: boolean }> = [
  { family: 'municipality', words: ['municipal'], prefix: true },
  // A metro is a municipality by its institutional name; "Metro FM" is a
  // broadcaster and is excluded below.
  { family: 'municipality', words: ['metro'], prefix: true },
  { family: 'council', words: ['council'] },
  { family: 'council', words: ['councils'] },
  { family: 'councillor', words: ['councillor'], prefix: true },
  { family: 'mayor', words: ['mayor'], prefix: true },
  { family: 'ward', words: ['ward', 'committee'], prefix: true },
  { family: 'service delivery', words: ['service', 'delivery'] },
  { family: 'utilities', words: ['utilities'] },
  { family: 'local government', words: ['local', 'government'] },
  { family: 'institution', words: ['salga'] },
  { family: 'institution', words: ['cogta'] },
];

/** Councils that are not municipal, identified by the word before "council".
 *  Kept short: it only has to stop national and statutory bodies reading as a
 *  city council. */
const NON_MUNICIPAL_COUNCIL_QUALIFIERS = new Set([
  'national', 'security', 'rights', 'research', 'student', 'representative', 'medical', 'practice',
]);

/** "City of <Name>": the institutional form of a metropolitan municipality
 *  acting as itself. Read on the raw text, because the capital letter is the
 *  signal — "a city of contrasts" is prose, "the City of Cape Town" is an
 *  institution. The place name after it earns nothing on its own. */
const CITY_OF_INSTITUTION = /\bCity of [A-Z]/;

/** Most a single article can earn from municipal cues. */
const MUNICIPAL_SIGNAL_CAP = 6;

type MunicipalCue = (typeof MUNICIPAL_CUES)[number];

/** Whether `cue` starts at tokens[i]. Only the cue's last word may match at a
 *  word start, and only when the cue allows it. */
function cueStartsAt(tokens: string[], i: number, cue: MunicipalCue): boolean {
  return cue.words.every((wanted, k) => {
    const token = tokens[i + k];
    if (token === undefined) return false;
    const isLast = k === cue.words.length - 1;
    return token === wanted || (isLast && Boolean(cue.prefix) && token.startsWith(wanted));
  });
}

/** A council named for a national or statutory body, not a municipality. */
function isNonMunicipalCouncil(tokens: string[], i: number): boolean {
  return NON_MUNICIPAL_COUNCIL_QUALIFIERS.has(tokens[i - 1] ?? '')
    || (tokens[i + 1] === 'of' && tokens[i + 2] === 'provinces')
    || tokens[i + 1] === 'for';
}

/** Whether a cue found at tokens[i] is the municipal sense of the word. */
function cueIsMunicipal(tokens: string[], i: number, cue: MunicipalCue): boolean {
  if (cue.family === 'council') return !isNonMunicipalCouncil(tokens, i);
  // Metrorail is a national rail operator; Metro FM a broadcaster.
  if (cue.words[0] === 'metro') return tokens[i] !== 'metrorail' && tokens[i + 1] !== 'fm';
  return true;
}

function municipalFamilies(tokens: string[]): Set<string> {
  const found = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    // "ward 26": a ward identified by number is municipal by construction.
    if (tokens[i] === 'ward' && /^\d{1,3}$/.test(tokens[i + 1] ?? '')) found.add('ward');
    for (const cue of MUNICIPAL_CUES) {
      if (found.has(cue.family) || !cueStartsAt(tokens, i, cue)) continue;
      if (cueIsMunicipal(tokens, i, cue)) found.add(cue.family);
    }
  }
  return found;
}

/**
 * Municipal reporting signal for one article: two per cue family in the title,
 * one per family in the body, capped. Bounded by MUNICIPAL_SIGNAL_CAP and by
 * RELEVANCE_SCAN_CHARS per field.
 *
 * It says what an article is ABOUT, never WHERE. Locality stays with
 * classifyGeoFocus, and classifyEvidenceTier still refuses local authority to
 * an article whose lead is about somewhere else, however municipal it reads.
 */
export function scoreMunicipalSignal(article: ScoredText): number {
  const inTitle = municipalFamilies(wordTokens(article.title));
  const inBody = municipalFamilies([...wordTokens(article.content), ...wordTokens(article.summary)]);
  const cityOf = (value: unknown) => typeof value === 'string' && CITY_OF_INSTITUTION.test(value.slice(0, RELEVANCE_SCAN_CHARS));
  if (cityOf(article.title)) inTitle.add('municipality');
  if (cityOf(article.content) || cityOf(article.summary)) inBody.add('municipality');
  return Math.min(MUNICIPAL_SIGNAL_CAP, inTitle.size * 2 + inBody.size);
}

/** Words a local-government question is asked WITH rather than ABOUT: the
 *  generic reporting vocabulary of a question. They stay retrieval terms; they
 *  just carry no specificity. Kept as short as the relevance stopwords, for the
 *  same reason: over-filtering silently removes a real subject word. */
const QUESTION_FRAME_WORDS = new Set([
  'issues', 'issue', 'reported', 'reporting', 'reports', 'report', 'today', 'latest',
  'news', 'happening', 'saying', 'says', 'developments', 'update', 'updates',
]);

/** The words that make a question a local-government question at all. */
const LOCAL_GOVERNMENT_INTENT_WORD = /^(local|government|municipal[a-z]*|service|delivery|councill?ors?|mayor(s|al)?)$/;

/**
 * The terms that say what a local-government question is ABOUT, as distinct
 * from what it asks for. "What local government issues are being reported in
 * the Western Cape today?" is about nothing in particular: every term is the
 * intent vocabulary, the province, or a reporting word. "What are councillors
 * saying about the Mbombela water crisis?" is about Mbombela, water and the
 * crisis. Province words are taken from the provinces the question resolved
 * to, so a question that names a town still treats its province as framing.
 */
export function specificQuestionTerms(terms: string[], provinces: string[], municipalIntent = true): string[] {
  if (!municipalIntent) return [];
  const provinceWords = new Set(provinces.flatMap((p) => p.split('_')));
  return terms.filter((t) => !QUESTION_FRAME_WORDS.has(t) && !LOCAL_GOVERNMENT_INTENT_WORD.test(t) && !provinceWords.has(t));
}

/**
 * The question-relevance rank used for ordering evidence.
 *
 * For a question that is not about local government this IS the term overlap,
 * unchanged. For one that is, three keys, in order:
 *
 *   1. SPECIFICITY — overlap on the question's own subject terms. A report
 *      about the subject the question named outranks any amount of municipal
 *      wording about something else: the generic budgets of three other
 *      councils buried the one report on the water crisis actually asked about.
 *   2. MUNICIPAL — the municipal cue signal, graded by cue family. A gate
 *      (any cue at all) was measured against it on the frozen Gauteng pool
 *      and delivered two municipal passages where the graded count delivered
 *      four; within the municipal band, how institutionally a story is written
 *      is the better tie-break the evidence offers.
 *   3. OVERLAP — the ordinary term overlap, within each of the above.
 *
 * The weighting is lexicographic, not a blend: no amount of a province's name
 * repeated in a headline can outrank a council decision on a generic
 * provincial question, which is the ordering that first failed, and on a
 * generic question specificity is zero for every article, so keys 2 and 3
 * decide exactly as before.
 */
export function scoreQuestionRelevance(
  article: ScoredText,
  terms: string[],
  municipalIntent: boolean,
  specificTerms: string[] = [],
): number {
  // The largest overlap a capped term list can produce: two for the title and
  // one for the body, per term.
  const maxOverlap = RELEVANCE_MAX_TERMS * 3;
  const overlap = Math.min(scoreTermOverlap(article, terms), maxOverlap);
  if (!municipalIntent) return overlap;
  const municipal = scoreMunicipalSignal(article);
  const specificity = Math.min(scoreTermOverlap(article, specificTerms), maxOverlap);
  return specificity * (MUNICIPAL_SIGNAL_CAP + 1) * (maxOverlap + 1) + municipal * (maxOverlap + 1) + overlap;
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
/** Database patterns for the municipal tier. Substrings, because that is what
 *  the index-free ilike leg can express; every returned row is confirmed on
 *  word boundaries by scoreMunicipalSignal before it counts. "Ward" is absent on
 *  purpose — as a substring it finds "towards" and "award". */
const MUNICIPAL_RETRIEVAL_PATTERNS = ['municipal', 'council', 'mayor', 'service delivery', 'local government'] as const;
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

/**
 * THE FOUR SETS BELOW ANSWER ONE QUESTION EACH, AND NOT EACH OTHER'S.
 *
 * Deciding that a word cannot BE a subject is a different job from deciding
 * that a message REFERS BACKWARD, and conflating them is how "What is a point
 * of order?" and "What is the First Amendment?" came to be searched for with
 * whatever conversation preceded them. "Point" is discountable as a subject and
 * is still an ordinary noun; "first" is discountable and is still part of a
 * named thing. Neither is evidence of anything on its own.
 *
 * Evidence is a CONSTRUCTION, assembled in refersBackward: a word that stands
 * in for something already said, or a placeholder SELECTED from what was said —
 * "the first issue", "that point", "the topic you mentioned". The implication
 * runs one way only, which is why NON_SUBJECT_WORDS is derived from these and
 * never the reverse: everything that points is a non-subject; a non-subject is
 * not thereby a pointer.
 */

/** Nouns that stand in for a subject instead of naming one. NOT evidence alone:
 *  "a point of order" and "an issue of trust" name their own subjects. */
const REFERENCE_PLACEHOLDERS = new Set([
  'detail', 'details', 'issue', 'issues', 'item', 'items', 'one', 'ones',
  'point', 'points', 'question', 'questions', 'story', 'stories', 'thing',
  'things', 'topic', 'topics',
]);

/** Words that SELECT one of several things already named — ordinals,
 *  demonstratives, positions in a list. NOT evidence alone: "the First
 *  Amendment" and "the fourth estate" are named things, not selections from an
 *  earlier turn. They become evidence in front of a placeholder, or used as a
 *  noun with the noun left out ("what about the first?"). */
const REFERENCE_SELECTORS = new Set([
  'above', 'again', 'another', 'both', 'earlier', 'else', 'fifth', 'first',
  'former', 'fourth', 'last', 'latter', 'mentioned', 'more', 'next', 'other',
  'others', 'previous', 'same', 'second', 'that', 'these', 'third', 'this',
  'those',
]);

/** Function words that can only stand in for something already said. These ARE
 *  evidence on their own: no reading of "it", "them" or "that" names a subject
 *  a retrieval leg could search for. */
const REFERENCE_ANAPHORA = new Set([
  'he', 'her', 'hers', 'him', 'his', 'it', 'its', 'she', 'that', 'their',
  'theirs', 'them', 'these', 'they', 'this', 'those',
]);

/** Having-been-said verbs, which turn a bare placeholder into a reference:
 *  "the point you mentioned", "the issue we discussed". */
const REFERENCE_MENTION_VERBS = new Set([
  'asked', 'discussed', 'made', 'mentioned', 'noted', 'raised', 'said',
]);
/** How far after a placeholder such a verb may sit and still attach to it. */
const REFERENCE_MENTION_WINDOW = 3;

/**
 * Words that cannot be a searchable subject, so they are discounted when
 * counting what a message names and dropped from relevance-ladder terms.
 *
 * Derived from the sets above plus a few that point at nothing and name
 * nothing. Being in here says NOTHING about whether a reference exists — that
 * is refersBackward's job, and only constructions satisfy it.
 */
const NON_SUBJECT_WORDS = new Set([
  ...REFERENCE_PLACEHOLDERS, ...REFERENCE_SELECTORS, ...REFERENCE_ANAPHORA,
  'anything', 'before', 'elsewhere', 'further', 'once',
]);

/** How much of the recent conversation a referential message may be searched
 *  with. Bounded because this text reaches keyword extraction and the knowledge
 *  base's embedding leg, both of which cost time and money per request. */
const REFERENCE_CONTEXT_TURNS = 4;
const REFERENCE_CONTEXT_MAX_CHARS = 600;

/** The sanitisation buildRelevanceTerms applies, without its six-term cap, so a
 *  long message cannot hide its subject behind words that name nothing.
 *  `discount` is a word the caller has already established is doing something
 *  other than naming — a position beyond the fifth, which no set above holds. */
function countsAsOwnSubject(question: string, discount?: string): number {
  const seen = new Set<string>();
  for (const raw of question.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < RELEVANCE_MIN_TERM_CHARS) continue;
    if (RELEVANCE_STOPWORDS.has(raw)) continue;
    if (NON_SUBJECT_WORDS.has(raw)) continue;
    if (raw === discount) continue;
    seen.add(raw);
  }
  return seen.size;
}

/**
 * Whether the message contains a CONSTRUCTION that points at something already
 * said. This is the positive evidence a reference exists.
 *
 * Membership in a word list is not that evidence. Every discountable word is
 * also ordinary English: "a point of order" is a named thing whose head noun is
 * a placeholder, "the First Amendment" is a named thing whose modifier is an
 * ordinal, and both were being sent to retrieval with the previous conversation
 * in front of them. So a placeholder counts only when something SELECTS it —
 * "the first issue", "that point" — or when a having-been-said verb attaches to
 * it — "the topic you mentioned". A selector counts only when it stands where
 * its noun would be, with nothing after it: "what about the first?".
 *
 * Anaphora is the one standalone case, because it is the one class of word with
 * no reading that names anything: "that", "it", "them".
 *
 * Length is not filtered here. "it" and "he" are below RELEVANCE_MIN_TERM_CHARS
 * and are still the clearest evidence a message has of pointing backward.
 */
function refersBackward(question: string): boolean {
  const words = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (REFERENCE_ANAPHORA.has(word)) return true;
    if (REFERENCE_SELECTORS.has(word) && i === words.length - 1) return true;
    if (!REFERENCE_PLACEHOLDERS.has(word)) continue;
    if (i > 0 && REFERENCE_SELECTORS.has(words[i - 1]!)) return true;
    if (words.slice(i + 1, i + 1 + REFERENCE_MENTION_WINDOW).some((w) => REFERENCE_MENTION_VERBS.has(w))) return true;
  }
  return false;
}

/**
 * Positions an ordinal reference can select, by the word that names them.
 *
 * Deliberately short. "last", "latter", "former" and "the other one" are
 * positional too, but each is relative to a list whose length must be known
 * with certainty before it means anything, and a miscount retrieves a
 * confidently wrong subject instead of failing visibly. They are not resolved;
 * see UNRESOLVED_POSITION_WORDS for what happens instead.
 */
const REFERENCE_ORDINAL_POSITIONS = new Map<string, number>([
  ['first', 0], ['second', 1], ['third', 2], ['fourth', 3], ['fifth', 4],
]);

/**
 * Which position the message asks for, or null if it asks for none or for more
 * than one. "Is the first issue worse than the second?" names two, and choosing
 * between them would be inventing the subject rather than resolving it.
 */
function requestedOrdinalPosition(question: string): number | null {
  let found: number | null = null;
  for (const word of question.toLowerCase().split(/[^a-z0-9]+/)) {
    const position = REFERENCE_ORDINAL_POSITIONS.get(word);
    if (position === undefined) continue;
    if (found !== null && found !== position) return null;
    found = position;
  }
  return found;
}

/**
 * Words that ask for ONE item of a list and that selection does not resolve:
 * the relative positions above, and the sixth to tenth, which are past what an
 * enumeration is read for. The sixth to tenth are in no reference set, so
 * "What more about the sixth issue?" used to be searched for as those words,
 * while "that sixth issue" passed the gate on "that" and was searched for with
 * the whole conversation. Both now reach the same decision.
 */
const UNRESOLVED_POSITION_WORDS = new Set([
  'eighth', 'former', 'last', 'latter', 'ninth', 'other', 'seventh', 'sixth', 'tenth',
]);

/** Placeholders that name exactly one thing. "The last issues" asks for several
 *  and is not a selection of one. */
const SINGULAR_PLACEHOLDERS = new Set([
  'detail', 'issue', 'item', 'one', 'point', 'question', 'story', 'thing', 'topic',
]);

/** Prepositions that make a bare ordinal a date: "on the sixth", "by the fifth". */
const DATE_PREPOSITIONS = new Set(['at', 'by', 'from', 'on', 'since', 'till', 'until']);

/**
 * The position words the message uses to SELECT one item, in the two
 * constructions that do that: in front of a singular placeholder — "the second
 * issue", "the other one" — or standing for its noun at the very end — "what
 * about the latter?".
 *
 * A position word anywhere else is not a selection. "The First Amendment",
 * "the seventh parliament", "last week", "the former president", "at first" and
 * "on the sixth" all use one, and none of them asks for an item of a list.
 */
function selectedPositions(question: string): string[] {
  const words = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const selected = new Set<string>();
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (!REFERENCE_ORDINAL_POSITIONS.has(word) && !UNRESOLVED_POSITION_WORDS.has(word)) continue;
    const beforePlaceholder = SINGULAR_PLACEHOLDERS.has(words[i + 1] ?? '');
    const standsForNoun = i === words.length - 1 && words[i - 1] === 'the'
      && !DATE_PREPOSITIONS.has(words[i - 2] ?? '');
    if (beforePlaceholder || standsForNoun) selected.add(word);
  }
  return [...selected];
}

/** Placeholders that name several things: "both issues", "the first and second points". */
const PLURAL_PLACEHOLDERS = new Set([
  'details', 'issues', 'items', 'ones', 'points', 'questions', 'stories', 'things', 'topics',
]);

/** Words a run of positions is joined with: "the first and the second". */
const POSITION_JOINERS = new Set(['and', 'or', 'the']);

const isPositionWord = (word: string) => REFERENCE_ORDINAL_POSITIONS.has(word) || UNRESOLVED_POSITION_WORDS.has(word);

/** "both issues", "both of them", "what about both?" */
function asksForBoth(words: string[]): boolean {
  return words.some((word, i) => word === 'both'
    && (i === words.length - 1 || words[i + 1] === 'of' || PLURAL_PLACEHOLDERS.has(words[i + 1]!)));
}

/**
 * The positions in a run beginning at `start` — "first and the second",
 * "first, second and third" — when the run ends the message or is followed by
 * the thing it counts; otherwise none.
 */
function positionRunAt(words: string[], start: number): string[] {
  const run: string[] = [];
  let end = start;
  while (end < words.length && (isPositionWord(words[end]!) || (run.length > 0 && POSITION_JOINERS.has(words[end]!)))) {
    if (isPositionWord(words[end]!)) run.push(words[end]!);
    end += 1;
  }
  const closes = end === words.length
    || PLURAL_PLACEHOLDERS.has(words[end]!) || SINGULAR_PLACEHOLDERS.has(words[end]!);
  return run.length >= 2 && closes ? run : [];
}

/**
 * The positions a message asks for TOGETHER, or null when it asks for fewer
 * than two.
 *
 * Three constructions do that: two single selections — "is the first issue
 * worse than the second issue?"; a run of positions — "the first and the
 * second", "the first and second issues"; and "both", which means the whole
 * list only when that list has exactly two items. A run is one request, so
 * "the former and the latter" is two positions asked for together, not "the
 * latter" asked for alone, and "the first and the second" is not "the second".
 */
function positionsRequestedTogether(question: string): { words: string[]; both: boolean } | null {
  const words = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const requested = new Set(selectedPositions(question));
  words.forEach((word, i) => {
    if (isPositionWord(word)) for (const position of positionRunAt(words, i)) requested.add(position);
  });
  const both = asksForBoth(words);
  return requested.size >= 2 || both ? { words: [...requested], both } : null;
}

/**
 * The one position the message asks for, with its index when selection can
 * resolve it and null when it cannot, or null when the message is not asking
 * for exactly one position at all.
 *
 * Positions asked for together — a comparison, "both" — are a request about
 * each of them, and are never narrowed to one or answered by asking for one.
 * A message that names subjects of its own is answered from them: the same
 * subject gate as every other reference, discounting only the position word,
 * which for the sixth to tenth no set above already discounts.
 */
function singlePositionRequest(question: string): { word: string; position: number | null } | null {
  if (positionsRequestedTogether(question)) return null;
  const selected = selectedPositions(question);
  if (selected.length !== 1) return null;
  const word = selected[0]!;
  if (countsAsOwnSubject(question, word) >= RELEVANCE_MIN_TERMS) return null;
  return { word, position: REFERENCE_ORDINAL_POSITIONS.get(word) ?? null };
}

/** The words a clause can open with before the marker itself. */
const CLAUSE_LEAD_WORDS = new Set(['a', 'an', 'and', 'but', 'the']);
/** More leading words than any clause lead has. Bounding the walk keeps this
 *  linear in the turn's length: conversation text is attacker-supplied, and a
 *  backtracking scan over it is a denial of service, not a slow function. */
const CLAUSE_LEAD_MAX_WORDS = 4;
const isBlank = (c: string | undefined) => c === ' ' || c === '\t';
const isLetter = (c: string | undefined) => c !== undefined && c.toLowerCase() !== c.toUpperCase();

/** Walks back over a clause lead — "the", "And the" — to where it begins. */
function clauseLeadStart(text: string, index: number): number {
  let end = index;
  for (let peeled = 0; peeled < CLAUSE_LEAD_MAX_WORDS; peeled += 1) {
    let wordEnd = end;
    while (wordEnd > 0 && isBlank(text[wordEnd - 1])) wordEnd -= 1;
    let wordStart = wordEnd;
    while (wordStart > 0 && isLetter(text[wordStart - 1])) wordStart -= 1;
    if (wordStart === wordEnd) return end;
    if (!CLAUSE_LEAD_WORDS.has(text.slice(wordStart, wordEnd).toLowerCase())) return end;
    while (wordStart > 0 && isBlank(text[wordStart - 1])) wordStart -= 1;
    end = wordStart;
  }
  return end;
}

/**
 * Where the clause containing the marker at `index` opens, or null if the
 * marker sits inside a clause rather than opening one.
 *
 * This is the whole difference between a list and a coincidence. "The second
 * issue is the rail delays" opens a clause; "repairs enter a second month" does
 * not, and splitting there would cut one subject in half and hand back its tail
 * as if it were the next item. The clause lead is peeled off first so "And the
 * second..." still reads as opening a clause — and the returned index is where
 * that lead starts, so the previous item ends before it instead of trailing a
 * bare "The" borrowed from the item after it.
 */
function clauseOpensAt(text: string, index: number): number | null {
  const opensAt = clauseLeadStart(text, index);
  let boundary = opensAt;
  while (boundary > 0 && isBlank(text[boundary - 1])) boundary -= 1;
  if (boundary === 0) return opensAt;
  return '\n.;:!?•-'.includes(text[boundary - 1]!) ? opensAt : null;
}

/** A list runs 0, 1, 2 in order. Markers that skip, repeat or start in the
 *  middle are prose that happens to contain them, not an enumeration. */
function isSequential(marks: ReadonlyArray<{ position: number }>): boolean {
  return marks.length >= 2 && marks.every((mark, index) => mark.position === index);
}

/** Items an answer marked with ordinals: "The first issue is X. The second is Y." */
function byOrdinalMarkers(text: string): string[] {
  const marks: Array<{ opens: number; body: number; position: number }> = [];
  for (const match of text.matchAll(/\b(first|second|third|fourth|fifth)\b/gi)) {
    const opens = match.index === undefined ? null : clauseOpensAt(text, match.index);
    if (opens === null) continue;
    marks.push({ opens, body: match.index!, position: REFERENCE_ORDINAL_POSITIONS.get(match[1]!.toLowerCase())! });
  }
  if (!isSequential(marks)) return [];
  return marks.map((mark, i) => text.slice(mark.body, marks[i + 1]?.opens ?? text.length).trim());
}

/** Items an answer numbered: "1. X  2. Y" or "1) X  2) Y". */
function byNumberedMarkers(text: string): string[] {
  const marks: Array<{ opens: number; body: number; position: number }> = [];
  // Two digits at most: a bounded repetition cannot backtrack over a long run
  // of digits, and no list this selects from has a hundredth item.
  for (const match of text.matchAll(/(\d{1,2})[.)][ \t]+/g)) {
    const opens = match.index === undefined ? null : clauseOpensAt(text, match.index);
    if (opens === null) continue;
    marks.push({ opens, body: match.index! + match[0].length, position: Number(match[1]) - 1 });
  }
  if (!isSequential(marks)) return [];
  return marks.map((mark, i) => text.slice(mark.body, marks[i + 1]?.opens ?? text.length).trim());
}

/** Items an answer bulleted, one per line — separated clearly, numbered not at all. */
function byBulletLines(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split('\n')) {
    // The trailing trim is done in code: "(.*\S)[ \t]*$" is the shape that
    // backtracks quadratically on a line of spaces.
    const item = /^[ \t]*[-•*][ \t]+(\S.*)$/.exec(line)?.[1].trimEnd();
    if (item) items.push(item);
  }
  return items.length >= 2 ? items : [];
}

/**
 * The subjects an earlier turn enumerated, in list order, or [] when it did not
 * enumerate anything clearly enough to be split.
 *
 * Only structural boundaries count. Sentence breaks deliberately do not: one
 * subject is routinely described across two sentences, so splitting on them
 * would manufacture a second issue nobody offered and then retrieve for it.
 * Prose without markers is ambiguous, and ambiguity is handled by not selecting.
 */
function enumeratedSubjects(text: string): string[] {
  for (const strategy of [byOrdinalMarkers, byNumberedMarkers, byBulletLines]) {
    const subjects = strategy(text).filter(Boolean);
    if (subjects.length >= 2) return subjects;
  }
  return [];
}

/**
 * The one subject an ordinal reference points at, or '' when nothing supports
 * the selection, with the length of the list it was chosen from — 0 when no
 * turn enumerated anything.
 *
 * The most recent enumerating turn is the one a reference points at, so the
 * scan stops at it. If the requested position is past the end of THAT list the
 * reference is out of range, and reaching further back for an older list long
 * enough to satisfy it would retrieve about a subject the reader never had in
 * mind.
 */
function selectOrdinalSubject(
  position: number,
  conversation: ReadonlyArray<{ role: string; content: string }>,
): { subject: string; listLength: number } {
  const subjects = mostRecentEnumeration(conversation);
  return { subject: (subjects[position] ?? '').slice(0, REFERENCE_CONTEXT_MAX_CHARS), listLength: subjects.length };
}

/** The items of the most recent turn in the window that enumerated anything,
 *  or [] when none did. */
function mostRecentEnumeration(conversation: ReadonlyArray<{ role: string; content: string }>): string[] {
  for (const message of conversation.slice(-REFERENCE_CONTEXT_TURNS).reverse()) {
    const text = (message.content ?? '').trim();
    if (!text) continue;
    const subjects = enumeratedSubjects(text);
    if (subjects.length < 2) continue;
    return subjects;
  }
  return [];
}

/**
 * Subjects searched for together, bounded to the ONE reference allowance with
 * their separators, and sharing it: each gets an equal part of what the
 * shorter ones leave. Cut as a single string, a long first item would spend
 * the whole allowance and the second would never be searched for.
 */
function shareReferenceAllowance(subjects: string[]): string[] {
  const kept = subjects.map(() => '');
  let remaining = REFERENCE_CONTEXT_MAX_CHARS - (subjects.length - 1);
  const shortestFirst = subjects.map((_, i) => i)
    .sort((a, b) => subjects[a]!.length - subjects[b]!.length || a - b);
  shortestFirst.forEach((index, done) => {
    kept[index] = subjects[index]!.slice(0, Math.floor(remaining / (subjects.length - done)));
    remaining -= kept[index]!.length;
  });
  return kept;
}

/** Why a request for one position could not be resolved. */
export type PositionUnresolvedReason =
  | 'unsupported_position'
  | 'no_enumeration'
  | 'out_of_range'
  | 'history_unavailable';

/**
 * What a message refers to. Decided once, by resolveReference, so the route's
 * decision to clarify and retrieval's choice of what to search for are the
 * same decision and cannot drift apart.
 */
export type ReferenceResolution =
  | { kind: 'self_contained' }
  | { kind: 'follow_up'; context: string }
  | { kind: 'position_resolved'; context: string }
  /** Several listed subjects asked for together, each searched for on its own. */
  | { kind: 'positions_resolved'; subjects: string[]; context: string }
  | { kind: 'position_unresolved'; reason: PositionUnresolvedReason };

const SELF_CONTAINED: ReferenceResolution = { kind: 'self_contained' };

/** The text a resolution is searched with: '' when nothing was resolved. */
function searchTextFor(resolution: ReferenceResolution): string {
  return 'context' in resolution ? resolution.context : '';
}

/**
 * Positions asked for together, against the most recent list: each listed
 * subject, or null when they cannot ALL be identified from it — one that is
 * not first to fifth, one past the end of the list, "both" of anything but a
 * two-item list, or no list at all. Null keeps the whole slice: every subject
 * stays in the search text, and none is chosen for the user.
 */
function resolvePositions(
  request: { words: string[]; both: boolean },
  conversation: ReadonlyArray<{ role: string; content: string }>,
): ReferenceResolution | null {
  if (request.words.some((word) => !REFERENCE_ORDINAL_POSITIONS.has(word))) return null;
  const items = mostRecentEnumeration(conversation);
  let positions = request.words.map((word) => REFERENCE_ORDINAL_POSITIONS.get(word)!).sort((a, b) => a - b);
  if (positions.length < 2) positions = request.both && items.length === 2 ? [0, 1] : [];
  if (positions.length < 2 || positions.some((position) => position >= items.length)) return null;
  const subjects = shareReferenceAllowance(positions.map((position) => items[position]!));
  return { kind: 'positions_resolved', subjects, context: subjects.join(' ') };
}

/** The bounded whole-conversation slice, newest turn first. */
function recentConversationSlice(conversation: ReadonlyArray<{ role: string; content: string }>): string {
  const parts: string[] = [];
  let remaining = REFERENCE_CONTEXT_MAX_CHARS;
  for (const message of conversation.slice(-REFERENCE_CONTEXT_TURNS).reverse()) {
    // Every turn after the first also costs the space it is joined with. The
    // allowance is on the string this returns, so the separators are spent out
    // of it too — charging only the slices let four turns return 603 characters.
    const separator = parts.length > 0 ? 1 : 0;
    if (remaining - separator <= 0) break;
    const text = (message.content ?? '').trim();
    if (!text) continue;
    const kept = text.slice(0, remaining - separator);
    parts.push(kept);
    remaining -= kept.length + separator;
  }
  return parts.join(' ');
}

/**
 * One requested position, against the conversation it was asked in.
 *
 * With no conversation at all there is nothing to have selected from, and the
 * question alone is searched, as before: nothing from another subject can
 * reach retrieval that way. A conversation that could not be READ is different
 * — the user is plainly pointing at one — and is reported as such rather than
 * answered as if the session were new.
 */
function resolvePosition(
  position: number | null,
  conversation: ReadonlyArray<{ role: string; content: string }>,
  historyUnavailable: boolean,
): ReferenceResolution {
  if (conversation.length === 0) {
    return historyUnavailable ? { kind: 'position_unresolved', reason: 'history_unavailable' } : SELF_CONTAINED;
  }
  if (position === null) return { kind: 'position_unresolved', reason: 'unsupported_position' };
  const { subject, listLength } = selectOrdinalSubject(position, conversation);
  if (subject) return { kind: 'position_resolved', context: subject };
  return { kind: 'position_unresolved', reason: listLength === 0 ? 'no_enumeration' : 'out_of_range' };
}

/**
 * What a message refers to, and the recent conversation it must be searched
 * with.
 *
 * "What more about the first issue?" names nothing that can be retrieved. The
 * earlier turns are what say the first issue was the Soweto water repairs, and
 * they reached the answer model while no retrieval leg ever saw them — so the
 * request carried a reference the model could resolve and no passage that could
 * answer it.
 *
 * TWO things must both be true, and neither alone is enough. The message must
 * point backward as refersBackward defines it — a construction, not a word from
 * a list — AND it must carry fewer than RELEVANCE_MIN_TERMS subjects of its own
 * once words that cannot be a subject are discounted. Requiring only the second
 * treats every short question as a reference: "What is inflation?" names one
 * subject, is entirely searchable, and was being searched for with whatever
 * unrelated conversation happened to precede it. Reading the discount list as
 * evidence does the same thing to "What is a point of order?" and "What is the
 * First Amendment?". A self-contained question of any length returns '' here and
 * retrieves exactly as it did before.
 *
 * A SUPPORTED ORDINAL selects one subject instead. "The second issue" is
 * resolved to the second item of the turn that enumerated them, so it retrieves
 * that subject rather than a slice holding every subject, where the relevance
 * ladder's positional heuristic returned the first one for both ordinals and
 * the second issue's passage was never delivered at all.
 *
 * A POSITION THAT CANNOT BE RESOLVED is reported, not searched for. A request
 * for one item — "the last issue", the third of two, "the second issue" of an
 * answer that listed nothing — used to fall through to the whole slice, where
 * the same heuristic delivered the first subject whichever was asked for, and
 * where it happened to be the right one that looked like success.
 *
 * POSITIONS ASKED FOR TOGETHER — "is the first issue worse than the second?",
 * "both issues" — resolve to each listed subject, and each is searched for on
 * its own; see fetchRelevantArticlesForSubjects. Searched for as one slice,
 * the first subject's terms led every tier and the second was never found.
 * When they cannot all be identified they keep the slice, and "tell me more
 * about that" keeps it too: none of these is narrowed to one choice.
 *
 * An earlier ANSWER is included, because that is usually what a reference points
 * at. That cannot make the answer evidence: this text is used to CHOOSE stored
 * records and is never rendered into the request. A wrong earlier answer can
 * therefore only cost this request its retrieval, never supply it a fact.
 */
export function resolveReference(
  question: string | undefined,
  conversation: ReadonlyArray<{ role: string; content: string }> = [],
  options: { historyUnavailable?: boolean } = {},
): ReferenceResolution {
  if (!question?.trim()) return SELF_CONTAINED;
  const single = singlePositionRequest(question);
  if (single) return resolvePosition(single.position, conversation, options.historyUnavailable === true);

  if (conversation.length === 0) return SELF_CONTAINED;
  if (!refersBackward(question)) return SELF_CONTAINED;
  if (countsAsOwnSubject(question) >= RELEVANCE_MIN_TERMS) return SELF_CONTAINED;

  // Both gates above still decide whether the conversation is consulted at all,
  // so a named subject built out of an ordinal — "the First Amendment" — never
  // reaches this and never selects anything.
  const together = positionsRequestedTogether(question);
  if (together) {
    return resolvePositions(together, conversation)
      ?? { kind: 'follow_up', context: recentConversationSlice(conversation) };
  }

  // Not a request for one position or for several — "at first", say — and G's
  // selection and the slice apply exactly as before.
  const position = requestedOrdinalPosition(question);
  if (position !== null) {
    const { subject } = selectOrdinalSubject(position, conversation);
    if (subject) return { kind: 'position_resolved', context: subject };
  }
  return { kind: 'follow_up', context: recentConversationSlice(conversation) };
}

/**
 * The text a referential message is searched with, or ''.
 *
 * An unresolved position gets '': the route answers it with a clarification
 * before retrieval runs, and were it ever to reach here, the question alone
 * names nothing that another subject could be retrieved for.
 */
export function resolveReferenceContext(
  question: string | undefined,
  conversation?: ReadonlyArray<{ role: string; content: string }>,
): string {
  return searchTextFor(resolveReference(question, conversation));
}

/**
 * True when the message asks for exactly one position — the only kind of
 * message resolveReference can report unresolved. Decided from the words
 * alone, so the route knows before reading any history whether it may have to
 * ask instead of answering.
 */
export function asksForOnePosition(question: string): boolean {
  return Boolean(question.trim()) && singlePositionRequest(question) !== null;
}

/**
 * The fixed reply to a position that cannot be resolved.
 *
 * It never repeats the earlier list. That text is untrusted — browser history
 * is caller-supplied and an earlier answer can be wrong — and quoting it back
 * would present it as fact in the one reply that retrieved nothing to check it.
 */
export function positionClarification(reason: PositionUnresolvedReason, historyUnavailable: boolean): string {
  if (historyUnavailable || reason === 'history_unavailable') {
    return "I couldn't load our earlier conversation, so I can't tell which one you mean. "
      + "Please name it, and I'll look up the right information.";
  }
  if (reason === 'out_of_range') {
    return "That position isn't in the most recent list in our conversation. "
      + "Please name the one you mean, and I'll look up the right information.";
  }
  return "I can't tell which one you mean from our conversation. "
    + "Please name it, and I'll look up the right information.";
}

/**
 * Drops words that cannot be a subject from text about to become SEARCH TERMS.
 *
 * Applied ONLY once a reference has been resolved. Those words are what made
 * the message unsearchable, and the turn that resolves it normally repeats them
 * — "The first issue is the Soweto water repairs" — where, leading the term
 * list, they would be ANDed into every tier of the ladder and match nothing.
 * The unstripped text still goes to the knowledge base, whose vector leg reads
 * sentences rather than conjunctions of terms.
 */
function withoutNonSubjectWords(text: string): string {
  return text
    .toLowerCase()
    .split(/([^a-z0-9]+)/)
    .map((part) => (NON_SUBJECT_WORDS.has(part) ? ' ' : part))
    .join('');
}

/** Deterministic relevance order: higher question relevance first, then newer,
 *  then by id so equal rows never reorder between runs. Title matches count
 *  double because a headline term is a stronger signal than one body mention. */
function rankByQuestionRelevance(rows: ArticleRow[], terms: string[], municipalIntent: boolean, specificTerms: string[]): ArticleRow[] {
  return rows
    .map((row) => ({
      row,
      // The same score the evidence is later ordered by, so the leg does not
      // keep twelve rows on one rule and hand them to a pipeline using another.
      score: scoreQuestionRelevance(row, terms, municipalIntent, specificTerms),
      at: getArticleTimeMs(row),
      id: row.id ?? row.url ?? '',
    }))
    .sort((a, b) => (b.score - a.score) || (b.at - a.at) || a.id.localeCompare(b.id))
    .map((x) => x.row);
}

type RelevanceTier = { terms: string[] } | { municipal: true };

/**
 * The relevance leg's tiers, most selective first.
 *
 * A local-government question is answered by reporting that says "council",
 * "municipality" or "mayor" — words the question does not contain, so no
 * conjunction of its terms can find that reporting past the recency cap. One
 * tier asks for them directly. It runs FIRST, takes one of the
 * RELEVANCE_MAX_QUERIES slots, and obeys the same platform, window, province
 * filter, row limit and deadlines as every other tier.
 */
function buildRelevanceLadder(
  terms: string[], municipalIntent: boolean, handedOver: string[] = [],
): RelevanceTier[] {
  const ladder: RelevanceTier[] = [];
  if (municipalIntent) ladder.push({ municipal: true });
  if (terms.length > 3) ladder.push({ terms: terms.slice(0, RELEVANCE_MAX_TERMS) });
  if (terms.length >= 3) ladder.push({ terms: terms.slice(0, 3) });
  const nameQuery: RelevanceTier = { terms: terms.slice(0, 2) };
  // The phrase the question handed over to. A prefix relaxes by dropping the
  // LAST terms, which is where the words that identify the subject sit once a
  // request describes it before naming it: "the latest report ON THE Soweto
  // water repairs" relaxed to `latest report` and returned fourteen Alexandra
  // reports, none of them about Soweto.
  //
  // WHICH OF THE TWO RUNS FIRST IS DECIDED BY THE PREFIX, NOT BY A FIXED
  // POSITION. A two-term prefix that still carries the first word of the named
  // phrase is still asking about that name — "the Report on the World funding"
  // relaxes to `report world`, which is how the stored "Report on the World"
  // is found — so it runs first. Where the prefix has dropped even that word,
  // it has left the subject behind and the named phrase is asked for first.
  // Both orders stay inside the unchanged query cap.
  const phrase = handedOver.length >= RELEVANCE_MIN_TERMS
    && ![...ladder, nameQuery].some((tier) => 'terms' in tier && sameTerms(tier.terms, handedOver))
    ? [{ terms: handedOver.slice(0, RELEVANCE_MAX_TERMS) }]
    : [];
  const prefixKeepsTheName = handedOver.length > 0 && nameQuery.terms.includes(handedOver[0] ?? '');
  ladder.push(...(prefixKeepsTheName ? [nameQuery, ...phrase] : [...phrase, nameQuery]));
  ladder.push({ terms: terms.slice(0, 1) });
  return ladder;
}

const sameTerms = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * The terms of the phrase the question HANDS OVER TO, or none when it hands
 * over to nothing.
 *
 * A request can describe what it wants before naming its subject — "the latest
 * report on THE Soweto water repairs", "what is happening with THE ...". The
 * leading-frame rules already remove an opening that demonstrably frames; what
 * they deliberately keep is a word that could name something ("latest",
 * "report"). Those kept words then lead every prefix tier, and the prefix that
 * finally matches can be the one that has dropped the subject entirely.
 *
 * The question marks the handover itself: a topic introducer followed by a
 * determiner or possessive — the same marker `openingRecipient` reads in "any
 * news for us ABOUT THE ...". Only that marker counts. "between the mayor and
 * the premier" and "did the Gauteng Education Department receive" are framing
 * words in front of determiners too, and neither hands a request's topic over;
 * reading them would search for part of a subject the earlier packages
 * deliberately keep whole. The LAST such handover starts the phrase, so
 * "Tell me about the latest report on the Soweto water repairs" hands over at
 * "on the", not at "about the". Nothing is removed from the request's terms —
 * this only supplies one more thing to ask for.
 *
 * It reads the question as asked. The phrase begins AFTER the handover, so no
 * word the leading-frame rules removed can return through it, and a handover
 * inside an opening those rules remove still names the subject: "What is
 * happening ABOUT THE Soweto water repairs?" with keywords that match nothing
 * reaches the Soweto record here, where reading only the trimmed text reached
 * six Alexandra passages instead.
 *
 * Where the question hands over to nothing — no determiner after the framing,
 * as in "the latest report on Soweto water repairs" — this returns no terms
 * and the ladder is exactly as it was.
 */
function handedOverPhraseTerms(question: string): string[] {
  const words = question.split(/\s+/).filter(Boolean);
  const plain = words.map((word) => word.toLowerCase().replace(/[^a-z0-9]/g, ''));
  let start = -1;
  for (let at = 0; at < plain.length - 1; at += 1) {
    if (INTRODUCES_A_TOPIC.has(plain[at] ?? '') && PHRASE_OPENERS.has(plain[at + 1] ?? '')) start = at + 2;
  }
  if (start < 0 || start >= words.length) return [];
  return buildRelevanceTerms(words.slice(start).join(' '), '');
}

/** The or() expressions for one tier; repeated or() clauses are ANDed. The
 *  municipal tier is ONE disjunction, so it is one query. Its substring
 *  patterns over-match ("council" finds "National Council of Provinces"), so
 *  its rows are confirmed on words before they count as matches. */
function relevanceTierFilters(tier: RelevanceTier): string[] {
  if ('municipal' in tier) {
    return [MUNICIPAL_RETRIEVAL_PATTERNS
      .flatMap((pattern) => [`title.ilike.*${pattern}*`, `content.ilike.*${pattern}*`])
      .join(',')];
  }
  return tier.terms.map((term) => `title.ilike.*${term}*,content.ilike.*${term}*`);
}

/** Sanitised on purpose: a driver message can carry SQL text and row values.
 *  Only a short, well-formed code is kept; never the message. */
function sanitizeRelevanceErrorCode(rawCode: unknown): string {
  return typeof rawCode === 'string' && /^\w{1,20}$/.test(rawCode) ? rawCode : 'unspecified';
}

/**
 * The relevance leg's kept rows when a local-government question ran BOTH the
 * municipal tier and the term ladder.
 *
 * The municipal tier used to end the leg on its first rows, so the question's
 * own terms were never searched: "what are councillors saying about the
 * Mbombela water crisis" retrieved three unrelated council budgets and left
 * the water-crisis report, which names no council, behind the recency cap.
 * The two share RELEVANCE_KEEP: up to half go to rows matching the question's
 * terms, any slot one side cannot fill goes to the other, and the kept set is
 * ordered by question relevance. With only one side present this is exactly
 * the previous top-RELEVANCE_KEEP.
 */
function combineRelevanceRows(
  municipal: ArticleRow[], term: ArticleRow[], terms: string[], municipalIntent: boolean, specificTerms: string[],
): ArticleRow[] {
  const key = (r: ArticleRow) => r.id ?? r.url ?? r.title ?? '';
  const rankedTerm = rankByQuestionRelevance(term, terms, municipalIntent, specificTerms);
  const rankedMunicipal = rankByQuestionRelevance(municipal, terms, municipalIntent, specificTerms);
  const kept = new Map<string, ArticleRow>();
  for (const r of rankedTerm.slice(0, Math.ceil(RELEVANCE_KEEP / 2))) kept.set(key(r), r);
  for (const r of [...rankedMunicipal, ...rankedTerm]) {
    if (kept.size >= RELEVANCE_KEEP) break;
    if (!kept.has(key(r))) kept.set(key(r), r);
  }
  return rankByQuestionRelevance([...kept.values()], terms, municipalIntent, specificTerms);
}

/** One relevance query's outcome. Errors and failures are logged where they
 *  happen; the ladder only needs to know which it was. */
type RelevanceTierResult =
  | { kind: 'rows'; rows: ArticleRow[] }
  | { kind: 'error' }
  | { kind: 'failed' }
  | { kind: 'out_of_time' };

/**
 * A listed subject's tiers: its leading three terms, then two.
 *
 * A whole request gets a tier of every term first, so a tighter conjunction
 * is tried before a looser one saturates. A listed item often ends in the
 * source it was attributed to — "[Rail Monitor]" — which the article itself
 * does not say, so that tier would usually be empty and would spend a shared
 * query for nothing. Its leading terms are the subject.
 */
function subjectLadder(terms: string[]): RelevanceTier[] {
  if (terms.length < RELEVANCE_MIN_TERMS) return [];
  if (terms.length < 3) return [{ terms: terms.slice(0, 2) }];
  return [{ terms: terms.slice(0, 3) }, { terms: terms.slice(0, 2) }];
}

/**
 * Listed subjects' ladders, in turns: every subject's first tier, then the
 * next for any still unmatched, until the query cap or the deadline. A
 * subject stops at its first tier that returns rows, as a single ladder does.
 */
async function searchEachSubject(
  ladders: RelevanceTier[][],
  runTier: (tier: RelevanceTier, tierIndex: number) => Promise<RelevanceTierResult>,
): Promise<{ found: ArticleRow[][]; queries: number; errors: number; saturated: boolean; timedOut: boolean }> {
  const found: ArticleRow[][] = ladders.map(() => []);
  const depth = Math.max(0, ...ladders.map((ladder) => ladder.length));
  const turns = Array.from({ length: depth }, (_, level) => level)
    .flatMap((level) => ladders.map((ladder, subject) => ({ subject, tier: ladder[level] })));
  let queries = 0;
  let errors = 0;
  let saturated = false;
  let timedOut = false;
  for (const { subject, tier } of turns) {
    if (!tier || found[subject]!.length > 0) continue;
    if (queries >= RELEVANCE_MAX_QUERIES) break;
    const result = await runTier(tier, queries + 1);
    if (result.kind === 'out_of_time') {
      timedOut = true;
      break;
    }
    queries += 1;
    if (result.kind === 'error') errors += 1;
    if (result.kind !== 'rows') continue;
    found[subject] = result.rows;
    if (result.rows.length >= RELEVANCE_CANDIDATE_LIMIT) saturated = true;
  }
  return { found, queries, errors, saturated, timedOut };
}

/**
 * Each subject's rows, ranked by its own terms, taken in turns up to
 * RELEVANCE_KEEP, with each kept row's rank within its subject. Ranked
 * together by one list, the subject that list leads with would take every
 * slot. The kept rows are then ordered by the request-wide list; the ranks
 * are what later keeps each subject's best row in front of the others' second.
 */
function keepEachSubject(
  found: ArticleRow[][], subjectTerms: string[][], requestTerms: string[], municipalIntent: boolean, specificTerms: string[],
): { rows: ArticleRow[]; ranks: Map<string, number> } {
  const key = (r: ArticleRow) => r.id ?? r.url ?? r.title ?? '';
  const ranked = found.map((rows, subject) => rankByQuestionRelevance(rows, subjectTerms[subject]!, municipalIntent, specificTerms));
  const kept = new Map<string, ArticleRow>();
  const ranks = new Map<string, number>();
  const longest = Math.max(0, ...ranked.map((rows) => rows.length));
  for (let depth = 0; depth < longest && kept.size < RELEVANCE_KEEP; depth += 1) {
    for (const rows of ranked) {
      const row = rows[depth];
      if (!row || kept.size >= RELEVANCE_KEEP || kept.has(key(row))) continue;
      kept.set(key(row), row);
      ranks.set(key(row), depth);
    }
  }
  return { rows: rankByQuestionRelevance([...kept.values()], requestTerms, municipalIntent, specificTerms), ranks };
}

/** The article's rank within its listed subject, as a field to spread, or no
 *  field at all when the request listed no subjects together. */
function rankWithinSubject(ranks: Map<string, number>, a: ArticleRow): { reference_subject_rank?: number } {
  const rank = ranks.get(a.id ?? a.url ?? a.title ?? '');
  return rank === undefined ? {} : { reference_subject_rank: rank };
}

/** The relevance terms for a request that asked for no listed subjects
 *  together: from the resolved search text when a reference was resolved,
 *  and from the user's own words when not. */
function requestRelevanceTerms(
  referenceContext: string, keywords: string, retrievalQuery: string, userQuery: string | undefined,
): string[] {
  if (referenceContext) {
    return buildRelevanceTerms(withoutNonSubjectWords(keywords), withoutNonSubjectWords(retrievalQuery));
  }
  // The question is the authority on where its own subject begins. Extracted
  // keywords are read against it, so framing a model adds of its own — "latest
  // news ..." — cannot survive by leading the keyword string, and a word the
  // question uses to NAME its subject is never deleted from the keywords.
  const question = withoutLeadingFrame(userQuery ?? '');
  return buildRelevanceTerms(withoutLeadingFrame(keywords, wordsIn(question)), question);
}

/** Every distinct word of a text, for asking whether it contains one. */
function wordsIn(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
}

/**
 * Words that mark the comparison itself rather than either subject. A question
 * must contain one of these before any separator below is read as separating
 * subjects, and they are dropped from the subjects' own search terms.
 */
const COMPARISON_WORDS = new Set([
  'compare', 'compared', 'compares', 'comparing', 'comparison', 'comparisons',
  'differ', 'difference', 'differences', 'differs', 'versus', 'vs',
]);

/**
 * Words that ask for a RELATIONSHIP between the subjects rather than about
 * each of them. Passages about each subject separately are not evidence of a
 * relationship, so a question carrying one of these is searched differently
 * below. They are never part of a subject's own terms.
 */
const RELATIONSHIP_WORDS = new Set([
  'connect', 'connected', 'connection', 'connections', 'link', 'linked',
  'links', 'relate', 'related', 'relation', 'relations', 'relationship',
  'relationships',
]);

/**
 * Separators that can stand between two named subjects, most explicit first.
 * Only the FIRST group present is read, and if its split does not yield two
 * searchable subjects the question is left alone: falling through to a looser
 * separator is how "the Department of Water and Sanitation" becomes two
 * subjects that were never asked about.
 */
const SUBJECT_SEPARATORS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['versus', 'vs']),
  new Set(['with', 'against', 'than']),
  new Set(['and', 'or', 'to']),
];

/** With nothing saying the question compares or relates its subjects, only
 *  "and" and "or" may separate them: "with" and "to" join a phrase to its
 *  object far more often than they separate two subjects. */
const JOINING_SEPARATORS: ReadonlyArray<ReadonlySet<string>> = [new Set(['and', 'or'])];

/**
 * Words that frame a question rather than naming what it is about.
 *
 * A subject is the run of words beside the separator that frames nothing, so
 * "What is happening with the Soweto water repairs and ..." names "the Soweto
 * water repairs" and never "happening". This is what keeps a question's own
 * words out of the search terms: every tier of the relevance ladder is a
 * conjunction of the leading terms, and no article contains "happening",
 * "link" or "between", so one of them at the head of that list empties every
 * tier — for one named subject as surely as for two.
 *
 * Determiners, "of" and "and" are deliberately NOT here: they sit inside names
 * — "the Department of Water and Sanitation" — and cutting a subject at them
 * would search for half of it.
 */
const QUESTION_FRAME = new Set([
  ...COMPARISON_WORDS, ...RELATIONSHIP_WORDS,
  'about', 'above', 'across', 'affect', 'affected', 'affects', 'after', 'against',
  'along', 'among', 'are', 'around', 'at', 'be', 'because', 'been', 'before',
  'behind', 'being', 'below', 'between', 'beyond', 'by', 'can', 'cause', 'caused',
  'causes', 'could', 'did', 'do', 'does', 'during', 'for', 'from', 'give', 'going',
  'had', 'happen', 'happened', 'happening', 'happens', 'has', 'have', 'how', 'impact',
  'impacted', 'impacts', 'in', 'inside', 'into', 'is', 'know', 'latest', 'may',
  'might', 'must', 'near', 'news', 'on', 'onto', 'over', 'regarding', 'said', 'say',
  'says', 'shall', 'should', 'show', 'since', 'status', 'tell', 'think', 'through',
  'throughout', 'to', 'told', 'toward', 'towards', 'under', 'until', 'up', 'update',
  'updates', 'upon', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who',
  'whom', 'whose', 'why', 'will', 'with', 'within', 'without', 'would',
]);

/** Words that open a noun phrase, so what follows a separator begins a subject
 *  of its own rather than continuing the one before it. */
const PHRASE_OPENERS = new Set([
  'a', 'all', 'an', 'another', 'any', 'each', 'her', 'his', 'its', 'my', 'our',
  'that', 'the', 'their', 'these', 'this', 'those', 'your',
]);

const framesQuestion = (word: string | undefined) => word !== undefined && QUESTION_FRAME.has(word);

/**
 * Search text with the words that FRAME the question removed from the front.
 *
 * Every tier of the relevance ladder is a conjunction of the LEADING terms, and
 * the ladder relaxes by dropping trailing ones. A framing word at the head of
 * the list therefore sits in every tier and no article contains it: "What is
 * happening with the Soweto water repairs?" searched for `happening soweto
 * water repairs`, then `happening soweto water`, `happening soweto` and
 * `happening`, matched nothing at all, and delivered no passage about the
 * subject it named. "What more about the Soweto water repairs?" — the same
 * subject, framed with words the term builder already discards — delivered it
 * from the first tier. The keyword extractor does not protect against this: its
 * documented degraded path returns the whole question, and its model output is
 * free text that can lead with "latest news" just as easily.
 *
 * Only the LEADING run is removed, and only while the subject has not begun: a
 * framing word inside the subject's own phrase — "the Gautrain link", "the
 * Eskom impact" — is kept, because there it names part of what was asked
 * about. The determiners and possessives that open a phrase are passed over
 * with the frame rather than ending it, so "any news on ...", "the latest on
 * ..." and "another Soweto water outage" all reach the subject: no article
 * contains "another" either.
 *
 * A word can FRAME a question and also NAME a subject — "News Cafe Sandton",
 * "Impact Trust" — so membership in the set is not enough to delete one. Where
 * the question's own grammar shows the word beginning a subject rather than
 * framing it, it stays: see `namesTheSubject`. Deleting it is worse than
 * keeping it, because the query does not go empty, it goes BROAD — "News Cafe
 * Sandton closure" became `cafe sandton closure`, which every other Sandton
 * cafe satisfies, and the named record lost its place among the kept rows.
 *
 * `subjectWords` are the words of the question this text was derived from,
 * passed when the text is extracted keywords rather than the question itself:
 * a framing word the question never used cannot be part of its subject.
 *
 * If nothing frames the text, or removing the frame would leave too little to
 * search with, the text is used exactly as it was.
 */
function withoutLeadingFrame(text: string, subjectWords: Set<string> | null = null): string {
  const words = text.split(/\s+/).filter(Boolean);
  const plain = words.map((word) => word.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const start = leadingFrameEnd(plain, subjectWords);
  if (start === 0) return text;
  const framed = words.slice(start).join(' ');
  return buildRelevanceTerms(framed, '').length >= RELEVANCE_MIN_TERMS ? framed : text;
}

/**
 * Where the leading frame ends and the subject begins.
 *
 * POSITION DECIDES, AND THE WORD'S CLASS IS CONSULTED ONLY WHERE POSITION
 * LEAVES THE QUESTION OPEN. A word's membership in QUESTION_FRAME says what it
 * can be, never what it is doing here: "Beyond Zero" and "Think Tank" begin
 * with a preposition and a verb, and deleting those deleted the subject — not
 * emptying the query but BROADENING it, so the named record lost its place
 * among other subjects' records.
 *
 * In order:
 *  - A determiner or possessive is passed over — it is never a search term —
 *    and it marks that the subject's phrase has been OPENED.
 *  - Framing that hands the question on to a phrase of its own is framing
 *    wherever it sits: "with THE Soweto water repairs", "the latest ON THE
 *    Soweto water repairs", "the impact OF THE Gautrain link".
 *  - Once the subject's phrase has been opened, what follows belongs to the
 *    subject: "the Beyond Zero funding", "the think tank funding", "the latest
 *    Soweto water repairs".
 *  - Before any determiner, a text that OPENS with an interrogative or an
 *    auxiliary is a request construction — a name does not begin "What is" —
 *    and its framing is removed up to the first word that could head a name.
 *    That last test is the only place a word's class is used, and it is used
 *    to KEEP a word, never to delete one that position has already settled.
 *  - Anything else begins the subject.
 *
 * `subjectWords` are the words of the question this text was derived from,
 * passed when the text is extracted keywords rather than the question itself.
 * The question has already found its subject, so the keywords are read against
 * it: framing a model invented cannot survive by leading them, and a word the
 * question used to name its subject is never deleted from them.
 *
 * No list of organisation names is consulted, and none is maintained.
 */
function leadingFrameEnd(plain: string[], subjectWords: Set<string> | null): number {
  const request = OPENS_A_REQUEST.has(plain[0] ?? '');
  const recipient = openingRecipient(plain);
  let subjectOpened = false;
  let at = 0;
  while (at < plain.length) {
    const word = plain[at] ?? '';
    if (PHRASE_OPENERS.has(word)) {
      subjectOpened = true;
      at += 1;
      continue;
    }
    // Cross only the recipient identified in the complete opening.
    if (at === recipient) {
      at += 1;
      continue;
    }
    if (!framesQuestion(word)) break;
    if (!framesRatherThanNames(plain, at, { subjectWords, subjectOpened, request, recipient })) break;
    at += 1;
  }
  return at;
}

/**
 * The recipient in a complete leading request, or -1 when none is established.
 * Commands address it directly ("tell ME about THE ..."); an "any" question
 * names what is requested and addresses it with "for" ("any news FOR US about
 * THE ..."). The latter requires "about/on" followed by a determiner;
 * "Any News For Us Against the World" can be a title, not a topic handover.
 *
 * Read only these openings, once. A recipient-looking word inside a subject
 * is not enough: crossing "Us" in "the Us Against the World" exposes its
 * identifying word to deletion. Likewise "News For Us Africa" has no handover,
 * and a determiner before that title does not make it an addressed question.
 */
function openingRecipient(plain: string[]): number {
  const addressed = plain[0] === 'any' && plain[2] === 'for'
    && (plain[4] === 'about' || plain[4] === 'on') && PHRASE_OPENERS.has(plain[5] ?? '');
  const recipient = addressed ? 3 : 1;
  if (!addressed && !framesQuestion(plain[0])) return -1;
  if (!RECEIVES_A_COMMAND.has(plain[recipient] ?? '')) return -1;
  return handsOverToAPhrase(plain, recipient + 1) ? recipient : -1;
}

/** One framing word's verdict, in the order `leadingFrameEnd` documents:
 *  the question's own subject for keywords, then handing over, then the
 *  determiner that has already opened the subject, and only then the word's
 *  class — which can keep a word but never delete one. */
function framesRatherThanNames(
  plain: string[], at: number,
  ctx: { subjectWords: Set<string> | null; subjectOpened: boolean; request: boolean; recipient: number },
): boolean {
  const word = plain[at] ?? '';
  if (ctx.subjectWords) return !ctx.subjectWords.has(word);
  if (at < ctx.recipient) return true;
  if (handsOverToAPhrase(plain, at)) return true;
  if (ctx.subjectOpened) return false;
  return ctx.request && !FRAME_WORDS_THAT_NAME.has(word);
}

/**
 * Whether the framing run starting at `at` hands the question on to a phrase
 * of its own, rather than running into the subject itself.
 *
 * "of" and "and" are deliberately not framing words — they sit inside names,
 * "the Department of Water and Sanitation" — but "of the" and "and the" hand
 * over just as a determiner does: "the impact OF THE Gautrain link".
 *
 * A request's own recipient is read by `openingRecipient`, which calls this
 * for the framing behind it; this scan knows nothing about recipients.
 */
function handsOverToAPhrase(plain: string[], at: number): boolean {
  let end = at;
  while (end < plain.length && framesQuestion(plain[end])) end += 1;
  const next = plain[end];
  if (PHRASE_OPENERS.has(next ?? '')) return true;
  return (next === 'of' || next === 'and') && PHRASE_OPENERS.has(plain[end + 1] ?? '');
}

/** The words that introduce what a request is ABOUT, before the phrase that
 *  names it. `openingRecipient` reads the same two in an addressed opening. */
const INTRODUCES_A_TOPIC = new Set(['about', 'on']);

/** Who a command is addressed to. Never evidence on its own: read only as the
 *  middle of a construction `openingRecipient` recognises. */
const RECEIVES_A_COMMAND = new Set(['me', 'us']);

/**
 * The words that open a REQUEST rather than a subject: interrogatives and the
 * auxiliaries and modals that carry a question. A name can begin with a
 * preposition or a verb — "Beyond Zero", "Think Tank" — but not with "What
 * is", so this is what tells a request's own framing apart from a subject that
 * happens to be named with framing words.
 */
const OPENS_A_REQUEST = new Set([
  'am', 'are', 'be', 'been', 'being', 'can', 'could', 'did', 'do', 'does',
  'had', 'has', 'have', 'how', 'is', 'may', 'might', 'must', 'shall', 'should',
  'was', 'were', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose',
  'why', 'will', 'would',
]);

/**
 * The framing words that can also HEAD a subject's name, as a last resort
 * where position has settled nothing: a request opening that reaches the
 * subject with no determiner to mark it. Consulted only to KEEP such a word.
 *
 * This is a grammatical distinction, not a list of organisations: it says what
 * kind of word could be a subject, never which subjects exist.
 */
const FRAME_WORDS_THAT_NAME = new Set([
  'cause', 'causes', 'comparison', 'comparisons', 'connection', 'connections',
  'difference', 'differences', 'impact', 'impacts', 'latest', 'link', 'links',
  'news', 'relation', 'relations', 'relationship', 'relationships', 'status',
  'update', 'updates',
]);

/** A word that reads as part of a name rather than as a separator: "Water and
 *  Sanitation", "Trade and Industry" — capitalised on both sides. A separator
 *  at either end of the question separates nothing, and is skipped too. */
function joinsAName(words: string[], plain: string[], at: number): boolean {
  if (!(plain[at] === 'and' || plain[at] === 'or')) return false;
  const before = words[at - 1];
  const after = words[at + 1];
  if (before === undefined || after === undefined) return true;
  const capitalised = (word: string) => /^[("']*[A-Z]/.test(word);
  return capitalised(before) && capitalised(after);
}

/** The subject named before a separator: the framing words beside it are
 *  skipped, then the run that frames nothing is taken. */
function subjectBefore(words: string[], plain: string[], at: number): string {
  let end = at - 1;
  while (end >= 0 && framesQuestion(plain[end])) end -= 1;
  let start = end;
  while (start >= 0 && !framesQuestion(plain[start])) start -= 1;
  return words.slice(start + 1, end + 1).join(' ').trim();
}

/** The subject named after a separator, read the same way. */
function subjectAfter(words: string[], plain: string[], at: number): string {
  let start = at + 1;
  while (start < words.length && framesQuestion(plain[start])) start += 1;
  let end = start;
  while (end < words.length && !framesQuestion(plain[end])) end += 1;
  return words.slice(start, end).join(' ').trim();
}

/** Whether what follows the separator opens a phrase of its own. "and the
 *  Mabopane rail delays" does; "and sanitation crisis" continues the phrase it
 *  belongs to, and splitting there invents a subject nobody named. */
function opensOwnPhrase(words: string[], plain: string[], at: number): boolean {
  const next = words[at + 1];
  const plainNext = plain[at + 1];
  if (next === undefined || plainNext === undefined) return false;
  return PHRASE_OPENERS.has(plainNext) || /^[("']*[A-Z]/.test(next);
}

/**
 * Whether a side begins with a determiner or a possessive, which is what makes
 * it a subject in its own right.
 *
 * Required of BOTH sides when nothing in the question says it compares or
 * relates them. It is the difference between "the Soweto water repairs and the
 * Mabopane rail delays" and "2027 Grade 1 and Grade 8 places", where the "and"
 * belongs to one subject's own list and splitting there searches for two
 * things nobody asked about.
 */
function beginsOwnPhrase(subject: string): boolean {
  const first = subject.split(/\s+/)[0];
  if (first === undefined) return false;
  return PHRASE_OPENERS.has(first.toLowerCase().replace(/[^a-z0-9]/g, '')) || /['\u2019]s$/.test(first);
}

/**
 * The two subjects a question names beside a separator, and whether it asks
 * for a RELATIONSHIP between them, or null when it does not clearly name two.
 *
 * This reads the CURRENT question only. Searched as one term list, a question
 * naming two subjects puts one subject's words first, so the ladder stopped at
 * that subject and never searched for the other — and where a question word
 * led the list, "happening" or "link" sat in every tier and NEITHER subject
 * was found.
 *
 * Both sides must name at least RELEVANCE_MIN_TERMS searchable terms, must
 * differ, and the second must open a phrase of its own. Otherwise the question
 * is left exactly as it was: not every "and" separates subjects.
 */
function namedSubjectsInQuestion(question: string): { subjects: string[]; relationship: boolean } | null {
  const words = question.split(/\s+/).filter(Boolean);
  const plain = words.map((word) => word.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const relationship = plain.some((word) => RELATIONSHIP_WORDS.has(word));
  const comparison = plain.some((word) => COMPARISON_WORDS.has(word));

  for (const separators of comparison || relationship ? SUBJECT_SEPARATORS : JOINING_SEPARATORS) {
    const at = plain.findIndex((word, i) => separators.has(word) && !joinsAName(words, plain, i));
    if (at === -1) continue;
    const subjects = [subjectBefore(words, plain, at), subjectAfter(words, plain, at)];
    const terms = subjects.map((subject) => buildRelevanceTerms(withoutNonSubjectWords(subject), ''));
    const searchable = terms.every((list) => list.length >= RELEVANCE_MIN_TERMS);
    const distinct = terms[0]!.join(' ') !== terms[1]!.join(' ');
    // A question that says it is comparing or relating its subjects has said
    // so; one that does not has to show two phrases that stand on their own.
    const separates = comparison || relationship
      ? opensOwnPhrase(words, plain, at)
      : subjects.every(beginsOwnPhrase);
    return searchable && distinct && separates ? { subjects, relationship } : null;
  }
  return null;
}

/**
 * The subjects to search for separately: the ones the conversation listed, or,
 * when it listed none, the ones the question itself compares. A question is
 * only read for subjects when no list resolved, so a listed selection is never
 * overridden by the words the question happens to use.
 */
function subjectsToSearch(listed: string[], question: string | undefined): {
  compared: string[]; searched: string[]; relationship: boolean;
} {
  if (listed.length > 0) return { compared: [], searched: listed, relationship: false };
  const named = namedSubjectsInQuestion(question ?? '');
  const compared = named?.subjects ?? [];
  return { compared, searched: compared, relationship: named?.relationship ?? false };
}

/** Whether a record covering BOTH subjects was found. Only a covering search
 *  can find one, and it is the first search when it was built at all: where
 *  the two subjects could not be told apart no such search runs, and a match
 *  on the first subject is a match on the first subject. */
function foundRecordCoveringBoth(coveringSearched: boolean, matchedBySubject: boolean[]): boolean {
  return coveringSearched && matchedBySubject[0] === true;
}

/**
 * The tiers of the covering search: the one that looks for a record about BOTH
 * subjects at once.
 *
 * EVERY TIER MUST KEEP A TERM THAT TELLS EACH SUBJECT APART, because a match is
 * reported as a record covering both. Two subjects can share words — the same
 * township, the same department — and those shared words lead both term lists.
 * The ordinary ladder relaxes by dropping trailing terms, so on a shared pair
 * it relaxed down to what they have in common: "the Soweto water repairs" and
 * "the Soweto rail delays" became `soweto water`, which the water record alone
 * satisfies, and a one-sided match was then indistinguishable from a covering
 * one.
 *
 * So relaxation drops the SHARED terms, never a subject's own: the tight tier
 * is a shared term plus one distinguishing term from each side, and the
 * relaxed tier is the distinguishing terms alone. Where a subject has no term
 * of its own — its name is contained in the other's — no tier can distinguish
 * the two, and NO covering search is built. The caller then reports no
 * covering record rather than trusting a search that cannot prove one.
 */
function coveringLadder(first: string[], second: string[]): RelevanceTier[] {
  const shared = first.filter((term) => second.includes(term));
  const own = [first, second].map((terms) => terms.filter((term) => !shared.includes(term)));
  if (own.some((terms) => terms.length === 0)) return [];
  // interleaveTerms leads with one own term from each side, so any prefix of
  // three keeps both subjects whether or not the pair shares a word.
  const tightest = [...shared.slice(0, 1), ...interleaveTerms(own)].slice(0, 3);
  const distinguishing = own.map((terms) => terms[0]!);
  return tightest.length > distinguishing.length
    ? [{ terms: tightest }, { terms: distinguishing }]
    : [{ terms: distinguishing }];
}

/** A search the relevance leg runs for one subject: the terms that rank its
 *  rows, and the tiers it queries with. */
type SubjectSearch = { terms: string[]; ladder: RelevanceTier[] };

/**
 * Each subject's own search, and for a relationship question the search for
 * the record that could answer it.
 *
 * A relationship question is not answered by evidence about each subject: two
 * independent reports say nothing about a link between them. The record that
 * could answer it is one covering BOTH, so it is searched for first, with a
 * ladder that keeps both subjects in every tier. Where no such record exists,
 * none is delivered and nothing is put in its place; where no such search can
 * be built, none is run and none is reported.
 */
function subjectSearchesFor(
  subjects: string[], relationship: boolean,
): { searches: SubjectSearch[]; covering: boolean } {
  const terms = subjects.map((subject) => buildRelevanceTerms(withoutNonSubjectWords(subject), ''));
  const eachSubject = terms.map((list) => ({ terms: list, ladder: subjectLadder(list) }));
  if (!relationship || terms.length !== 2) return { searches: eachSubject, covering: false };
  const ladder = coveringLadder(terms[0]!, terms[1]!);
  if (ladder.length === 0) return { searches: eachSubject, covering: false };
  const covering = { terms: interleaveTerms(terms.map((list) => list.slice(0, 2))), ladder };
  return { searches: [covering, ...eachSubject], covering: true };
}

/** Several subjects' terms taken in turns, so the request-wide list that ranks
 *  and scores evidence does not lead with any one of them. */
function interleaveTerms(termSets: string[][]): string[] {
  const out: string[] = [];
  const longest = Math.max(0, ...termSets.map((set) => set.length));
  for (let depth = 0; depth < longest; depth += 1) {
    for (const set of termSets) {
      const term = set[depth];
      if (term !== undefined && !out.includes(term) && out.length < RELEVANCE_MAX_TERMS) out.push(term);
    }
  }
  return out;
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

function shadowPassage(namespace: string, sourceId: string | null | undefined, text: string | null | undefined, index: number): RerankPassage[] {
  if (!text?.trim()) return [];
  const id = sourceId && /^[a-z0-9_-]{1,128}$/i.test(sourceId)
    ? sourceId
    : `sha256:${createHash('sha256').update(text).digest('hex')}:${index}`;
  return [{ id: `${namespace}:${id}`, text }];
}

async function observeRerankShadow(query: string, passages: RerankPassage[]): Promise<void> {
  const begun = performance.now();
  const admission = admitShadowRerank();
  if (!admission.admitted) {
    // I log only the reason code: no question text, hash or passage IDs.
    console.log({ event: 'rerank_shadow_skipped', reason: admission.reason });
    return;
  }
  try {
    const ranked = await rerankPassages(query, passages, { topN: passages.length, deadlineMs: 5000 });
    console.log({
      event: 'rerank_shadow',
      queryHash: createHash('sha256').update(query).digest('hex'),
      deliveredOrder: passages.map(({ id }) => id),
      rerankOrder: ranked?.order ?? null,
      latencyMs: ranked?.latencyMs ?? Math.round(performance.now() - begun),
    });
  } catch {
    // I keep optional diagnostics from replacing the original context on failure.
  } finally {
    admission.release();
  }
}

export async function buildAgentContext(
  clientId: string,
  userQueryOrSupabase?: string | SupabaseClient,
  _supabase?: SupabaseClient,
  options: BuildAgentContextOptions = {}
): Promise<AgentContext> {
  const userQuery = typeof userQueryOrSupabase === 'string' ? userQueryOrSupabase : undefined;
  const shadowEnabled = process.env.OPENPULSE_RERANK === 'shadow' && Boolean(userQuery?.trim());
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
    // building is outside the measurement. Every figure here is a DURATION,
    // so it is read from the monotonic clock: the wall clock on the hosts
    // this runs on is stepped by time synchronisation, and a step between two
    // readings once reported a supporting leg of -2,041 ms.
    const stageStart = performance.now();
    let stageMark = stageStart;
    const stageMs: Record<string, number> = {};
    const elapsed = (since: number): number => Math.round(performance.now() - since);
    const mark = (name: string): void => {
      const now = performance.now();
      stageMs[name] = Math.round(now - stageMark);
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
    //
    // A referential message is searched for with the recent conversation in
    // front of it, so "the first issue" reaches retrieval as the subject it
    // points at. The search text is '' unless the message actually points
    // backward, so a self-contained question of any length — "What is
    // inflation?" included — keeps byte-identical keywords. The window,
    // province, municipal and document-grounding decisions are NOT made from
    // this text — they stay on the user's own words, below and above.
    const reference = resolveReference(userQuery, options.conversation);
    const referenceContext = searchTextFor(reference);
    // Listed subjects asked for together, each searched for on its own below.
    const referenceSubjects = reference.kind === 'positions_resolved' ? reference.subjects : [];
    const retrievalQuery = referenceContext
      ? `${referenceContext} ${userQuery ?? ''}`.trim()
      : userQuery ?? 'South Africa politics';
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
    const supportingStart = performance.now();
    let knowledgeMs = 0;
    let pmgMs = 0;
    let knowledgePassages: RerankPassage[] = [];
    let pmgPassages: RerankPassage[] = [];

    const knowledgePromise: Promise<Array<{
      document_name: string; chunk_text: string; source_type?: string; section?: string;
    }>> = (async () => {
      const begun = performance.now();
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
        const chunks = kbResponse.results.map((r, index) => {
          // A recommendation and its qualifications can occupy different parts
          // of one stored chunk. Keep the leading ordinary-document chunks
          // intact; manifesto comparisons retain their shared excerpt budget.
          const keepWhole = !hasWholeSourceRows(r) && isDocumentGroundedQuery && manifestoSourceTitles.length === 0 && r.source_type !== 'manifesto'
            && index < FULL_KNOWLEDGE_CHUNK_COUNT && r.content.length <= MAX_FULL_KNOWLEDGE_CHUNK_CHARS;
          const excerpt = keepWhole ? r.content.trim() : selectKnowledgeResultExcerpt(r, retrievalQuery, kbChunkLength);
          return {
            document_name: r.source ? normalizeKnowledgeSourceTitle(r.source) : 'Knowledge base',
            source_type: r.source_type,
            section: r.section,
            chunk_text: excerpt,
            preserve_whole_source_rows: hasWholeSourceRows(r),
            question_relevant: hasKnowledgeQueryMatch(excerpt, retrievalQuery),
          };
        });
        if (shadowEnabled) {
          knowledgePassages = chunks.flatMap((chunk, index) =>
            shadowPassage('knowledge', kbResponse.results[index]?.id, chunk.chunk_text, index));
        }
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
        knowledgeMs = elapsed(begun);
      }
    })();

    const pmgPromise: Promise<NonNullable<AgentContext['pmg_records']>> = (async () => {
      const begun = performance.now();
      try {
        const pmgResults = await searchPmgContent(retrievalQuery, 6, retrievalKeywords);
        const records = pmgResults.map((r) => ({
          document_name: (r.title || 'Untitled parliamentary record').slice(0, 200),
          chunk_text: r.body.slice(0, 1200),
          content_type: r.content_type,
          committee_name: r.committee_name,
          published_at: r.published_at,
          source_url: r.source_url,
          source_attribution: r.source_attribution,
        }));
        if (shadowEnabled) {
          pmgPassages = records.flatMap((record, index) =>
            shadowPassage('pmg', pmgResults[index]?.id, record.chunk_text, index));
        }
        return records;
      } catch (err) {
        console.error('[agent/context] pmg retrieval failed', {
          message: err instanceof Error ? err.message : String(err),
        });
        return [];
      } finally {
        pmgMs = elapsed(begun);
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
     * One relevance tier's query, inside the leg's deadline and the same
     * eligibility as the recency leg. Errors and failures are logged here and
     * reported by kind, so each ladder decides what a failed tier costs it.
     * `tierIndex` is the position this query takes in its leg, for the log.
     */
    const queryRelevanceTier = async (
      tier: RelevanceTier,
      legDeadlineAt: number,
      tierIndex: number,
    ): Promise<RelevanceTierResult> => {
      const tierTerms = 'terms' in tier ? tier.terms : [];
      const remainingMs = legDeadlineAt - Date.now();
      if (remainingMs <= 0) return { kind: 'out_of_time' };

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
        for (const expression of relevanceTierFilters(tier)) query = query.or(expression);

        const res = await withAbortSignal(query, budget.signal) as {
          data?: unknown; error?: { code?: unknown; message?: unknown } | null;
        };

        // PostgREST reports failure in `error` with `data: null`. Reading
        // `data ?? []` first would turn a broken query into "no matches",
        // silently degrading retrieval instead of falling back.
        if (res.error) {
          // Sanitised on purpose: a driver message can carry SQL text and row
          // values. Only a short, well-formed code is kept; never the message.
          console.error('[agent/context] relevance query returned an error', {
            terms: tierTerms.length,
            code: sanitizeRelevanceErrorCode(res.error.code),
            tier_index: tierIndex,
          });
          return { kind: 'error' };
        }
        return { kind: 'rows', rows: (res.data ?? []) as ArticleRow[] };
      } catch (err) {
        // A failed, aborted or never-settling tier costs this tier only. The
        // ladder continues while budget remains, and recency evidence is
        // never put at risk by this optimisation.
        console.error('[agent/context] relevance tier failed', {
          terms: tierTerms.length,
          message: err instanceof Error ? err.message : String(err),
        });
        return { kind: 'failed' };
      } finally {
        budget.dispose();
      }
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
      terms: string[],
      municipalIntent: boolean,
      specificTerms: string[],
      handedOver: string[],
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
      const ladder = buildRelevanceLadder(terms, municipalIntent, handedOver);

      const legDeadlineAt = Date.now() + RELEVANCE_TOTAL_TIMEOUT_MS;
      let queries = 0;
      let errors = 0;
      // Confirmed municipal-tier rows are HELD, not returned: the term ladder
      // still runs, inside the same query cap and deadline, and both are kept.
      let municipalRows: ArticleRow[] = [];
      let municipalSaturated = false;
      const finish = (termRows: ArticleRow[], termSaturated: boolean, timedOut: boolean) => ({
        rows: combineRelevanceRows(municipalRows, termRows, terms, municipalIntent, specificTerms),
        saturated: municipalSaturated || termSaturated,
        queries,
        timedOut,
        errors,
      });

      for (const tier of ladder) {
        if (queries >= RELEVANCE_MAX_QUERIES) break;
        const result = await queryRelevanceTier(tier, legDeadlineAt, queries + 1);
        if (result.kind === 'out_of_time') return finish([], false, true);
        queries += 1;
        if (result.kind === 'error') errors += 1;
        if (result.kind !== 'rows') continue;

        const returned = result.rows;
        if ('municipal' in tier) {
          // A municipal-tier row counts only if its WORDS carry a municipal
          // cue; substring accidents are discarded. Either way the term
          // ladder runs next.
          municipalRows = returned.filter((row) => scoreMunicipalSignal(row) > 0);
          municipalSaturated = returned.length >= RELEVANCE_CANDIDATE_LIMIT;
          continue;
        }
        if (returned.length > 0) {
          return finish(returned, returned.length >= RELEVANCE_CANDIDATE_LIMIT, false);
        }
      }
      return finish([], false, false);
    };

    /**
     * The relevance leg for a request about several listed subjects.
     *
     * One ladder over the whole request stops at the first tier that matches,
     * and a list's leading terms are all its first subject's: that subject
     * matched, the ladder stopped, and the others were never searched for.
     * Here each subject is searched for on its own, in turns inside the SAME
     * query cap and deadline, and each keeps a share of the kept rows. The
     * municipal tier is not run: it finds council reporting for a question
     * about local government in general, and each listed subject is specific.
     */
    const fetchRelevantArticlesForSubjects = async (
      subjectSearches: SubjectSearch[],
      questionTerms: string[],
      municipalIntent: boolean,
      specificTerms: string[],
    ) => {
      const legDeadlineAt = Date.now() + RELEVANCE_TOTAL_TIMEOUT_MS;
      const search = await searchEachSubject(
        subjectSearches.map((subject) => subject.ladder),
        (tier, tierIndex) => queryRelevanceTier(tier, legDeadlineAt, tierIndex),
      );
      const kept = keepEachSubject(
        search.found, subjectSearches.map((subject) => subject.terms),
        questionTerms, municipalIntent, specificTerms,
      );
      return {
        rows: kept.rows,
        subjectRanks: kept.ranks,
        saturated: search.saturated,
        queries: search.queries,
        timedOut: search.timedOut,
        errors: search.errors,
        subjectsMatched: search.found.filter((rows) => rows.length > 0).length,
        matchedBySubject: search.found.map((rows) => rows.length > 0),
      };
    };

    // When a reference was resolved the second source is the resolved query,
    // not the user's words: the extractor may or may not have carried the
    // subject through, and the leg must not depend on that. With no reference
    // resolved the arguments are exactly what they always were, including the
    // empty second source when there is no user question at all.
    //
    // Listed subjects asked for together each get terms from their own item
    // text alone: the extractor read them joined, so its keywords cannot say
    // which subject they came from. The request-wide list takes their terms
    // in turns, so no one subject leads the ranking of what is kept.
    //
    // A question that names two subjects itself is split the same way, when
    // the conversation listed none. The text searched with is still the
    // question alone: only which article queries run changes.
    const {
      compared: comparedSubjects, searched: searchedSubjects, relationship: relationshipAsked,
    } = subjectsToSearch(referenceSubjects, userQuery);
    const {
      searches: subjectSearches, covering: coveringSearched,
    } = subjectSearchesFor(searchedSubjects, relationshipAsked);
    const subjectTerms = subjectSearches.map((subject) => subject.terms);
    const relevanceTerms = subjectTerms.length > 0
      ? interleaveTerms(subjectTerms)
      : requestRelevanceTerms(referenceContext, retrievalKeywords, retrievalQuery, userQuery);
    // Decided from the user's own words, never from extracted keywords, so a
    // keyword model cannot switch municipal ranking on for a question that did
    // not ask for it.
    const municipalIntent = asksAboutLocalGovernment(userQuery ?? '');
    const specificTerms = specificQuestionTerms(relevanceTerms, detectedProvinces, municipalIntent);
    let relevantArticles: ArticleRow[] = [];
    let relevanceSaturated = false;
    let relevanceQueries = 0;
    let relevanceTimedOut = false;
    let relevanceErrors = 0;
    let referenceSubjectsMatched = 0;
    let referenceSubjectRanks = new Map<string, number>();
    // Whether a record covering BOTH subjects was found, never inferred from
    // having found each of them.
    let relationshipMatched = false;
    // Listed subjects are searched for each on its own; anything else runs the
    // single ladder, as before, once it has enough terms.
    const runRelevanceLeg = async () => {
      if (subjectSearches.length > 0) {
        return fetchRelevantArticlesForSubjects(subjectSearches, relevanceTerms, municipalIntent, specificTerms);
      }
      if (relevanceTerms.length < RELEVANCE_MIN_TERMS) return null;
      return {
        ...await fetchRelevantArticles(relevanceTerms, municipalIntent, specificTerms,
          handedOverPhraseTerms(userQuery ?? '')),
        subjectsMatched: 0,
        subjectRanks: new Map<string, number>(),
        matchedBySubject: [] as boolean[],
      };
    };
    try {
      const outcome = await runRelevanceLeg();
      if (outcome) {
        relevantArticles = outcome.rows;
        relevanceSaturated = outcome.saturated;
        relevanceQueries = outcome.queries;
        relevanceTimedOut = outcome.timedOut;
        relevanceErrors = outcome.errors;
        referenceSubjectsMatched = outcome.subjectsMatched;
        referenceSubjectRanks = outcome.subjectRanks;
        relationshipMatched = foundRecordCoveringBoth(coveringSearched, outcome.matchedBySubject);
      }
    } catch (err) {
      // A failed relevance leg must never cost the recency evidence.
      console.error('[agent/context] relevance article fetch failed',
        err instanceof Error ? err.message : String(err));
      relevantArticles = [];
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
      // Content-free: whether the current message needed the conversation to be
      // searchable at all, never the conversation itself.
      reference_resolved: referenceContext.length > 0,
      // How many listed subjects were asked for together, and how many of them
      // the relevance leg found anything for. A subject with no match has no
      // passage, and nothing is put in its place.
      reference_subjects: referenceSubjects.length,
      // Subjects the question named itself, searched for the same way.
      compared_subjects: comparedSubjects.length,
      // Whether the question asked for a relationship between them, whether a
      // search that keeps both subjects apart could be built at all, and
      // whether a record covering both was actually found.
      relationship_requested: relationshipAsked,
      covering_searched: coveringSearched,
      relationship_matched: relationshipMatched,
      reference_subjects_matched: referenceSubjectsMatched,
      municipal_intent: municipalIntent,
      specific_terms: specificTerms.length,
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
    const localityStart = performance.now();
    const narrativeLocality = await classifyNarrativeLocality(
      supabase, narrativeRows, hasProvinceFilter ? detectedProvinces : []
    );
    const narrativeLocalityMs = elapsed(localityStart);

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
      const overlapScore = scoreQuestionRelevance(a, relevanceTerms, municipalIntent, specificTerms);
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
        ...rankWithinSubject(referenceSubjectRanks, a),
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
    const knowledgeWaitStart = performance.now();
    const knowledge_chunks = await knowledgePromise;
    const knowledgeWaitMs = elapsed(knowledgeWaitStart);
    console.log('[agent/context] knowledge chunk count', { count: knowledge_chunks.length });

    // PMG parliamentary records: additional context source alongside
    // knowledge_chunks and articles. source_attribution is CC BY 3.0 ZA
    // licensing metadata and must reach the model context.
    const pmgWaitStart = performance.now();
    const pmg_records = await pmgPromise;
    const pmgWaitMs = elapsed(pmgWaitStart);

    if (shadowEnabled && userQuery) {
      // I observe only the completed retrieval set, leaving every returned
      // passage and its metadata in the original arrays and order.
      const documentOnly = isDocumentGroundedQuery && knowledge_chunks.length > 0;
      const articlePassages = documentOnly ? [] : [
        ...top_articles.flatMap((article, index) => shadowPassage('article', article.id, article.excerpt, index)),
        ...relevant_historical_articles.flatMap((article, index) => shadowPassage('historical', article.id, article.excerpt, index)),
        ...shadowPassage('pinned', pinned_article?.id, pinned_article?.content_snippet, 0),
      ];
      observeRerankShadow(userQuery, [...articlePassages, ...knowledgePassages, ...pmgPassages]).catch(() => {});
    }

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
      supporting_span_ms: elapsed(supportingStart),
      // Wall clock for the whole of context building. Not the sum of the above.
      context_elapsed_ms: elapsed(stageStart),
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
