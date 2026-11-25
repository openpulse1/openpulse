import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { documentJobId } from '@/azure/scheduler/src/lib/document-job';
import { derivativePages, ocrJob, OCR_PARSER_VERSION, sweepOfficialOcr, type OcrDeps, type OcrVersion } from '@/lib/official-documents/ocr';

const sha = createHash('sha256').update('scan').digest('hex');
const version = (over: Partial<OcrVersion> = {}): OcrVersion => ({ source_key: 'madlanga-media', native_id: 'doc-1', raw_sha256: sha,
  metadata_sha256: 'm1', download_reference: 'documents/a.pdf', metadata: { title: 'Scan' }, storage_bucket: 'official-source-archive',
  storage_path: `sha256/${sha}.pdf`, size_bytes: 10, page_count: 2, ...over });
const derivative = (pages: unknown[], source = sha, jobPages = [1, 2]) =>
  Buffer.from(JSON.stringify({ sourceSha256: source, pages: jobPages, result: { pages } }));
const scanned = [{ pageNumber: 1, lines: [{ content: 'MEDIA STATEMENT 20 April 2026' }, { content: 'The Task Team is not a structure.' }] },
  { pageNumber: 2, lines: [] }];

function deps(over: Partial<OcrDeps> & { rows?: OcrVersion[] } = {}) {
  const inserted: Record<string, unknown>[] = [];
  const queued: string[] = [];
  const requests = new Map<string, number>();
  let clock = 1_000_000;
  const d: OcrDeps = {
    pendingVersions: async () => over.rows ?? [version()],
    insertVersion: async row => { inserted.push(row); },
    derivative: async () => null,
    lastRequest: async id => requests.get(id) ?? null,
    recordRequest: async (id, at) => { requests.set(id, at); },
    enqueue: async (_job, id) => { queued.push(id); },
    now: () => clock,
    ...over,
  };
  return { d, inserted, queued, advance: (ms: number) => { clock += ms; } };
}

describe('official document OCR', () => {
  it('builds an archive-origin job only for archived PDFs within the page limit', () => {
    expect(ocrJob(version())).toEqual({ version: 1, sha256: sha, pages: [1, 2], origin: 'official-archive' });
    expect(ocrJob(version({ page_count: 21 }))).toBeNull();
    expect(ocrJob(version({ page_count: null }))).toBeNull();
    expect(ocrJob(version({ storage_path: 'elsewhere/x.pdf' }))).toBeNull();
  });

  it('queues once, then waits a day before asking again', async () => {
    const f = deps();
    const job = ocrJob(version())!;
    expect((await sweepOfficialOcr(f.d, Date.now() + 60_000)).queued).toBe(1);
    expect(f.queued).toEqual([documentJobId(job)]);
    f.advance(3_600_000);
    expect((await sweepOfficialOcr(f.d, Date.now() + 60_000)).queued).toBe(0);
    f.advance(24 * 3_600_000);
    expect((await sweepOfficialOcr(f.d, Date.now() + 60_000)).queued).toBe(1);
  });

  it('ingests finished text as a new version without touching the scanned one', async () => {
    const f = deps({ derivative: async () => derivative(scanned) });
    const result = await sweepOfficialOcr(f.d, Date.now() + 60_000);
    expect(result).toMatchObject({ ingested: 1, queued: 0, codes: [] });
    expect(f.queued).toEqual([]);
    expect(f.inserted[0]).toMatchObject({ native_id: 'doc-1', raw_sha256: sha, parser_version: OCR_PARSER_VERSION,
      extraction_status: 'ready_for_review', page_count: 2 });
    expect(f.inserted[0].pages).toEqual([{ physical_page: 1, text: 'MEDIA STATEMENT 20 April 2026\nThe Task Team is not a structure.' },
      { physical_page: 2, text: '' }]);
  });

  it('one OCR job serves duplicate rows of the same scan', async () => {
    const f = deps({ rows: [version(), version({ native_id: 'doc-2' })], derivative: async () => derivative(scanned) });
    expect((await sweepOfficialOcr(f.d, Date.now() + 60_000)).ingested).toBe(2);
    expect(new Set(f.inserted.map(row => row.native_id))).toEqual(new Set(['doc-1', 'doc-2']));
  });

  it('marks blank OCR output as failed rather than readable', async () => {
    const f = deps({ derivative: async () => derivative([{ pageNumber: 1, lines: [{ content: '—' }] }, { pageNumber: 2 }]) });
    await sweepOfficialOcr(f.d, Date.now() + 60_000);
    expect(f.inserted[0].extraction_status).toBe('extraction_failed');
  });

  it('refuses a derivative for another file, other pages or unknown page numbers', () => {
    const job = ocrJob(version())!;
    expect(() => derivativePages(derivative(scanned, 'f'.repeat(64)), job)).toThrow('OCR_DERIVATIVE_MISMATCH');
    expect(() => derivativePages(derivative(scanned, sha, [1]), job)).toThrow('OCR_DERIVATIVE_MISMATCH');
    expect(() => derivativePages(derivative([{ pageNumber: 3, lines: [] }]), job)).toThrow('OCR_DERIVATIVE_MISMATCH');
    expect(() => derivativePages(derivative([{ pageNumber: 1, lines: [{ content: 7 }] }]), job)).toThrow('OCR_DERIVATIVE_MISMATCH');
  });

  it('reports a failed step by code and carries on with the next scan', async () => {
    const other = createHash('sha256').update('other').digest('hex');
    const f = deps({ rows: [version(), version({ native_id: 'doc-9', raw_sha256: other, storage_path: `sha256/${other}.pdf` })] });
    let first = true;
    f.d.enqueue = async (_job, id) => { if (first) { first = false; throw new Error('OCR_ENQUEUE_FAILED'); } f.queued.push(id); };
    const result = await sweepOfficialOcr(f.d, Date.now() + 60_000);
    expect(result.codes).toEqual(['OCR_ENQUEUE_FAILED']);
    expect(result.queued).toBe(1);
  });

  it('stops before the deadline guard', async () => {
    const f = deps();
    expect((await sweepOfficialOcr(f.d, f.d.now() + 10_000)).queued).toBe(0);
  });
});
