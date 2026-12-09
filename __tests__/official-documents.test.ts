import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { parseGazetteIndex, parseGazettePdfLinks, parseCommissionCatalogue, commissionDownloadUrl, commissionSigningUrl, sha256 } from '@/lib/official-documents/catalogues';
import { publisherUrl, COMMISSION_CATALOGUE } from '@/lib/official-documents/http';
import { extractPhysicalPages } from '@/lib/official-documents/paged-pdf';

describe('official document catalogue provenance', () => {
  const row = (date = '2026-10-09T12:00:00Z') => `<table><tbody><tr><td><div class="gazettetitle"><a href="/documents/notices/example">A notice</a><time datetime="2026-12-07">Comment deadline</time></div></td><td class="views-field-field-gcisdoc-document-date"><time datetime="${date}"></time></td></tr></tbody></table>`;
  it('uses the publication column rather than a future comment deadline', () => {
    const [record] = parseGazetteIndex(row());
    expect(record.metadata.publication_date).toBe('2026-10-09');
    expect(record.metadata.date_basis).toBe('publisher_index');
  });
  it('deduplicates original links and rejects incomplete or changed index shapes', () => {
    const href = '/sites/default/files/notice.pdf';
    expect(parseGazettePdfLinks(`<a href="${href}">PDF</a><a href="${href}">PDF</a>`)).toEqual(['https://www.gov.za'+href]);
    expect(() => parseGazetteIndex('<table/>')).toThrow('GAZETTE_INDEX_EMPTY');
    expect(() => parseGazetteIndex(row('2026-02-30'))).toThrow();
    expect(() => parseGazettePdfLinks('<a href="https://elsewhere.test/a.pdf">PDF</a>')).toThrow('OFFICIAL_HOST_BLOCKED');
  });
  it('keeps undated commission documents undated and preserves the native ID and file reference', () => {
    const [record] = parseCommissionCatalogue([{ id:'6dce8ed3-fe74-434f-9b80-42ecb9626242', title:'Announcement',
      category:'media_statement', document_date:null, file_path:'original.pdf', created_at:'2026-10-11' }]);
    expect(record.metadata.publication_date).toBeNull();
    expect(record.metadata.date_basis).toBe('unknown');
    expect(record.native_id).toBe('6dce8ed3-fe74-434f-9b80-42ecb9626242');
    expect(record.metadata.file_path).toBe('original.pdf');
    expect(record.metadata_sha256).toBe(sha256(JSON.stringify(record.metadata)));
  });
  it('does not collect a different commission category or an escaping file reference', () => {
    const row = { id:'6dce8ed3-fe74-434f-9b80-42ecb9626242', title:'Announcement', category:'media', file_path:'../private.pdf' };
    expect(() => parseCommissionCatalogue([row])).toThrow('COMMISSION_FILE_REFERENCE_MISSING');
    expect(() => parseCommissionCatalogue([{...row,category:'private'}])).toThrow('COMMISSION_ROW_INVALID');
  });
  it('resolves the public viewer download path and binds it to the original file reference', () => {
    expect(commissionSigningUrl('Reminder FRIDAY, 8 MAY.pdf')).toBe(COMMISSION_CATALOGUE+'/storage/v1/object/sign/documents/Reminder%20FRIDAY,%208%20MAY.pdf');
    const url=commissionDownloadUrl('/object/sign/documents/media notice.pdf?token=fixture','media notice.pdf');
    expect(url).toBe(COMMISSION_CATALOGUE+'/storage/v1/object/sign/documents/media%20notice.pdf?token=fixture');
    expect(() => commissionDownloadUrl('/object/sign/documents/other.pdf?token=fixture','media notice.pdf')).toThrow();
    expect(() => commissionDownloadUrl('https://elsewhere.test/file.pdf?token=fixture','media notice.pdf')).toThrow();
  });
  it('blocks unapproved hosts, transport, credentials and ports', () => {
    expect(publisherUrl(`${COMMISSION_CATALOGUE}/rest/v1/documents`).origin).toBe(COMMISSION_CATALOGUE);
    const insecure = new URL('https://www.gov.za/file.pdf'); insecure.protocol = 'http:';
    for (const url of [insecure.href,'https://www.gov.za.evil.test/file.pdf',
      'https://user:secret@www.gov.za/file.pdf','https://www.gov.za:444/file.pdf','https://127.0.0.1/file.pdf']) {
      expect(() => publisherUrl(url)).toThrow();
    }
  });
});

// Extraction runs in a worker with its own 10 s budget. The test limit sits above that budget so
// that under full-suite load only the extractor's own deadline can fail a test, not vitest's 5 s default.
describe('bounded PDF extraction with physical pages', { timeout: 20_000 }, () => {
  it('preserves both complete pages and their physical ordering', async () => {
    const bytes = readFileSync(new URL('./fixtures/official-two-pages.pdf', import.meta.url));
    const extracted = await extractPhysicalPages(bytes, Date.now() + 10_000);
    expect(extracted.page_count).toBe(2);
    expect(extracted.pages.map(page => page.physical_page)).toEqual([1,2]);
    expect(extracted.pages[0].text).toContain('FIRST PHYSICAL PAGE');
    expect(extracted.pages[1].text).toContain('SECOND PHYSICAL PAGE');
    expect(extracted.status).toBe('ready_for_review');
  });
  it('rejects HTML masquerading as a PDF and honours an expired deadline', async () => {
    await expect(extractPhysicalPages(Buffer.from('<html>login</html>'), Date.now()+1000)).rejects.toThrow('OFFICIAL_PDF_INVALID');
    await expect(extractPhysicalPages(Buffer.from('%PDF-1.7'), Date.now()-1)).rejects.toThrow('OFFICIAL_DEADLINE');
  });
  it('reports extraction failure rather than storing a partial page claim', async () => {
    await expect(extractPhysicalPages(Buffer.from('%PDF-1.7 broken'), Date.now()+10_000)).rejects.toThrow('PDF_EXTRACTION_FAILED');
  });
  it('terminates parsing when the worker exceeds its real wall-clock budget', async () => {
    const bytes = readFileSync(new URL('./fixtures/official-two-pages.pdf', import.meta.url));
    const start=Date.now();
    await expect(extractPhysicalPages(bytes,start+2)).rejects.toThrow('PDF_EXTRACTION_TIMEOUT');
    expect(Date.now()-start).toBeLessThan(1000);
  });
});

// Every case clears the module registry and imports the route afresh. The first cold import of
// the route and next/server costs ~0.5 s alone but several seconds under full-suite load, which
// is what timed out. Warm the transform cache once, outside any case (the route module only
// declares functions on import), so each case measures the route, not module loading.
describe('official collector authorization and independent source failures', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await import('@/app/api/ingest/official-documents/route');
    await import('next/server');
  }, 120_000);
  beforeEach(() => vi.resetModules());
  it.each([
    { age: 0, parked: 0, health: 'warning' },
    { age: 24, parked: 0, health: 'warning' },
    { age: 25, parked: 0, health: 'degraded' },
    { age: null, parked: 3, health: 'healthy' },
  ])('reports $health with oldest non-parked age $age and $parked parked', async ({age, parked, health}) => {
    vi.doMock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
    vi.doMock('@/lib/cron/scheduled-work', () => ({ scheduledWork: (_key: string,_ttl: number,run: (db: object,end: number,ledger: object) => unknown) =>
      run({}, Date.now()+200_000, { rpc: async () => ({data:0,error:null}) }) }));
    vi.doMock('@/lib/official-documents/collect', () => ({ OFFICIAL_SOURCES:['govza-notices'],
      collectOfficialSource: async () => ({source:'govza-notices', pending:4, oldest_due_age_hours:age, parked, failed:0, codes:[], versions_saved:0}) }));
    const { GET } = await import('@/app/api/ingest/official-documents/route');
    const { NextRequest } = await import('next/server');
    const response = await GET(new NextRequest('https://app.test/api/ingest/official-documents'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({health,oldest_due_age_hours:age,documents_parked:parked});
  });
  it('denies an unauthorised request before creating a database client', async () => {
    const work = vi.fn();
    vi.doMock('@/lib/auth/cron', () => ({ verifyCronSecret: () => false }));
    vi.doMock('@/lib/cron/scheduled-work', () => ({ scheduledWork: work }));
    const { GET } = await import('@/app/api/ingest/official-documents/route');
    const { NextRequest } = await import('next/server');
    const response = await GET(new NextRequest('https://app.test/api/ingest/official-documents'));
    expect(response.status).toBe(401); expect(work).not.toHaveBeenCalled();
  });
  it('refuses local OCR before the ledger or the publisher can run', async () => {
    const work = vi.fn();
    const collect = vi.fn();
    vi.doMock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
    vi.doMock('@/lib/cron/scheduled-work', () => ({ scheduledWork: work }));
    vi.doMock('@/lib/official-documents/collect', () => ({
      OFFICIAL_SOURCES: ['govza-notices'], collectOfficialSource: collect,
    }));
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
    vi.stubEnv('OFFICIAL_OCR_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    try {
      const { GET } = await import('@/app/api/ingest/official-documents/route');
      const { NextRequest } = await import('next/server');
      const response = await GET(new NextRequest('http://127.0.0.1:3000/api/ingest/official-documents'));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'LOCAL_STORAGE_OCR_DISABLED' });
      expect(work).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes the loopback guard to scheduled work and leaves the OCR sweep off', async () => {
    const root = await mkdtemp(join(tmpdir(), 'official-route-'));
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const work = vi.fn(async (_key: string, _ttl: number, run: (db: object, end: number, ledger: object) => unknown,
      databaseFetch: typeof fetch) => {
      await expect(databaseFetch('https://non-local.example/rest/v1/')).rejects.toThrow('LOCAL_STORAGE_DATABASE_REQUIRED');
      await databaseFetch('http://127.0.0.1:54321/rest/v1/');
      return run({}, Date.now() + 200_000, {});
    });
    const sweep = vi.fn();
    vi.doMock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
    vi.doMock('@/lib/cron/scheduled-work', () => ({ scheduledWork: work }));
    vi.doMock('@/lib/official-documents/collect', () => ({ OFFICIAL_SOURCES: [] }));
    vi.doMock('@/lib/official-documents/ocr', () => ({ ocrDeps: vi.fn(), sweepOfficialOcr: sweep }));
    vi.stubGlobal('fetch', transport);
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
    vi.stubEnv('OPENPULSE_LOCAL_STORAGE_ROOT', root);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    try {
      const { GET } = await import('@/app/api/ingest/official-documents/route');
      const { NextRequest } = await import('next/server');
      const response = await GET(new NextRequest('http://127.0.0.1:3000/api/ingest/official-documents'));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ health: 'healthy', ocr: null });
      expect(work).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:54321/rest/v1/', { redirect: 'error' });
      expect(sweep).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@/lib/official-documents/ocr');
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('makes a failed publisher visible while retaining the other source receipt', async () => {
    vi.doMock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
    vi.doMock('@/lib/cron/scheduled-work', () => ({ scheduledWork: (_job: string, _window: number, work: (db: object, deadline: number)=>Promise<Response>) => work({},Date.now()+200_000) }));
    vi.doMock('@/lib/official-documents/collect', () => ({ OFFICIAL_SOURCES:['govza-notices','madlanga-media'],
      collectOfficialSource: (_db: object,source: string) => source === 'govza-notices' ? Promise.reject(new Error('private upstream body')) :
        Promise.resolve({ source,versions_saved:1,failed:0,parked:0,codes:[],pending:0 }) }));
    const { GET } = await import('@/app/api/ingest/official-documents/route');
    const { NextRequest } = await import('next/server');
    const response = await GET(new NextRequest('https://app.test/api/ingest/official-documents'));
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body.health).toBe('degraded'); expect(body.sources_failed).toBe(1);
    expect(body.failedSources).toContainEqual({source:'govza-notices',code:'SOURCE_COLLECTION_FAILED'});
    expect(body.versions_saved).toBe(1); expect(JSON.stringify(body)).not.toContain('private upstream body');
  });
});

it('excludes commission media recordings from PDF downloads', async () => {
  const {officialDownloads} = await import('@/lib/official-documents/catalogues');
  expect(await officialDownloads({source_key:'madlanga-media',native_id:'fixture',metadata_sha256:'a'.repeat(64),
    metadata:{title:'Recording',source_url:'https://example.test',listing_url:'https://example.test',
      publication_date:null,date_basis:'unknown',file_path:'recording.mp4'}}, Date.now()+1000)).toEqual([]);
});
