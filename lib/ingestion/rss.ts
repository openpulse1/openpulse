import Parser from 'rss-parser';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RssFeed, RssItem, ArticleInsert } from '@/types';
import type { KeywordClassification } from '@/lib/ai/keyword-classifier';
import { safeRemoteFetch } from '@/lib/http/safe-remote-fetch';
import { selectFeedText } from '@/lib/ingestion/feed-text';
import { classifyFetchError } from '@/lib/ingestion/feed-health';
import {
  FEED_TOTAL_TIMEOUT_MS, FEED_MAX_REDIRECTS, RSS_MAX_BYTES, withAbortSignal,
} from '@/lib/ingestion/rss-run';

const parser = new Parser({
  timeout: 10000,
  headers: {
    'User-Agent': 'OpenPulse/1.0 (SA Sentiment Intelligence)',
  },
});

const HARD_DISCARD = [
  'nba', 'nfl', 'premier league', 'champions league',
  'kaizer chiefs', 'orlando pirates', 'bafana bafana',
  'springboks', 'lebron james', 'box office', 'album release',
  'recipe', 'fashion week', 'celebrity gossip',
];

const POLITICAL_SIGNAL = [
  'anc', 'da ', 'eff ', 'mk party', 'parliament', 'minister',
  'government', 'election', 'ramaphosa', 'malema', 'steenhuisen',
  'municipality', 'police', 'court', 'commission', 'budget',
  'corruption', 'south africa', 'gauteng', 'cape town',
  'johannesburg', 'durban', 'pretoria', 'lge', 'iec',
  'saps', 'hawks', 'npa', 'zondo', 'empd', 'president',
  'premier', 'mayoral', 'ward', 'coalition', 'gnu',
];

export function shouldDiscardArticle(title: string, content?: string | null): boolean {
  const text = `${title} ${content?.slice(0, 200) ?? ''}`.toLowerCase();

  const hasHardDiscard = HARD_DISCARD.some((t) => text.includes(t));
  const hasPoliticalSignal = POLITICAL_SIGNAL.some((t) => text.includes(t));

  if (hasPoliticalSignal) return false;
  if (hasHardDiscard) return true;
  return false;
}

export async function fetchFeed(feed: RssFeed): Promise<RssItem[]> {
  // RSS runs on a request budget the document callers do not have: the route
  // must finish a whole fleet inside its deadline. Without these the fetch
  // inherits a 30s-per-hop, 5-redirect default — 180s worst case for ONE feed.
  const response = await fetchFeedResponse(feed.url);
  const xml = response.body.toString('utf8');
  // Some publishers return HTTP 200 for access challenges or HTML homepages.
  // Inspect the document root, not article text inside a valid RSS/Atom feed.
  const prefix = xml.slice(0, 8192);
  if (/^\s*(?:<!doctype\s+html[^>]*>\s*)?<html(?:\s|>)/i.test(prefix)) {
    throw new Error(prefix.includes('/_Incapsula_Resource')
      ? 'RSS_ACCESS_CHALLENGE' : 'RSS_NON_FEED_RESPONSE');
  }
  const parsed = await parser.parseString(xml);

  // Field selection and cleaning live in feed-text.ts. The old expression here
  // was `item.contentSnippet ?? item.content`, and both of those come from the
  // same source: for RSS 2.0 that source is <description>, so a full body
  // published in <content:encoded> was never read. `??` also let an empty
  // string through, storing '' for an item whose description is markup only.
  return (parsed.items ?? []).map((item) => ({
    title: item.title ?? 'Untitled',
    url: item.link ?? '',
    content: selectFeedText(item as Record<string, unknown>).text,
    author: item.creator ?? item.author ?? null,
    published_at: item.isoDate ?? item.pubDate ?? null,
    source_feed_id: feed.id,
    source_name: feed.name,
    source_tier: feed.source_tier,
  })).filter((item) => item.url !== '');
}

async function fetchFeedResponse(url: string) {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const remaining = FEED_TOTAL_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) throw new Error('REMOTE_TIMEOUT');
    try {
      const response = await safeRemoteFetch(url, {
        maxBytes: RSS_MAX_BYTES,
        totalTimeoutMs: remaining,
        maxRedirects: FEED_MAX_REDIRECTS,
      });
      if (response.status < 200 || response.status >= 300) throw new Error(`RSS_HTTP_${response.status}`);
      return response;
    } catch (error) {
      // One transient retry shares the original ten-second budget. Access
      // blocks, throttling, TLS/SSRF failures and invalid feeds stay failures.
      if (attempt >= 1 || !transientFeedFailure(error) || Date.now() - started >= FEED_TOTAL_TIMEOUT_MS) throw error;
    }
  }
}

function transientFeedFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const errorClass = classifyFetchError(error);
  if (error instanceof AggregateError) {
    return ['TIMEOUT', 'CONNECTION_RESET', 'HOST_UNREACHABLE'].includes(errorClass);
  }
  const code = 'code' in error ? error.code : undefined;
  if (errorClass === 'TIMEOUT') return code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT';
  return errorClass === 'CONNECTION_RESET' || errorClass === 'HOST_UNREACHABLE'
    || (errorClass === 'HTTP_5XX_SERVER' && /^RSS_HTTP_(?:500|502|503|504)$/.test(error.message));
}

export function generateUrlHash(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

// The read-then-write feed-status path, the per-item duplicate SELECT and the
// per-item insert were deleted here, not deprecated. updateFeedStatus read
// error_count and wrote it back, so concurrent runners lost increments AND
// several could each believe they crossed the breaker threshold; the atomic
// RPCs below replace it. Leaving the old helpers exported would let the unsafe
// path be picked up again by the next caller who found it first.

// ---------------------------------------------------------------------------
// Bulk persistence.
//
// The per-item path issued one duplicate SELECT and one INSERT per article: a
// 50-item feed cost 100 round trips, and a full fleet could not finish inside
// the route deadline. This does one existence query and one insert per feed.
//
// Ordering matters and is deliberate:
//   1. deterministic discards are removed FIRST, so junk never consumes the
//      global run cap that real articles need;
//   2. hashes are computed once and reused for lookup and insert;
//   3. one bulk existence query;
//   4. one bulk insert that ignores conflicts, so a concurrent writer racing
//      the same URL loses the insert rather than the run.
// ---------------------------------------------------------------------------

export interface BulkPersistResult {
  saved: number;
  duplicates: number;
  discarded: number;
  savedItems: Array<{ item: RssItem; urlHash: string }>;
  /** Stored WITH entity_mentions and a keyword/no_match stage. */
  classified: number;
  /** Stored as 'unprocessed' because no classifier was available. The
   *  scheduled keyword sweep repairs these; the count exists so a run that
   *  stored nothing usable cannot report itself as clean. */
  classificationPending: number;
  /** Classifier threw on this article specifically. */
  classificationErrors: number;
}

export function buildArticleRow(
  item: RssItem,
  feedId: string,
  urlHash: string,
  classification?: KeywordClassification | null
): ArticleInsert {
  return {
    url: item.url,
    url_hash: urlHash,
    title: item.title,
    content: item.content,
    summary: null,
    author: item.author,
    published_at: item.published_at,
    source_feed_id: feedId,
    source_name: item.source_name,
    source_tier: item.source_tier,
    platform: 'rss',
    dominant_themes: [],
    issue_categories: [],
    // Classified in the SAME write that stores the article. An article stored
    // with empty entity_mentions is invisible to the dashboard until some
    // later pass repairs it; without a classification the row stays
    // 'unprocessed' so the scheduled keyword sweep still picks it up.
    entity_mentions: classification?.entity_mentions ?? [],
    classifier_stage: classification?.classifier_stage ?? 'unprocessed',
    classifier_confidence: classification?.classifier_confidence ?? null,
    model_used: classification?.model_used ?? null,
    province_tags: classification?.province_tags ?? [],
    processing_error: null,
    retry_count: 0,
    last_retry_at: null,
    metadata: {},
  };
}

/** Splits deterministic discards out before any cap or query is applied. */
export function partitionDiscards(items: RssItem[]): { keep: RssItem[]; discarded: number } {
  const keep: RssItem[] = [];
  let discarded = 0;
  for (const item of items) {
    if (shouldDiscardArticle(item.title, item.content)) discarded += 1;
    else keep.push(item);
  }
  return { keep, discarded };
}

export async function persistArticlesBulk(
  items: RssItem[],
  feedId: string,
  supabase: SupabaseClient,
  deps: {
    /** Optional: the run already resolves existence once for the whole fleet,
     *  before the capacity ceiling, so a per-feed query would be redundant. */
    findExisting?: (hashes: string[]) => Promise<Set<string>>;
    alreadyDiscarded?: number;
    /** Deterministic keyword classification, applied before the insert.
     *  Omitted when entities could not be loaded; may throw per article. */
    classify?: (item: RssItem) => KeywordClassification;
    /** Remaining request budget. Handed to the client so an insert that
     *  outlives the run is cancelled rather than merely stopped waiting on. */
    signal?: AbortSignal;
  }
): Promise<BulkPersistResult> {
  const discarded = deps.alreadyDiscarded ?? 0;
  const empty: BulkPersistResult = {
    saved: 0, duplicates: 0, discarded, savedItems: [],
    classified: 0, classificationPending: 0, classificationErrors: 0,
  };
  if (items.length === 0) return empty;

  // Hashes computed once, reused for lookup, insert and classification.
  const hashed = items.map((item) => ({ item, urlHash: generateUrlHash(item.url) }));

  // Collapse duplicates WITHIN the batch: a feed can legitimately repeat a URL,
  // and an insert containing the same url_hash twice fails the whole batch.
  const seen = new Set<string>();
  const unique: typeof hashed = [];
  let intraBatchDupes = 0;
  for (const h of hashed) {
    if (seen.has(h.urlHash)) { intraBatchDupes += 1; continue; }
    seen.add(h.urlHash);
    unique.push(h);
  }

  const existing = deps.findExisting
    ? await deps.findExisting(unique.map((h) => h.urlHash))
    : new Set<string>();
  const fresh = unique.filter((h) => !existing.has(h.urlHash));
  const duplicates = intraBatchDupes + (unique.length - fresh.length);
  if (fresh.length === 0) return { ...empty, duplicates };

  // Classification is per article and never fatal: one unclassifiable article
  // must not stop the other forty-nine from being stored.
  const classifiedHashes = new Set<string>();
  let classificationErrors = 0;
  const rows = fresh.map((h) => {
    let classification: KeywordClassification | null = null;
    if (deps.classify) {
      try {
        classification = deps.classify(h.item);
        classifiedHashes.add(h.urlHash);
      } catch {
        // Never the raw error: it can carry article text.
        classificationErrors += 1;
      }
    }
    return buildArticleRow(h.item, feedId, h.urlHash, classification);
  });

  // ignoreDuplicates keeps the unique constraint as the final arbiter without
  // overwriting an existing row: a racing writer's article is preserved.
  const { data, error } = await withAbortSignal(
    supabase
      .from('articles')
      .upsert(rows, { onConflict: 'url_hash', ignoreDuplicates: true })
      .select('url_hash'),
    deps.signal
  );

  if (error) {
    if ((error as { code?: string }).code === '23505') {
      return { ...empty, duplicates: duplicates + fresh.length };
    }
    throw error;
  }

  const insertedHashes = new Set((data ?? []).map((r: { url_hash: string }) => r.url_hash));
  const savedItems = fresh.filter((h) => insertedHashes.has(h.urlHash));
  const classified = savedItems.filter((h) => classifiedHashes.has(h.urlHash)).length;
  return {
    saved: savedItems.length,
    duplicates: duplicates + (fresh.length - savedItems.length),
    discarded,
    savedItems,
    classified,
    classificationPending: savedItems.length - classified,
    classificationErrors,
  };
}

// ---------------------------------------------------------------------------
// Lifecycle-aware health transitions.
//
// These call the atomic database functions rather than reading and writing
// error_count in application code. Every timestamp is database now(), and
// `active` and `lifecycle_state` are always written together by the same
// statement so the two can never disagree.
// ---------------------------------------------------------------------------

/** Records a successful scheduled fetch. `required` is the number of
 *  CONSECUTIVE probation successes needed before the database promotes the
 *  feed back to active; a source-local failure resets the streak. */
export async function applyFeedSuccess(
  feedId: string, supabase: SupabaseClient, required = 2, signal?: AbortSignal
): Promise<void> {
  const { error } = await withAbortSignal(supabase.rpc('record_feed_fetch_success', {
    p_feed_id: feedId, p_required: required,
  }), signal);
  if (error) throw error;
}

export async function applyFeedFailure(
  feedId: string, errorCode: string, supabase: SupabaseClient,
  threshold = 10, maxCycles = 3, signal?: AbortSignal
): Promise<void> {
  const { error } = await withAbortSignal(supabase.rpc('record_feed_fetch_failure', {
    p_feed_id: feedId, p_error_code: errorCode.slice(0, 64),
    p_threshold: threshold, p_max_cycles: maxCycles,
  }), signal);
  if (error) throw error;
}

/** Atomically starts a new breaker cycle for a feed whose cooldown has passed.
 *  Returns whether this caller performed the transition — concurrent runners
 *  serialise on the row, so exactly one does. */
export async function beginFeedBreakerCycle(
  feedId: string, supabase: SupabaseClient,
  threshold = 10, cooldownHours = 6, signal?: AbortSignal
): Promise<{ transitioned: boolean; lifecycleState: string }> {
  const { data, error } = await withAbortSignal(supabase.rpc('begin_feed_breaker_cycle', {
    p_feed_id: feedId, p_threshold: threshold, p_cooldown_hours: cooldownHours,
  }), signal);
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return {
    transitioned: row?.out_transitioned === true,
    lifecycleState: String(row?.out_lifecycle_state ?? ''),
  };
}

export async function applyFeedQuarantine(
  feedId: string, reason: string, supabase: SupabaseClient, signal?: AbortSignal
): Promise<void> {
  const { error } = await withAbortSignal(supabase.rpc('quarantine_feed', {
    p_feed_id: feedId, p_reason: reason.slice(0, 200),
  }), signal);
  if (error) throw error;
}
