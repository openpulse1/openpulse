import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { blobBudgetStore, reserveDocumentBudget, type ExtractionModel } from './lib/document-budget.js';

async function main() {
  const [id, model, pageCount] = process.argv.slice(2);
  const storage = new URL(process.env.DOCUMENT_STORAGE_URL ?? '');
  if (storage.protocol !== 'https:' || !storage.hostname.endsWith('.blob.core.windows.net')
    || storage.username || storage.password) throw new Error('INVALID_STORAGE');
  const blobs = new BlobServiceClient(storage.origin, new DefaultAzureCredential(), { retryOptions: { maxTries: 2 } });
  const month = await reserveDocumentBudget(blobBudgetStore(blobs, AbortSignal.timeout(30_000)),
    id ?? '', model as ExtractionModel, Number(pageCount));
  process.stdout.write(JSON.stringify({ month }) + '\n');
}

main().catch(() => { process.stderr.write('DOCUMENT_BUDGET_REFUSED\n'); process.exitCode = 1; });
