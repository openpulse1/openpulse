import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// End-to-end visibility: the row the RSS run stores must satisfy the filters
// /api/dashboard/articles actually applies.
//
// The dashboard requires non-empty entity_mentions. An article stored with
// classifier_stage 'unprocessed' and entity_mentions [] is in the database and
// invisible on the dashboard — indistinguishable, to anyone looking at the
// product, from not having been ingested at all. This test applies the route's
// real filter chain to real rows rather than asserting on structure.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  const state = { rows: [] as Row[], filters: [] as string[] };

  /** A query builder that really evaluates the filters the route chains. */
  const makeQuery = () => {
    let rows = [...state.rows];
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.order = () => q;
    q.range = (from: number, to: number) => { rows = rows.slice(from, to + 1); return q; };
    q.in = (col: string, vals: unknown[]) => {
      state.filters.push(`in:${col}`);
      rows = rows.filter((r) => vals.includes(r[col]));
      return q;
    };
    // PostgREST compares a jsonb column against the literal text of the
    // filter value, so `neq('entity_mentions', '[]')` really does exclude an
    // empty array. Serialising object cells is what makes that faithful.
    const cell = (r: Row, col: string) =>
      typeof r[col] === 'object' && r[col] !== null ? JSON.stringify(r[col]) : r[col];
    q.neq = (col: string, val: unknown) => {
      state.filters.push(`neq:${col}`);
      rows = rows.filter((r) => cell(r, col) !== val);
      return q;
    };
    q.not = (col: string, op: string, val: unknown) => {
      state.filters.push(`not:${col}:${op}`);
      rows = rows.filter((r) => (op === 'is' ? r[col] !== val : cell(r, col) !== val));
      return q;
    };
    q.then = (ok: unknown, err: unknown) =>
      Promise.resolve({ data: rows, error: null }).then(ok as never, err as never);
    return q;
  };

  return { state, client: { from: () => makeQuery() } };
});

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', status: 'approved' }),
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));

import { GET as dashboardArticles } from '@/app/api/dashboard/articles/route';
import { buildArticleRow, generateUrlHash } from '@/lib/ingestion/rss';
import { classifyArticleFields } from '@/lib/ai/keyword-classifier';
import type { Entity, RssItem } from '@/types';

const entities = [{
  id: 'ent-anc', name: 'ANC', entity_type: 'political_party',
  active: true, keywords: ['ANC', 'African National Congress'],
}] as unknown as Entity[];

const rssItem = (over: Partial<RssItem> = {}): RssItem => ({
  title: 'ANC announces coalition talks',
  url: 'https://pub.example/anc-coalition',
  content: 'The ANC said talks would continue in parliament.',
  author: null,
  published_at: '2026-09-01T09:00:00.000Z',
  source_feed_id: 'feed-1', source_name: 'Publisher', source_tier: 1,
  ...over,
});

/** Exactly what the RSS run writes: classify, then build the insert row. */
const storedByRss = (item: RssItem, withEntities: Entity[] | null) => {
  const classification = withEntities
    ? classifyArticleFields(item.title, null, item.content, withEntities)
    : null;
  return {
    id: `id-${generateUrlHash(item.url).slice(0, 8)}`,
    created_at: '2026-09-01T09:00:01.000Z',
    ...buildArticleRow(item, 'feed-1', generateUrlHash(item.url), classification),
  };
};

const request = (qs = '') => new Request(`https://app.test/api/dashboard/articles${qs}`);

beforeEach(() => { h.state.rows = []; h.state.filters = []; });

describe('an RSS article stored by the run is visible on the dashboard', () => {
  it('carries entity_mentions out of the ingest write', () => {
    const row = storedByRss(rssItem(), entities);
    expect(row.platform).toBe('rss');
    expect(row.entity_mentions).toEqual([
      { entity_id: 'ent-anc', sentiment_score: 0, confidence: 0.3 },
    ]);
    expect(row.classifier_stage).toBe('keyword');
    expect(row.model_used).toBe('keyword-v1');
  });

  it('survives the dashboard filter chain and is returned', async () => {
    h.state.rows = [storedByRss(rssItem(), entities)];
    const body = await (await dashboardArticles(request())).json();
    expect(body.articles).toHaveLength(1);
    expect(body.articles[0].url).toBe('https://pub.example/anc-coalition');
    // The filters that matter really ran.
    expect(h.state.filters).toContain('not:entity_mentions:is');
    expect(h.state.filters).toContain('neq:entity_mentions');
  });

  it('is returned when the dashboard filters to the rss platform', async () => {
    h.state.rows = [storedByRss(rssItem(), entities)];
    const body = await (await dashboardArticles(request('?platforms=rss'))).json();
    expect(body.articles).toHaveLength(1);
  });

  it('the SAME article stored without classification is invisible', async () => {
    // The regression this package exists to close: ingestion succeeds, the
    // article is in the database, and nobody can see it.
    h.state.rows = [storedByRss(rssItem(), null)];
    const unclassified = h.state.rows[0]!;
    expect(unclassified.entity_mentions).toEqual([]);
    expect(unclassified.classifier_stage).toBe('unprocessed');

    const body = await (await dashboardArticles(request())).json();
    expect(body.articles).toHaveLength(0);
  });

  it('a non-political article is stored, marked no_match, and stays out of the feed', async () => {
    const item = rssItem({
      title: 'Quarterly freight volumes', url: 'https://pub.example/freight',
      content: 'Container throughput rose.',
    });
    const row = storedByRss(item, entities);
    expect(row.classifier_stage).toBe('no_match');
    h.state.rows = [row];
    const body = await (await dashboardArticles(request())).json();
    expect(body.articles).toHaveLength(0);
  });

  it('returns only the classified article when both are stored', async () => {
    h.state.rows = [
      storedByRss(rssItem(), entities),
      storedByRss(rssItem({ url: 'https://pub.example/other' }), null),
    ];
    const body = await (await dashboardArticles(request())).json();
    expect(body.articles.map((a: Row) => a.url)).toEqual(['https://pub.example/anc-coalition']);
  });
});

describe('the ingest and sweep classifiers cannot drift apart', () => {
  it('agree on stage, confidence and model for a matching article', async () => {
    const { KEYWORD_CONFIDENCE, KEYWORD_MODEL } = await import('@/lib/ai/keyword-classifier');
    const fields = classifyArticleFields('ANC statement', null, 'issued today', entities);
    expect(fields.classifier_stage).toBe('keyword');
    expect(fields.classifier_confidence).toBe(KEYWORD_CONFIDENCE);
    expect(fields.model_used).toBe(KEYWORD_MODEL);
  });

  it('agree on a no-match article', () => {
    const fields = classifyArticleFields('Freight volumes', null, 'containers', entities);
    expect(fields).toMatchObject({
      entity_mentions: [], classifier_stage: 'no_match',
      classifier_confidence: null, model_used: null,
    });
  });

  it('produce province tags without a database round trip', () => {
    const fields = classifyArticleFields(
      'ANC meets in Gauteng', null, 'Talks were held in Johannesburg.', entities);
    expect(Array.isArray(fields.province_tags)).toBe(true);
  });
});
