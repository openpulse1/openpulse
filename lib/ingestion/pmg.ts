import type { SupabaseClient } from '@supabase/supabase-js';

const PMG_API_BASE = 'https://api.pmg.org.za';
const FETCH_TIMEOUT_MS = 15000;
const RESULTS_PER_PAGE = 50;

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

interface PmgCommitteeRef {
  id?: number;
  name?: string | null;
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
}

export interface PmgIngestResult {
  content_type: PmgContentType;
  pages_fetched: number;
  items_fetched: number;
  items_upserted: number;
  items_skipped_premium: number;
}

export async function fetchPmgPage(
  contentType: PmgContentType,
  page: number
): Promise<PmgListResponse> {
  const url = `${PMG_API_BASE}/${contentType}/?page=${page}&per_page=${RESULTS_PER_PAGE}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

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

/**
 * Maps a PMG API item to a pmg_content row.
 * Returns null when the item must not be ingested: premium-committee content
 * dated 2025+ (or undated — without a date we cannot prove it is pre-cutoff,
 * so it is skipped defensively; the API's auth layer should withhold it anyway).
 */
export function mapPmgItem(
  item: PmgApiItem,
  contentType: PmgContentType
): PmgContentInsert | null {
  const committeeName = item.committee?.name ?? null;
  const publishedAt = item.date ?? null;
  const premium = isPremiumCommittee(committeeName);

  if (premium) {
    const year = publishedAt ? new Date(publishedAt).getUTCFullYear() : null;
    if (year === null || Number.isNaN(year) || year >= PREMIUM_CUTOFF_YEAR) {
      return null;
    }
  }

  return {
    pmg_id: String(item.id),
    content_type: contentType,
    title: item.title ?? null,
    body: item.body ?? item.summary ?? item.description ?? null,
    committee_name: committeeName,
    is_premium_committee: premium,
    published_at: publishedAt,
    source_url: item.pmg_url ?? item.url ?? null,
    source_attribution: PMG_ATTRIBUTION,
  };
}

/**
 * Ingests one PMG content type. Pages are newest-first and numbered from 0;
 * maxPages bounds each run so the daily cron tails recent activity instead of
 * walking 17 years of archive. Dedup is handled by upsert on the
 * (pmg_id, content_type) unique constraint.
 */
export async function ingestPmgContentType(
  contentType: PmgContentType,
  supabase: SupabaseClient,
  maxPages: number = 3
): Promise<PmgIngestResult> {
  const result: PmgIngestResult = {
    content_type: contentType,
    pages_fetched: 0,
    items_fetched: 0,
    items_upserted: 0,
    items_skipped_premium: 0,
  };

  for (let page = 0; page < maxPages; page++) {
    const response = await fetchPmgPage(contentType, page);
    result.pages_fetched++;
    result.items_fetched += response.results.length;

    const rows: PmgContentInsert[] = [];
    for (const item of response.results) {
      const row = mapPmgItem(item, contentType);
      if (row) {
        rows.push(row);
      } else {
        result.items_skipped_premium++;
      }
    }

    if (rows.length > 0) {
      const { error } = await supabase
        .from('pmg_content')
        .upsert(rows, { onConflict: 'pmg_id,content_type' });

      if (error) {
        throw new Error(`pmg_content upsert failed for ${contentType}: ${error.message}`);
      }
      result.items_upserted += rows.length;
    }

    if (response.next === null) break;
  }

  return result;
}
