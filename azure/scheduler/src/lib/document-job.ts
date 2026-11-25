import { createHash } from 'node:crypto';

/** `origin` absent: canonical-originals/<sha>.pdf. `official-archive`: official-source-archive/sha256/<sha>.pdf. */
export type DocumentOrigin = 'official-archive';
export interface DocumentJob { version: 1; sha256: string; pages: number[]; origin?: DocumentOrigin }
export type DocumentState =
  | { status: 'submitting' }
  | { status: 'accepted'; operation: string }
  | { status: 'complete'; derivativeSha256: string }
  | { status: 'failed' };

export function parseDocumentJob(value: unknown): DocumentJob {
  if (!value || typeof value !== 'object') throw new Error('INVALID_DOCUMENT_JOB');
  const job = value as Partial<DocumentJob>;
  if (job.version !== 1 || typeof job.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(job.sha256)
    || !Array.isArray(job.pages) || job.pages.length < 1 || job.pages.length > 20
    || job.pages.some((page) => !Number.isInteger(page) || page < 1 || page > 2000)
    || new Set(job.pages).size !== job.pages.length
    || (job.origin !== undefined && job.origin !== 'official-archive')
    || Object.keys(job).some((key) => !['version', 'sha256', 'pages', 'origin'].includes(key))) throw new Error('INVALID_DOCUMENT_JOB');
  const pages = [...job.pages].sort((a, b) => a - b);
  // Jobs without an origin keep their original identity (and therefore their job id).
  return job.origin ? { version: 1, sha256: job.sha256, pages, origin: job.origin } : { version: 1, sha256: job.sha256, pages };
}

export function documentJobId(job: DocumentJob): string {
  return createHash('sha256').update(JSON.stringify(job)).digest('hex');
}

export interface DocumentOperations {
  readState(): Promise<DocumentState | null>;
  claimSubmission(): Promise<boolean>;
  saveState(state: DocumentState): Promise<void>;
  readOriginal(): Promise<Buffer>;
  reserveBudget(): Promise<void>;
  submit(bytes: Buffer, pages: number[]): Promise<string>;
  poll(operation: string): Promise<{ status: 'running' } | { status: 'failed' } | { status: 'succeeded'; result: unknown }>;
  saveDerivative(bytes: Buffer, sha256: string): Promise<void>;
}

/** A lost submission response requires review; retries must not buy OCR twice. */
export async function processDocumentJob(job: DocumentJob, ops: DocumentOperations): Promise<'complete' | 'pending'> {
  let state = await ops.readState();
  if (state?.status === 'complete') return 'complete';
  if (state?.status === 'submitting') throw new Error('SUBMISSION_UNCERTAIN_REVIEW_REQUIRED');
  if (state?.status === 'failed') throw new Error('EXTRACTION_FAILED_REVIEW_REQUIRED');
  if (!state) {
    const original = await ops.readOriginal();
    if (original.length > 20 * 1024 * 1024 || original.subarray(0, 5).toString() !== '%PDF-'
      || createHash('sha256').update(original).digest('hex') !== job.sha256) throw new Error('ORIGINAL_INTEGRITY_FAILED');
    await ops.reserveBudget();
    if (!await ops.claimSubmission()) throw new Error('DOCUMENT_ALREADY_CLAIMED');
    const operation = await ops.submit(original, job.pages);
    state = { status: 'accepted', operation };
    await ops.saveState(state);
  }
  const response = await ops.poll(state.operation);
  if (response.status === 'running') return 'pending';
  if (response.status === 'failed') {
    await ops.saveState({ status: 'failed' });
    throw new Error('EXTRACTION_FAILED_REVIEW_REQUIRED');
  }
  const bytes = Buffer.from(JSON.stringify({ sourceSha256: job.sha256, pages: job.pages, result: response.result }));
  const hash = createHash('sha256').update(bytes).digest('hex');
  await ops.saveDerivative(bytes, hash);
  await ops.saveState({ status: 'complete', derivativeSha256: hash });
  return 'complete';
}
