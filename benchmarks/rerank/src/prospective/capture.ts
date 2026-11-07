import { tagProvinces } from '@/lib/geo/tagger';
import type { Capture } from './cases';

// PROSPECTIVE v1 — the read-only capture's query construction and the
// boundaries it claims (SELECTION.md §1 and §3), as a module that can be
// typechecked, linted and tested offline against a recording client. It opens
// no connection itself: the caller supplies the client, and the only runner that
// supplies a real one is gated (prospective-v1/capture/read-only-snapshot.live.spec.ts).
//
// The query shape reproduces the script that captured 2026-09-12 23:11:21 UTC,
// preserved byte-for-byte in prospective-v1/capture/executed/.

export const CAPTURE_TABLE = 'articles';
export const CAPTURE_FIELDS = 'id, title, content, summary, source_name, platform, published_at, created_at, issue_categories, dominant_themes, entity_mentions, url, province_tags';
export const CAPTURE_PROVINCES = ['western_cape', 'gauteng', 'kwazulu_natal', 'eastern_cape', 'free_state', 'limpopo', 'mpumalanga', 'north_west', 'northern_cape'] as const;
export const CAPTURE_LIMIT = 1_000;
export const CAPTURE_WINDOW_MS = 24 * 3_600_000;
export const MIN_ELIGIBLE_ROWS = 5;

export type CaptureRow = Record<string, unknown> & { id: string; platform?: string | null; published_at: string | null; created_at?: string | null; province_tags?: string[] | null };
type Result = { data: CaptureRow[] | null; error: { code?: string } | null };

/** The only query surface a capture may use: select plus read filters. No insert, update, upsert, delete or rpc exists here. */
export interface ReadOnlyQuery extends PromiseLike<Result> {
  neq(column: string, value: string): ReadOnlyQuery;
  gte(column: string, value: string): ReadOnlyQuery;
  is(column: string, value: null): ReadOnlyQuery;
  filter(column: string, operator: 'ov', value: string): ReadOnlyQuery;
  limit(count: number): ReadOnlyQuery;
}
export interface ReadOnlyClient {
  from(table: typeof CAPTURE_TABLE): { select(fields: string): ReadOnlyQuery };
}

export type CaptureGate = { open: true } | { open: false; reason: string };

/** A production read needs two explicit settings; neither alone opens it. */
export function captureGate(env: Record<string, string | undefined>): CaptureGate {
  if (env.RERANK_PRODUCTION_READ !== '1') return { open: false, reason: 'RERANK_PRODUCTION_READ=1 is not set' };
  if (env.RERANK_PRODUCTION_READ_SCOPE !== 'articles:select') return { open: false, reason: 'RERANK_PRODUCTION_READ_SCOPE must equal articles:select' };
  return { open: true };
}

/** One read for all nine provinces at instant T, exactly as SELECTION.md §1 specifies. */
export async function captureEligibleRows(client: ReadOnlyClient, now: number): Promise<Capture & { read_finished_utc: string }> {
  const start = new Date(now - CAPTURE_WINDOW_MS).toISOString();
  const provinces: Capture['provinces'] = {};
  for (const province of CAPTURE_PROVINCES) {
    const overlap = `{${province}}`;
    const published = await client.from(CAPTURE_TABLE).select(CAPTURE_FIELDS).neq('platform', 'bluesky')
      .gte('published_at', start).filter('province_tags', 'ov', overlap).limit(CAPTURE_LIMIT);
    const unpublished = await client.from(CAPTURE_TABLE).select(CAPTURE_FIELDS).neq('platform', 'bluesky')
      .is('published_at', null).gte('created_at', start).filter('province_tags', 'ov', overlap).limit(CAPTURE_LIMIT);
    if (published.error || unpublished.error) throw new Error(`CAPTURE_READ_FAILED: ${province}: ${published.error?.code ?? unpublished.error?.code ?? 'unknown'}`);
    const publishedRows = published.data ?? [];
    const unpublishedRows = unpublished.data ?? [];
    provinces[province] = {
      published_rows: publishedRows.length, unpublished_rows: unpublishedRows.length,
      saturated: publishedRows.length >= CAPTURE_LIMIT || unpublishedRows.length >= CAPTURE_LIMIT,
      rows: [...publishedRows, ...unpublishedRows],
    };
  }
  return { T_utc: new Date(now).toISOString(), window_start_utc: start, limit_per_query: CAPTURE_LIMIT, read_finished_utc: new Date().toISOString(), provinces };
}

function rowProblems(province: string, row: Capture['provinces'][string]['rows'][number], startMs: number): string[] {
  const problems: string[] = [];
  const tags = Array.isArray(row.province_tags) ? row.province_tags : [];
  if (row.platform === 'bluesky') problems.push(`${province} ${row.id}: bluesky row`);
  if (!tags.includes(province)) problems.push(`${province} ${row.id}: not tagged ${province}`);
  if (row.published_at === null) {
    if (!row.created_at || Date.parse(row.created_at) < startMs) problems.push(`${province} ${row.id}: unpublished row created before the window`);
  } else if (Date.parse(row.published_at) < startMs) {
    problems.push(`${province} ${row.id}: published before the window`);
  }
  return problems;
}

/** Every boundary the capture claims, checked on its own output. Empty means the capture honours them. */
export function captureBoundaryProblems(capture: Capture): string[] {
  const problems: string[] = [];
  const startMs = Date.parse(capture.window_start_utc);
  if (Date.parse(capture.T_utc) - startMs !== CAPTURE_WINDOW_MS) problems.push('window is not exactly 24 hours before T');
  if (capture.limit_per_query !== CAPTURE_LIMIT) problems.push(`limit_per_query is ${capture.limit_per_query}`);
  const recorded = Object.keys(capture.provinces).sort();
  if (JSON.stringify(recorded) !== JSON.stringify([...CAPTURE_PROVINCES].sort())) problems.push('provinces differ from the nine specified');
  for (const [province, side] of Object.entries(capture.provinces)) {
    const unpublished = side.rows.filter((r) => r.published_at === null).length;
    if (side.rows.length !== side.published_rows + side.unpublished_rows) problems.push(`${province}: row count does not match the per-query counts`);
    if (unpublished !== side.unpublished_rows) problems.push(`${province}: unpublished count does not match`);
    const saturated = side.published_rows >= CAPTURE_LIMIT || side.unpublished_rows >= CAPTURE_LIMIT;
    if (side.saturated !== saturated) problems.push(`${province}: saturation flag inconsistent with counts`);
    const ids = side.rows.map((r) => r.id);
    if (new Set(ids).size !== ids.length) problems.push(`${province}: duplicate rows`);
    for (const row of side.rows) problems.push(...rowProblems(province, row, startMs));
  }
  return problems;
}

function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * A ReadOnlyClient over PostgREST that can only issue HTTP GET. It expresses the
 * same filters the executed script sent through supabase-js — neq, gte, is.null,
 * ov and limit — as query parameters, with no request body and no write verb.
 */
export function postgrestReadOnlyClient(baseUrl: string, serviceKey: string, fetchFn: FetchLike): ReadOnlyClient {
  const build = (table: string, params: URLSearchParams): ReadOnlyQuery => {
    const next = (key: string, value: string) => { const copy = new URLSearchParams(params); copy.append(key, value); return build(table, copy); };
    const execute = async (): Promise<Result> => {
      const res = await fetchFn(`${trimTrailingSlashes(baseUrl)}/rest/v1/${table}?${params.toString()}`, {
        method: 'GET', headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: 'application/json' },
      });
      if (!res.ok) return { data: null, error: { code: String(res.status) } };
      return { data: (await res.json()) as CaptureRow[], error: null };
    };
    return {
      neq: (column, value) => next(column, `neq.${value}`),
      gte: (column, value) => next(column, `gte.${value}`),
      is: (column) => next(column, 'is.null'),
      filter: (column, operator, value) => next(column, `${operator}.${value}`),
      limit: (count) => next('limit', String(count)),
      then: (onFulfilled, onRejected) => execute().then(onFulfilled, onRejected),
    };
  };
  return { from: (table) => ({ select: (fields) => build(table, new URLSearchParams({ select: fields.replace(/\s+/g, '') })) }) };
}

const NAMES: Record<string, string> = {
  western_cape: 'Western Cape', gauteng: 'Gauteng', kwazulu_natal: 'KwaZulu-Natal', eastern_cape: 'Eastern Cape',
  free_state: 'Free State', limpopo: 'Limpopo', mpumalanga: 'Mpumalanga', north_west: 'North West', northern_cape: 'Northern Cape',
};

/** SELECTION.md §3, before any content is read: X1 question scope, X2 fewer than five rows, X3 a saturated read. */
export function preFreezeExclusions(province: string, side: { rows: unknown[]; saturated: boolean }, question = `What local government issues are being reported in ${NAMES[province]} today?`): string[] {
  const exclusions: string[] = [];
  if (JSON.stringify(tagProvinces(question)) !== JSON.stringify([province])) exclusions.push('X1');
  if (side.rows.length < MIN_ELIGIBLE_ROWS) exclusions.push('X2');
  if (side.saturated) exclusions.push('X3');
  return exclusions;
}
