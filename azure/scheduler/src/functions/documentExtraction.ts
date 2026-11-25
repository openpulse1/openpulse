import { app, InvocationContext } from '@azure/functions';
import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { documentJobId, DocumentState, parseDocumentJob, processDocumentJob } from '../lib/document-job.js';
import { blobBudgetStore, budgetMonth, reserveDocumentBudget } from '../lib/document-budget.js';

function statusCode(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : undefined;
}

export async function documentExtraction(message: unknown, context: InvocationContext): Promise<void> {
  try {
    // The backend queues over REST, so the body may arrive as JSON text rather than an object.
    const body = typeof message === 'string' ? JSON.parse(message)
      : Buffer.isBuffer(message) ? JSON.parse(message.toString('utf8')) : message;
    const job = parseDocumentJob(body);
    const jobId = documentJobId(job);
    const endpoint = new URL(process.env.DOCUMENT_INTELLIGENCE_ENDPOINT ?? '');
    const storage = new URL(process.env.DOCUMENT_STORAGE_URL ?? '');
    if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.cognitiveservices.azure.com')
      || storage.protocol !== 'https:' || !storage.hostname.endsWith('.blob.core.windows.net')) throw new Error('INVALID_ENDPOINT');
    const credential = new DefaultAzureCredential();
    const blobs = new BlobServiceClient(storage.origin, credential, { retryOptions: { maxTries: 2 } });
    const stateBlob = blobs.getContainerClient('document-work').getBlockBlobClient(`${jobId}.json`);
    const signal = AbortSignal.timeout(240_000);
    const budget = blobBudgetStore(blobs, signal);
    let reservedMonth: string | undefined;
    let etag: string | undefined;
    async function request(url: string, init?: RequestInit) {
      const target = new URL(url);
      if (target.origin !== endpoint.origin || !target.pathname.startsWith('/documentintelligence/')) throw new Error('INVALID_OPERATION');
      const token = await credential.getToken('https://cognitiveservices.azure.com/.default');
      if (init?.method === 'POST' && reservedMonth !== budgetMonth()) throw new Error('DOCUMENT_BUDGET_MONTH_CHANGED');
      return fetch(target, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        headers: { ...init?.headers, Authorization: `Bearer ${token.token}` } });
    }
    const operations = {
      readState: async (): Promise<DocumentState | null> => {
        try {
          const response = await stateBlob.download(0, undefined, { abortSignal: signal });
          etag = response.etag;
          const chunks = [];
          for await (const chunk of response.readableStreamBody!) chunks.push(Buffer.from(chunk));
          return JSON.parse(Buffer.concat(chunks).toString()) as DocumentState;
        } catch (error) {
          if (statusCode(error) === 404) return null;
          throw error;
        }
      },
      reserveBudget: async () => {
        reservedMonth = await reserveDocumentBudget(budget, jobId, 'prebuilt-read', job.pages.length);
      },
      claimSubmission: async () => {
        try {
          const response = await stateBlob.uploadData(Buffer.from(JSON.stringify({ status: 'submitting' })),
            { conditions: { ifNoneMatch: '*' }, abortSignal: signal });
          etag = response.etag;
          return true;
        } catch (error) {
          if ([409, 412].includes(statusCode(error) ?? 0)) return false;
          throw error;
        }
      },
      saveState: async (state: DocumentState) => {
        if (!etag) throw new Error('MISSING_STATE_VERSION');
        const response = await stateBlob.uploadData(Buffer.from(JSON.stringify(state)),
          { conditions: { ifMatch: etag }, abortSignal: signal });
        etag = response.etag;
      },
      readOriginal: async () => {
        const original = job.origin === 'official-archive'
          ? blobs.getContainerClient('official-source-archive').getBlockBlobClient(`sha256/${job.sha256}.pdf`)
          : blobs.getContainerClient('canonical-originals').getBlockBlobClient(`${job.sha256}.pdf`);
        const properties = await original.getProperties({ abortSignal: signal });
        if (!properties.contentLength || properties.contentLength > 20 * 1024 * 1024) throw new Error('ORIGINAL_SIZE_LIMIT');
        return original.downloadToBuffer(0, undefined, { conditions: { ifMatch: properties.etag }, abortSignal: signal });
      },
      submit: async (bytes: Buffer, pages: number[]) => {
        if (reservedMonth !== budgetMonth()) throw new Error('DOCUMENT_BUDGET_MONTH_CHANGED');
        const url = `${endpoint.origin}/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30&pages=${pages.join(',')}`;
        const response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base64Source: bytes.toString('base64') }) });
        const operation = response.headers.get('operation-location');
        if (response.status !== 202 || !operation) throw new Error('SUBMISSION_NOT_CONFIRMED');
        return operation;
      },
      poll: async (operation: string) => {
        const response = await request(operation);
        if (!response.ok) throw new Error('POLL_FAILED');
        const result = await response.json() as { status: string; analyzeResult?: unknown };
        if (result.status === 'succeeded' && result.analyzeResult) return { status: 'succeeded' as const, result: result.analyzeResult };
        if (result.status === 'failed') return { status: 'failed' as const };
        return { status: 'running' as const };
      },
      saveDerivative: async (bytes: Buffer, sha256: string) => {
        const blob = blobs.getContainerClient('canonical-derivatives').getBlockBlobClient(`${jobId}/${sha256}.json`);
        try {
          await blob.uploadData(bytes, { conditions: { ifNoneMatch: '*' }, metadata: { sha256, source_sha256: job.sha256 }, abortSignal: signal });
        } catch (error) { if (![409, 412].includes(statusCode(error) ?? 0)) throw error; }
      },
    };
    const deadline = Date.now() + 180_000;
    do {
      if (await processDocumentJob(job, operations) === 'complete') {
        context.log(JSON.stringify({ event: 'document_extraction', outcome: 'success', jobId, pages: job.pages.length }));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    } while (Date.now() < deadline);
    throw new Error('EXTRACTION_PENDING');
  } catch (error) {
    const outcome = error instanceof Error && error.message === 'DOCUMENT_MONTHLY_BUDGET_EXHAUSTED'
      ? 'budget_exhausted' : 'failed';
    context.error(JSON.stringify({ event: 'document_extraction', outcome, invocationId: context.invocationId }));
    throw new Error('DOCUMENT_EXTRACTION_FAILED');
  }
}

if (process.env.DOCUMENT_WORKER_ENABLED === 'true') {
  app.serviceBusQueue('documentExtraction', {
    queueName: 'document-extraction', connection: 'DocumentServiceBus', handler: documentExtraction,
  });
}
