import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ScraperConfig } from '@/types';
const h = vi.hoisted(() => ({ entities: vi.fn(), classify: vi.fn(), get: vi.fn(), set: vi.fn(), redis: vi.fn(), upsert: vi.fn() }));
vi.mock('@/lib/ai/keyword-classifier', () => ({ loadEntities: h.entities, classifyArticle: h.classify }));
vi.mock('@upstash/redis', () => ({ Redis: class { constructor(config: unknown) { h.redis(config); } get = h.get; set = h.set; } }));
vi.mock('@/lib/scrapers/publisher-fetch', () => ({
  fetchPublisher: async (url: string, deadline: number) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(0, Math.min(15000, deadline - Date.now()))) });
    return { body: Buffer.from(await response.text()), status: response.status, cookies: [], contentType: response.headers.get('content-type') ?? '' };
  },
}));
import { scrapeSource } from '@/lib/scrapers/base-scraper';
const config: ScraperConfig = { name: 'Test', source_type: 'iec_scrape', feed_name: 'Official',
  listing_url: 'https://example.test/news', article_url_prefix: 'https://example.test',
  selectors: { article_links: 'a', title: 'h1', body: 'p', date: 'time' }, redis_prefix: 'test', dedup_ttl_hours: 24 };
const db = { from: () => ({ upsert: h.upsert }) } as unknown as SupabaseClient;
beforeEach(() => {
  vi.resetAllMocks();
  h.entities.mockResolvedValue([{ id: 'entity' }]);
  h.classify.mockReturnValue([{ entity_id: 'entity', confidence: 0.3, sentiment_score: 0 }]);
  h.get.mockResolvedValue(null); h.set.mockResolvedValue('OK');
  h.upsert.mockReturnValue({ select: async () => ({ data: [{ id: 'new' }], error: null }) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it('does not fetch when the shared deadline is already exhausted', async () => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const result = await scrapeSource(config, db, Date.now() - 1);
  expect(result.errors.join(' ')).toContain('SCRAPER_DEADLINE');
  expect(fetcher).not.toHaveBeenCalled();
  expect(h.upsert).not.toHaveBeenCalled();
});
it('reports selector or challenge pages with no article links as failures', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>Access challenge</html>')));
  expect((await scrapeSource(config, db)).errors).toContain('NO_ARTICLE_LINKS');
});
it('retries empty article content on a later run instead of caching a failed extraction', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response('<a href="/one">one</a>'))
    .mockResolvedValueOnce(new Response('<h1>News</h1>'))
    .mockResolvedValueOnce(new Response('<a href="/one">one</a>'))
    .mockResolvedValueOnce(new Response('<h1>News</h1><p>Recovered evidence</p>'));
  vi.stubGlobal('fetch', fetcher);
  const first = await scrapeSource(config, db);
  expect(first.errors.join(' ')).toContain('Empty content');
  expect(h.upsert).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
  expect((await scrapeSource(config, db)).articles_saved).toBe(1);
  expect(h.set).toHaveBeenCalledTimes(1);
});
it('does not silently discard every article when there are no entities', async () => {
  h.entities.mockResolvedValue([]); const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  expect((await scrapeSource(config, db)).errors.join(' ')).toContain('NO_ACTIVE_ENTITIES');
  expect(fetcher).not.toHaveBeenCalled();
});
it('bounds a stalled listing fetch to the remaining job time', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  })));
  const pending = scrapeSource(config, db, Date.now() + 50);
  await vi.advanceTimersByTimeAsync(51);
  expect((await pending).errors.join(' ')).toContain('Failed to fetch listing');
  expect(h.upsert).not.toHaveBeenCalled();
});
it('preserves previously enriched rows on replay and counts only returned inserts', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('<a href="/one">one</a>'))
    .mockResolvedValueOnce(new Response('<h1>News</h1><p>Evidence</p>'));
  vi.stubGlobal('fetch', fetcher);
  h.upsert.mockReturnValue({ select: async () => ({ data: [], error: null }) });
  const result = await scrapeSource(config, db);
  expect(h.upsert.mock.calls[0][1]).toEqual({ onConflict: 'url_hash', ignoreDuplicates: true });
  expect(result.articles_saved).toBe(0);
  expect(h.redis.mock.calls[0][0]).toMatchObject({ retry: { retries: 0 }, signal: expect.any(Function) });
});

it('extracts the current AGSA article title, publication date and body without navigation or metadata', async () => {
  const { AGSA_CONFIG } = await import('@/lib/scrapers/agsa');
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('<a href="https://www.agsa.co.za/news/example">Statement</a>'))
    .mockResolvedValueOnce(new Response('<h2>Navigation heading</h2><article><div class="column-header-inner"><h2>Media statements</h2></div><div class="column-block"><h3>Municipal accountability</h3><div class="card-meta"><p>Posted in Media statements on 2 Jul 2026</p></div><p>Municipal audit evidence.</p><ul><li>Accountability action.</li></ul></div></article>')));
  const result = await scrapeSource(AGSA_CONFIG, db);
  expect(result.errors).toEqual([]);
  expect(result.articles_saved).toBe(1);
  const saved = h.upsert.mock.calls[0][0];
  expect(saved.title).toBe('Municipal accountability');
  expect(saved.published_at).toBe('2026-07-02T00:00:00.000Z');
  expect(saved.content).toContain('Municipal audit evidence.');
  expect(saved.content).toContain('Accountability action.');
  expect(saved.content).not.toContain('Posted in');
  expect(saved.content).not.toContain('Navigation heading');
});

it('rejects invalid AGSA calendar dates', async () => {
  const { agsaPublicationDate } = await import('@/lib/scrapers/agsa');
  expect(agsaPublicationDate('Posted in Media statements on 31 Feb 2026')).toBeNull();
  expect(agsaPublicationDate('Unknown date')).toBeNull();
});
