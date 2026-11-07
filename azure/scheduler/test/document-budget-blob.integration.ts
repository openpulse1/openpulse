import assert from 'node:assert/strict';
import { BlobServiceClient, StorageSharedKeyCredential } from '@azure/storage-blob';
import { blobBudgetStore, reserveDocumentBudget } from '../src/lib/document-budget.js';

async function main() {
  const endpoint = process.argv[2] ?? '';
  if (!/^http:\/\/127\.0\.0\.1:\d+\/budgetfixture$/.test(endpoint)) throw new Error('LOCAL_EMULATOR_REQUIRED');
  const key = Buffer.from('local-budget-fixture-only').toString('base64');
  const blobs = new BlobServiceClient(endpoint, new StorageSharedKeyCredential('budgetfixture', key));
  const container = blobs.getContainerClient('document-work');
  await container.createIfNotExists();
  const blob = container.getBlockBlobClient('budget/2026-10.json');
  await blob.uploadData(Buffer.from(JSON.stringify({ version: 1, month: '2026-10', baselineMicros: 99_990_000, reservations: {} })));
  const store = blobBudgetStore(blobs, AbortSignal.timeout(20_000));
  const now = () => new Date('2026-10-12T12:00:00Z');
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  const outcomes = await Promise.allSettled(ids.map(id => reserveDocumentBudget(store, id, 'prebuilt-layout', 1, now)));
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  const winner = ids[outcomes.findIndex(result => result.status === 'fulfilled')]!;
  await reserveDocumentBudget(store, winner, 'prebuilt-layout', 1, now);
  const ledger = JSON.parse((await blob.downloadToBuffer()).toString());
  assert.deepEqual(ledger.reservations, { [winner]: 10_000 });
  await assert.rejects(reserveDocumentBudget(store, 'c'.repeat(64), 'prebuilt-read', 1, now), /EXHAUSTED/);
  await assert.rejects(reserveDocumentBudget(store, winner, 'prebuilt-layout', 1, () => new Date('2026-11-01T00:00:00Z')));
  console.log(JSON.stringify({ checksPassed: 5, checks: ['conditional-write concurrency', 'idempotent replay',
    'durable reservation readback', 'ceiling refusal', 'missing month refusal'], paidCalls: 0, productionWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
