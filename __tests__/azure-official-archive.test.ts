import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ create: vi.fn(), download: vi.fn(), discover: vi.fn(), downloads: vi.fn(), fetch: vi.fn(), extract: vi.fn(), storage: vi.fn() }));
vi.mock('@/lib/storage/blob', () => ({ createObjectIfAbsent: h.create, downloadObject: h.download }));
vi.mock('@/lib/official-documents/catalogues', async original => ({
  ...await original<typeof import('@/lib/official-documents/catalogues')>(), discoverOfficial: h.discover, officialDownloads: h.downloads,
}));
vi.mock('@/lib/official-documents/http', () => ({ publisherFetch: h.fetch }));
vi.mock('@/lib/official-documents/paged-pdf', () => ({ extractPhysicalPages: h.extract, PHYSICAL_PARSER_VERSION: 'fixture' }));
import { archiveForVerification, collectOfficialSource, OFFICIAL_ARCHIVE_BUCKET } from '@/lib/official-documents/collect';
import { sha256, type OfficialRecord } from '@/lib/official-documents/catalogues';

const bytes = Buffer.from('%PDF-1.7 complete retained source');
const prefix = '_b2c-verify/20261029T000000Z';
const hash = sha256(bytes);

beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'azure-blob');
  h.create.mockResolvedValue('created'); h.download.mockResolvedValue(bytes);
  h.storage.mockImplementation(() => { throw new Error('Unexpected Supabase Storage call'); });
});
afterEach(() => vi.unstubAllEnvs());

describe('immutable Azure official-source archive', () => {
  it('creates the original without a download or overwrite', async () => {
    expect(await archiveForVerification(bytes, prefix)).toEqual({ hash, path: `${prefix}/sha256/${hash}.pdf` });
    expect(h.create).toHaveBeenCalledWith(OFFICIAL_ARCHIVE_BUCKET, `${prefix}/sha256/${hash}.pdf`, bytes, 'application/pdf');
    expect(h.download).not.toHaveBeenCalled();
  });

  it('accepts an existing original only after verifying its bytes', async () => {
    h.create.mockResolvedValue('exists');
    await expect(archiveForVerification(bytes, prefix)).resolves.toMatchObject({ hash });
    expect(h.download).toHaveBeenCalledWith(OFFICIAL_ARCHIVE_BUCKET, `${prefix}/sha256/${hash}.pdf`);
  });

  it('fails a stored-content mismatch without overwriting it', async () => {
    h.create.mockResolvedValue('exists'); h.download.mockResolvedValue(Buffer.from('%PDF different bytes'));
    await expect(archiveForVerification(bytes, prefix)).rejects.toThrow('OFFICIAL_ARCHIVE_FAILED');
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('reconciles an uncertain creation against the immutable stored original', async () => {
    h.create.mockRejectedValue(new Error('Transport outcome unknown'));
    await expect(archiveForVerification(bytes, prefix)).resolves.toMatchObject({ hash });
    expect(h.download).toHaveBeenCalledTimes(1);
  });

  it('limits the verification seam to its own prefix and Azure mode', async () => {
    await expect(archiveForVerification(bytes, 'sha256')).rejects.toThrow('INVALID_ARCHIVE_VERIFICATION_PREFIX');
    await expect(archiveForVerification(bytes, '_b2c-verify/../other')).rejects.toThrow('INVALID_ARCHIVE_VERIFICATION_PREFIX');
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'supabase');
    await expect(archiveForVerification(bytes, prefix)).rejects.toThrow('INVALID_ARCHIVE_VERIFICATION_PREFIX');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('keeps production database bucket and content-addressed path unchanged', async () => {
    const record: OfficialRecord = { source_key: 'govza-notices', native_id: '1', metadata_sha256: '1'.repeat(64),
      metadata: { title: 'Notice', source_url: 'https://www.gov.za/documents/notices/1', listing_url: 'https://www.gov.za/documents/notices', publication_date: '2026-10-09', date_basis: 'publisher_index' } };
    h.discover.mockResolvedValue({ records: [record] });
    h.downloads.mockResolvedValue([{ download: record.metadata.source_url, reference: record.metadata.source_url }]);
    h.fetch.mockResolvedValue(bytes);
    h.extract.mockResolvedValue({ page_count: 1, pages: [{ physical_page: 1, text: 'Complete page' }], status: 'ready_for_review' });
    const versions: Array<Record<string, unknown>> = [];
    let pending = true;
    const db = { rpc: async () => ({ error: null }), storage: { from: h.storage }, from: (table: string) => {
      const response = () => ({ data: table === 'official_document_sources' && pending ? [record] : [], count: 0, error: null });
      const query = { select: () => query, eq: () => query, lte: () => query, order: () => query, limit: () => query,
        match: () => query, update: () => { pending = false; return query; }, maybeSingle: async () => ({ data: null, error: null }), single: async () => ({ data: { consecutive_failures: 1 }, error: null }),
        upsert: async (row: Record<string, unknown>) => { versions.push(row); return { error: null }; },
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(response()).then(resolve) };
      return query;
    } };
    const result = await collectOfficialSource(db as unknown as SupabaseClient, 'govza-notices', Date.now() + 200_000);
    expect(result).toMatchObject({ versions_saved: 1, failed: 0 });
    expect(versions[0]).toMatchObject({ storage_bucket: 'official-source-archive', storage_path: `sha256/${hash}.pdf`, raw_sha256: hash, size_bytes: bytes.length });
    expect(h.create).toHaveBeenCalledWith('official-source-archive', `sha256/${hash}.pdf`, bytes, 'application/pdf');
    expect(h.storage).not.toHaveBeenCalled();
  });
});
