import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient, BlockBlobClient } from '@azure/storage-blob';
import { ServiceBusClient } from '@azure/service-bus';
import { documentJobId, parseDocumentJob } from '../lib/document-job.js';

interface Entry { file: string; title: string; sourceUrl: string; retrievedAt: string; sha256: string; pages?: number[] }
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function immutableUpload(blob: BlockBlobClient, bytes: Buffer) {
  try {
    await blob.uploadData(bytes, { conditions: { ifNoneMatch: '*' }, metadata: { sha256: sha(bytes) } });
  } catch (error) {
    const code = error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : 0;
    if (![409, 412].includes(code)) throw error;
    const properties = await blob.getProperties();
    if (properties.contentLength !== bytes.length) throw new Error('EXISTING_BLOB_MISMATCH');
    const existing = await blob.downloadToBuffer(0, undefined, { conditions: { ifMatch: properties.etag } });
    if (sha(existing) !== sha(bytes)) throw new Error('EXISTING_BLOB_MISMATCH');
  }
}

async function main() {
  const [manifestPath, ...flags] = process.argv.slice(2);
  if (!manifestPath || flags.some((flag) => !['--apply', '--enqueue'].includes(flag))) throw new Error('USAGE: stage-documents manifest.json [--apply] [--enqueue]');
  const apply = flags.includes('--apply');
  const enqueue = flags.includes('--enqueue');
  if (enqueue && !apply) throw new Error('ENQUEUE_REQUIRES_APPLY');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { reviewed: boolean; documents: Entry[] };
  if (manifest.reviewed !== true || !Array.isArray(manifest.documents) || manifest.documents.length < 1 || manifest.documents.length > 100) throw new Error('REVIEWED_MANIFEST_REQUIRED');
  const prepared = [];
  let pages = 0;
  for (const entry of manifest.documents) {
    if (typeof entry.file !== 'string' || !entry.title || !Number.isFinite(Date.parse(entry.retrievedAt))
      || !/^https?:\/\//.test(entry.sourceUrl)) throw new Error('PROVENANCE_REQUIRED');
    const file = resolve(dirname(manifestPath), entry.file);
    if ((await stat(file)).size > 20 * 1024 * 1024) throw new Error('FILE_SIZE_LIMIT');
    const bytes = await readFile(file);
    if (sha(bytes) !== entry.sha256 || bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('SOURCE_HASH_OR_FORMAT_MISMATCH');
    const job = entry.pages ? parseDocumentJob({ version: 1, sha256: entry.sha256, pages: entry.pages }) : null;
    pages += job?.pages.length ?? 0;
    prepared.push({ entry, bytes, job, metadata: Buffer.from(JSON.stringify({
      title: entry.title, sourceUrl: entry.sourceUrl, retrievedAt: entry.retrievedAt,
      sha256: entry.sha256, originalFilename: basename(file), size: bytes.length, format: 'application/pdf',
    })) });
  }
  if (pages > 100) throw new Error('BATCH_PAGE_LIMIT');
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', documents: prepared.length, ocrPages: pages, enqueue }));
  if (!apply) return;
  const credential = new DefaultAzureCredential();
  const url = new URL(process.env.DOCUMENT_STORAGE_URL ?? '');
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.blob.core.windows.net')) throw new Error('INVALID_STORAGE_URL');
  const blobs = new BlobServiceClient(url.origin, credential);
  const namespace = process.env.DocumentServiceBus__fullyQualifiedNamespace ?? '';
  if (enqueue && !/^[a-z0-9-]+\.servicebus\.windows\.net$/.test(namespace)) throw new Error('INVALID_QUEUE_NAMESPACE');
  const bus = enqueue ? new ServiceBusClient(namespace, credential) : null;
  const sender = bus?.createSender('document-extraction');
  try {
    for (const item of prepared) {
      await immutableUpload(blobs.getContainerClient('canonical-originals').getBlockBlobClient(`${item.entry.sha256}.pdf`), item.bytes);
      await immutableUpload(blobs.getContainerClient('canonical-originals').getBlockBlobClient(`${item.entry.sha256}/provenance/${sha(item.metadata)}.json`), item.metadata);
      if (sender && item.job) await sender.sendMessages({ body: item.job, messageId: documentJobId(item.job), contentType: 'application/json' });
      console.log(JSON.stringify({ sha256: item.entry.sha256, stored: true, queued: Boolean(sender && item.job) }));
    }
  } finally {
    await sender?.close();
    await bus?.close();
  }
}

main().catch(() => { console.error('DOCUMENT_BATCH_FAILED: inspect manifest, permissions and stored hashes before retrying'); process.exitCode = 1; });
