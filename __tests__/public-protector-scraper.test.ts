import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ fetch: vi.fn(), pdf: vi.fn(), entities: vi.fn(), classify: vi.fn(),
  lookup: vi.fn(), upsert: vi.fn(), get: vi.fn(), set: vi.fn() }));
vi.mock('@/lib/scrapers/publisher-fetch', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/scrapers/publisher-fetch')>(), fetchPublisher: h.fetch,
}));
vi.mock('@/lib/knowledge/parse-pdf', () => ({ parsePDF: h.pdf }));
vi.mock('@/lib/ai/keyword-classifier', () => ({ loadEntities: h.entities, classifyArticle: h.classify }));
vi.mock('@upstash/redis', () => ({ Redis: class { get = h.get; set = h.set; } }));

import { scrapeSource } from '@/lib/scrapers/base-scraper';
import { discoverPublicProtectorArticles, fetchPublicProtectorArticle } from '@/lib/scrapers/public-protector';
import { PUBLIC_PROTECTOR_ARCHIVE_URL } from '@/lib/scrapers/publisher-fetch';
import { SCRAPER_CONFIGS } from '@/lib/scrapers/configs';

const config = SCRAPER_CONFIGS.find(item => item.source_type === 'pp_scrape')!;
const db = { from: () => ({ select: () => ({ in: h.lookup }), upsert: h.upsert }) } as unknown as SupabaseClient;
const pdfUrl = 'https://storage.googleapis.com/sagov-ppsa-prod-cms-media/uploads/briefing/statement.pdf';
const media = (overrides: Record<string, unknown> = {}) => ({
  id: 2260, title: 'Public Protector media briefing', slug: 'media-briefing-1-october-2026',
  category: 'Media Statement', publicationDate: '2026-10-01', publishedAt: '2026-10-02T16:52:16.385Z',
  legacyAliases: [] as string[], body: null, summary: 'A summary is not the statement.',
  document: { url: pdfUrl, name: 'statement.pdf', mime: 'application/pdf' }, ...overrides,
});
const page = (data: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify({ data })),
  contentType: 'application/json; charset=utf-8', cookies: [] });
const file = (text = '%PDF-fixture', contentType = 'application/pdf') => ({
  status: 200, body: Buffer.from(text), contentType, cookies: [],
});
const deadline = () => Date.now() + 200_000;

beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-05T12:00:00Z'));
  h.entities.mockResolvedValue([{ id: 'entity' }]);
  h.classify.mockReturnValue([{ entity_id: 'entity', confidence: 0.3, sentiment_score: 0 }]);
  h.lookup.mockResolvedValue({ data: [], error: null });
  h.get.mockResolvedValue(null); h.set.mockResolvedValue('OK');
  h.upsert.mockReturnValue({ select: async () => ({ data: [{ id: 'new' }], error: null }) });
  h.pdf.mockResolvedValue({ text: 'Substantive Public Protector statement about municipal accountability.', pageCount: 1 });
});
afterEach(() => { vi.useRealTimers(); });

describe('Public Protector public archive', () => {
  it('orders by original statement date and collapses repeated canonical URLs', async () => {
    const old = media({ slug: 'old-statement', publicationDate: '2026-08-13', publishedAt: '2026-10-04T12:00:00Z',
      legacyAliases: ['content/old-statement', 'node/2952'] });
    h.fetch.mockResolvedValue(page([old, media(), old]));
    const result = await discoverPublicProtectorArticles(deadline());
    expect(result.map(item => item.slug)).toEqual(['media-briefing-1-october-2026', 'old-statement']);
    expect(result[0].publishedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(result[1].legacyUrls).toContain('https://www.pprotect.org/?q=content/old-statement');
    expect(result[1].legacyUrls).toContain('https://www.pprotect.org/?q=content%2Fold-statement');
    expect(h.fetch).toHaveBeenCalledWith(PUBLIC_PROTECTOR_ARCHIVE_URL, deadline());
  });

  it.each([
    { title: '' }, { slug: '../admin' }, { publicationDate: null }, { publicationDate: '2026-02-30' },
    { publicationDate: '2099-01-01' }, { category: 'Speech' }, { publishedAt: null },
    { legacyAliases: ['https://unrelated.example/story'] },
  ])('rejects invalid or unpublished records without substituting migration timestamps: %j', async change => {
    h.fetch.mockResolvedValue(page([media(change)]));
    await expect(discoverPublicProtectorArticles(deadline())).rejects.toThrow();
    expect(h.pdf).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, body: Buffer.from('<div id="root"></div>'), contentType: 'text/html' },
    { status: 200, body: Buffer.from('{broken'), contentType: 'application/json' },
    page({ items: [] }), page(Array.from({ length: 21 }, () => media())),
  ])('rejects shell pages and malformed or over-limit archive responses', async response => {
    h.fetch.mockResolvedValue(response);
    await expect(discoverPublicProtectorArticles(deadline())).rejects.toThrow('PUBLISHER_ARCHIVE_INVALID');
  });

  it('retains HTTP failure identity', async () => {
    h.fetch.mockResolvedValue(page([], 503));
    await expect(discoverPublicProtectorArticles(deadline())).rejects.toThrow('PUBLISHER_HTTP_503');
  });

  it('never fetches after the shared deadline', async () => {
    await expect(discoverPublicProtectorArticles(Date.now())).rejects.toThrow('SCRAPER_DEADLINE');
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe('Public Protector body extraction and persistence', () => {
  it('fetches and stores the PDF statement with a canonical citation URL and original date', async () => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(file());
    const result = await scrapeSource(config, db, deadline());
    expect(result).toMatchObject({ articles_found: 1, articles_matched: 1, articles_saved: 1, errors: [] });
    expect(h.pdf).toHaveBeenCalledWith(Buffer.from('%PDF-fixture'));
    expect(h.upsert.mock.calls[0][0]).toMatchObject({
      url: 'https://www.pprotect.org/media-centre/media-briefing-1-october-2026',
      content: 'Substantive Public Protector statement about municipal accountability.',
      published_at: '2026-10-01T00:00:00.000Z', source_name: 'Office of the Public Protector',
    });
    expect(h.upsert.mock.calls[0][1]).toEqual({ onConflict: 'url_hash', ignoreDuplicates: true });
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([
      PUBLIC_PROTECTOR_ARCHIVE_URL,
      'https://ppsa-backend-1001460680037.africa-south1.run.app/api/v1/content/archive/media?slug=media-briefing-1-october-2026', pdfUrl,
    ]);
  });

  it('uses the full detail body, strips executable markup and separates paragraphs', async () => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media({
      body: '<script>hidden()</script><style>hidden</style><p>First paragraph.</p><p>Second paragraph.</p>',
    })]));
    expect((await scrapeSource(config, db, deadline())).errors).toEqual([]);
    expect(h.upsert.mock.calls[0][0].content).toBe('First paragraph. Second paragraph.');
    expect(h.pdf).not.toHaveBeenCalled();
  });

  it.each([
    'https://www.pprotect.org/?q=content/old-statement',
    'https://www.pprotect.org/?q=content%2Fold-statement',
    'https://www.pprotect.org/content/old-statement',
    'https://www.pprotect.org/media-centre/old-statement',
  ])('preserves existing articles at canonical or legacy URLs: %s', async url => {
    h.fetch.mockResolvedValue(page([media({ slug: 'old-statement', legacyAliases: ['content/old-statement'] })]));
    const hash = createHash('sha256').update(url).digest('hex');
    h.lookup.mockResolvedValue({ data: [{ url_hash: hash }], error: null });
    const result = await scrapeSource(config, db, deadline());
    expect(result).toMatchObject({ articles_found: 1, articles_saved: 0, errors: [] });
    expect(h.lookup.mock.calls[0][1]).toContain(hash);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('batches duplicate lookups at 200 hashes so a full archive page stays within the Data API URL limit', async () => {
    const items = Array.from({ length: 20 }, (_, i) => media({ slug: `statement-${i}`,
      legacyAliases: Array.from({ length: 20 }, (_, j) => `node/${i * 100 + j}`) }));
    h.fetch.mockResolvedValue(page(items));
    const known = createHash('sha256').update('https://www.pprotect.org/node/1919').digest('hex');
    h.lookup.mockImplementation(async (_column: string, values: string[]) =>
      ({ data: values.includes(known) ? [{ url_hash: known }] : [], error: null }));
    await scrapeSource(config, db, deadline());
    const batches = h.lookup.mock.calls.map(([, values]) => values as string[]);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.every(b => b.length <= 200)).toBe(true);
    const all = batches.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toContain(known);
    expect(all.length).toBeGreaterThan(1000);
  });

  it('fails visibly if migration duplicate lookup fails', async () => {
    h.fetch.mockResolvedValue(page([media()]));
    h.lookup.mockResolvedValue({ data: null, error: { message: 'unavailable' } });
    expect((await scrapeSource(config, db, deadline())).errors.join(' ')).toContain('PUBLISHER_DEDUP_LOOKUP_FAILED');
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('does not cache a failed PDF fetch, and recovers when the same statement becomes available', async () => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media()]))
      .mockResolvedValueOnce({ ...file(), status: 503 });
    expect((await scrapeSource(config, db, deadline())).errors.join(' ')).toContain('PUBLISHER_HTTP_503');
    expect(h.set).not.toHaveBeenCalled(); expect(h.upsert).not.toHaveBeenCalled();
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(file());
    expect((await scrapeSource(config, db, deadline())).articles_saved).toBe(1);
  });

  it('reports an empty archive as an extraction failure', async () => {
    h.fetch.mockResolvedValue(page([]));
    expect((await scrapeSource(config, db, deadline())).errors).toContain('NO_ARTICLE_LINKS');
  });

  it.each([
    file('not a PDF'), file('%PDF-fixture', 'text/html'),
  ])('rejects mislabeled or invalid attachments', async attachment => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(attachment);
    expect((await scrapeSource(config, db, deadline())).errors.join(' ')).toContain('PUBLISHER_PDF_INVALID');
    expect(h.pdf).not.toHaveBeenCalled(); expect(h.upsert).not.toHaveBeenCalled(); expect(h.set).not.toHaveBeenCalled();
  });

  it.each(['https://127.0.0.1/statement.pdf', 'https://storage.googleapis.com/other-bucket/statement.pdf'])('rejects unsafe attachment URLs before fetching them', async url => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media({ document: { url, mime: 'application/pdf' } })]));
    expect((await scrapeSource(config, db, deadline())).errors).toHaveLength(1);
    expect(h.fetch).toHaveBeenCalledTimes(2); expect(h.upsert).not.toHaveBeenCalled();
  });

  it('does not substitute a summary for a missing body or document', async () => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media({ document: { url: null, mime: null } })]));
    expect((await scrapeSource(config, db, deadline())).errors.join(' ')).toContain('PUBLISHER_CONTENT_MISSING');
    expect(h.upsert).not.toHaveBeenCalled(); expect(h.set).not.toHaveBeenCalled();
  });

  it('rejects a detail response belonging to a different statement', async () => {
    h.fetch.mockResolvedValueOnce(page([media()]));
    const [listed] = await discoverPublicProtectorArticles(deadline());
    h.fetch.mockResolvedValueOnce(page([media({ slug: 'wrong-statement' })]));
    await expect(fetchPublicProtectorArticle(listed, deadline())).rejects.toThrow('PUBLISHER_RECORD_INVALID');
  });

  it('does not insert or cache textless PDF extraction', async () => {
    h.fetch.mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(page([media()])).mockResolvedValueOnce(file());
    h.pdf.mockResolvedValue({ text: '', pageCount: 1 });
    expect((await scrapeSource(config, db, deadline())).errors.join(' ')).toContain('PUBLISHER_CONTENT_MISSING');
    expect(h.upsert).not.toHaveBeenCalled(); expect(h.set).not.toHaveBeenCalled();
  });
});
