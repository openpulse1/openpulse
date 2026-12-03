import type { SupabaseClient } from '@supabase/supabase-js';
import { DefaultAzureCredential } from '@azure/identity';
import { documentJobId, parseDocumentJob, type DocumentJob } from '@/azure/scheduler/src/lib/document-job';
import { MAX_DOCUMENT_CHARACTERS } from '@/lib/knowledge/limits';
import { sha256 } from './catalogues';
import type { PhysicalPage } from './paged-pdf';

/**
 * Scanned official PDFs (extraction_status `ocr_required`) are sent to the scheduler's Document
 * Intelligence worker, which reads the archived original and writes a derivative. A later run reads
 * that derivative and stores the text as a new version row; the pdf.js version is never changed.
 */
export const OCR_PARSER_VERSION = 'azure-di-prebuilt-read-2024-11-30-v1';
export const OCR_BATCH = 10;
const MAX_JOB_PAGES = 20;
const REQUEST_RETRY_MS = 24 * 3_600_000;
const QUEUE = 'document-extraction';

export interface OcrVersion {
  source_key: string; native_id: string; raw_sha256: string; metadata_sha256: string; download_reference: string;
  metadata: unknown; storage_bucket: string; storage_path: string; size_bytes: number; page_count: number | null;
}
export interface OcrSweepResult { pending: number; queued: number; ingested: number; skipped: number; codes: string[] }
export interface OcrDeps {
  pendingVersions(limit: number): Promise<OcrVersion[]>;
  insertVersion(row: Record<string, unknown>): Promise<void>;
  derivative(jobId: string): Promise<Buffer | null>;
  lastRequest(jobId: string): Promise<number | null>;
  recordRequest(jobId: string, at: number, first: boolean): Promise<void>;
  enqueue(job: DocumentJob, jobId: string): Promise<void>;
  now(): number;
}

export function ocrJob(version: Pick<OcrVersion, 'raw_sha256' | 'page_count' | 'storage_path'>): DocumentJob | null {
  const count = version.page_count;
  if (!count || count > MAX_JOB_PAGES || version.storage_path !== `sha256/${version.raw_sha256}.pdf`) return null;
  return parseDocumentJob({ version: 1, sha256: version.raw_sha256, pages: Array.from({ length: count }, (_, i) => i + 1),
    origin: 'official-archive' });
}

/** Read lines per page from a prebuilt-read analyzeResult; refuse anything that does not match the job. */
export function derivativePages(bytes: Buffer, job: DocumentJob): PhysicalPage[] {
  const parsed = JSON.parse(bytes.toString('utf8')) as { sourceSha256?: unknown; pages?: unknown; result?: { pages?: unknown } };
  const pages = parsed.result?.pages;
  if (parsed.sourceSha256 !== job.sha256 || JSON.stringify(parsed.pages) !== JSON.stringify(job.pages) || !Array.isArray(pages)) {
    throw new Error('OCR_DERIVATIVE_MISMATCH');
  }
  const byNumber = new Map<number, string>();
  for (const page of pages as Array<{ pageNumber?: unknown; lines?: unknown }>) {
    if (!Number.isInteger(page.pageNumber) || !job.pages.includes(page.pageNumber as number) || byNumber.has(page.pageNumber as number)
      || (page.lines !== undefined && !Array.isArray(page.lines))) throw new Error('OCR_DERIVATIVE_MISMATCH');
    const lines = ((page.lines ?? []) as Array<{ content?: unknown }>).map(line => {
      if (typeof line.content !== 'string') throw new Error('OCR_DERIVATIVE_MISMATCH');
      return line.content;
    });
    byNumber.set(page.pageNumber as number, lines.join('\n'));
  }
  const result = job.pages.map(n => ({ physical_page: n, text: byNumber.get(n) ?? '' }));
  if (result.reduce((sum, page) => sum + page.text.length, 0) > MAX_DOCUMENT_CHARACTERS) throw new Error('OCR_DERIVATIVE_TOO_LARGE');
  return result;
}

function versionRow(row: OcrVersion, pages: PhysicalPage[]): Record<string, unknown> {
  return { source_key: row.source_key, native_id: row.native_id, raw_sha256: row.raw_sha256,
    metadata_sha256: row.metadata_sha256, download_reference: row.download_reference, parser_version: OCR_PARSER_VERSION,
    metadata: row.metadata, storage_bucket: row.storage_bucket, storage_path: row.storage_path, size_bytes: row.size_bytes,
    pages, page_count: pages.length, text_sha256: sha256(JSON.stringify(pages)),
    extraction_status: pages.some(page => page.text.trim().length >= 20) ? 'ready_for_review' : 'extraction_failed' };
}

/** Ingest a finished derivative, or ask the worker (at most once a day per job). */
async function advanceJob(deps: OcrDeps, jobId: string, job: DocumentJob, rows: OcrVersion[], result: OcrSweepResult) {
  const derivative = await deps.derivative(jobId);
  if (derivative) {
    const pages = derivativePages(derivative, job);
    for (const row of rows) {
      await deps.insertVersion(versionRow(row, pages));
      result.ingested++;
    }
    return;
  }
  const last = await deps.lastRequest(jobId);
  if (last !== null && deps.now() - last < REQUEST_RETRY_MS) return;
  await deps.enqueue(job, jobId);
  await deps.recordRequest(jobId, deps.now(), last === null);
  result.queued++;
}

function groupJobs(versions: OcrVersion[], result: OcrSweepResult) {
  const jobs = new Map<string, { job: DocumentJob; rows: OcrVersion[] }>();
  for (const version of versions) {
    const job = ocrJob(version);
    if (!job) { result.skipped++; result.codes.push('OCR_PAGE_LIMIT'); continue; }
    const id = documentJobId(job);
    jobs.set(id, { job, rows: [...(jobs.get(id)?.rows ?? []), version] });
  }
  return jobs;
}

export async function sweepOfficialOcr(deps: OcrDeps, deadline: number): Promise<OcrSweepResult> {
  const result: OcrSweepResult = { pending: 0, queued: 0, ingested: 0, skipped: 0, codes: [] };
  const versions = await deps.pendingVersions(OCR_BATCH);
  result.pending = versions.length;
  for (const [jobId, { job, rows }] of groupJobs(versions, result)) {
    if (deadline - deps.now() < 15_000) break;
    try {
      await advanceJob(deps, jobId, job, rows, result);
    } catch (error) {
      result.codes.push(error instanceof Error && /^OCR_[A-Z_]+$/.test(error.message) ? error.message : 'OCR_STEP_FAILED');
    }
  }
  return result;
}

function dbError(error: unknown): void {
  if (error) throw new Error('OCR_DATABASE_FAILED');
}

function serviceBusNamespace(): string {
  const value = process.env.DOCUMENT_SERVICE_BUS_NAMESPACE ?? '';
  if (!/^[a-z0-9-]{6,50}\.servicebus\.windows\.net$/.test(value)) throw new Error('OCR_NOT_CONFIGURED');
  return value;
}

/** Production wiring: Postgres through the Data API, blobs through the backend identity, Service Bus over REST. */
export function ocrDeps(db: SupabaseClient): OcrDeps {
  if (process.env.OPENPULSE_STORAGE_BACKEND === 'local-disk') throw new Error('OCR_LOCAL_STORAGE_DISABLED');
  const credential = new DefaultAzureCredential();
  const requestPath = (jobId: string) => `ocr-requests/${jobId}.json`;
  return {
    async pendingVersions(limit) {
      const pending = await db.from('official_document_versions')
        .select('source_key,native_id,raw_sha256,metadata_sha256,download_reference,metadata,storage_bucket,storage_path,size_bytes,page_count')
        .eq('extraction_status', 'ocr_required').order('collected_at').limit(50);
      dbError(pending.error);
      const rows = (pending.data ?? []) as OcrVersion[];
      if (!rows.length) return [];
      const settled = await db.from('official_document_versions').select('native_id,source_key,extraction_status')
        .in('native_id', [...new Set(rows.map(row => row.native_id))]).in('extraction_status', ['ready_for_review'])
        .limit(200);
      dbError(settled.error);
      const done = new Set((settled.data ?? []).map(row => `${row.source_key}:${row.native_id}`));
      const seen = new Set<string>();
      return rows.filter(row => {
        const key = `${row.source_key}:${row.native_id}:${row.raw_sha256}:${row.metadata_sha256}:${row.download_reference}`;
        if (done.has(`${row.source_key}:${row.native_id}`) || seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, limit);
    },
    async insertVersion(row) {
      const { error } = await db.from('official_document_versions').upsert(row,
        { onConflict: 'source_key,native_id,raw_sha256,metadata_sha256,download_reference,parser_version', ignoreDuplicates: true });
      dbError(error);
    },
    async derivative(jobId) {
      const { listObjects, downloadObject } = await import('@/lib/storage/blob');
      const objects = (await listObjects('canonical-derivatives', `${jobId}/`)).filter(o => /^[a-f0-9]{64}\/[a-f0-9]{64}\.json$/.test(o.name));
      if (objects.length > 1) throw new Error('OCR_DERIVATIVE_AMBIGUOUS');
      if (!objects.length) return null;
      const bytes = await downloadObject('canonical-derivatives', objects[0].name);
      if (sha256(bytes) !== objects[0].name.slice(65, 129)) throw new Error('OCR_DERIVATIVE_MISMATCH');
      return bytes;
    },
    async lastRequest(jobId) {
      const { listObjects, downloadObject } = await import('@/lib/storage/blob');
      if (!(await listObjects('official-source-archive', requestPath(jobId))).some(o => o.name === requestPath(jobId))) return null;
      const at = Number((JSON.parse((await downloadObject('official-source-archive', requestPath(jobId))).toString()) as { at?: unknown }).at);
      return Number.isFinite(at) ? at : 0;
    },
    async recordRequest(jobId, at, first) {
      const { createObjectIfAbsent, uploadObject } = await import('@/lib/storage/blob');
      const bytes = Buffer.from(JSON.stringify({ jobId, at }));
      if (first) await createObjectIfAbsent('official-source-archive', requestPath(jobId), bytes, 'application/json');
      else await uploadObject('official-source-archive', requestPath(jobId), bytes, { contentType: 'application/json' });
    },
    async enqueue(job, jobId) {
      const namespace = serviceBusNamespace();
      const token = await credential.getToken('https://servicebus.azure.net/.default');
      const response = await fetch(`https://${namespace}/${QUEUE}/messages`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json',
          BrokerProperties: JSON.stringify({ MessageId: jobId }) },
        body: JSON.stringify(job),
      });
      if (response.status !== 201) throw new Error('OCR_ENQUEUE_FAILED');
    },
    now: () => Date.now(),
  };
}
