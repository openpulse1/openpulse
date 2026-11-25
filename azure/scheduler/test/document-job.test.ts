import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { documentJobId, parseDocumentJob, processDocumentJob, DocumentOperations, DocumentState } from '../src/lib/document-job.js';

const bytes = Buffer.from('%PDF-fixture');
const job = parseDocumentJob({ version: 1, sha256: createHash('sha256').update(bytes).digest('hex'), pages: [2, 1] });

function fixture() {
  let state: DocumentState | null = null;
  let submits = 0;
  let saved: Buffer | null = null;
  const ops: DocumentOperations = {
    readState: async () => state,
    claimSubmission: async () => { state = { status: 'submitting' }; return true; },
    saveState: async (next) => { state = next; },
    readOriginal: async () => bytes,
    reserveBudget: async () => {},
    submit: async () => { submits++; return 'operation'; },
    poll: async () => ({ status: 'succeeded', result: { content: 'source text' } }),
    saveDerivative: async (value) => { saved = value; },
  };
  return { ops, submissions: () => submits, saved: () => saved };
}

test('rejects unlimited pages, invalid hashes and duplicate pages before effects', () => {
  for (const pages of [[], [0], [1, 1], Array.from({ length: 21 }, (_, i) => i + 1)]) {
    assert.throws(() => parseDocumentJob({ ...job, pages }));
  }
  assert.throws(() => parseDocumentJob({ ...job, sha256: '../secret' }));
});

test('completion retains provenance and replay never submits again', async () => {
  const f = fixture();
  await processDocumentJob(job, f.ops);
  await processDocumentJob(job, f.ops);
  assert.equal(f.submissions(), 1);
  assert.equal(JSON.parse(f.saved()!.toString()).sourceSha256, job.sha256);
});

test('lost submission acknowledgement cannot trigger another paid submission', async () => {
  const f = fixture();
  f.ops.submit = async () => { throw new Error('connection lost'); };
  await assert.rejects(processDocumentJob(job, f.ops), /connection lost/);
  await assert.rejects(processDocumentJob(job, f.ops), /SUBMISSION_UNCERTAIN/);
});

test('pending extraction resumes polling the same operation', async () => {
  const f = fixture();
  f.ops.poll = async () => ({ status: 'running' });
  assert.equal(await processDocumentJob(job, f.ops), 'pending');
  f.ops.poll = async () => ({ status: 'succeeded', result: {} });
  assert.equal(await processDocumentJob(job, f.ops), 'complete');
  assert.equal(f.submissions(), 1);
});

test('hash mismatch prevents submission', async () => {
  const f = fixture();
  f.ops.readOriginal = async () => Buffer.from('%PDF-wrong');
  await assert.rejects(processDocumentJob(job, f.ops), /INTEGRITY/);
  assert.equal(f.submissions(), 0);
});

test('budget refusal leaves an unclaimed job retryable and makes no paid submission', async () => {
  const f = fixture();
  let claims = 0;
  const claim = f.ops.claimSubmission;
  f.ops.claimSubmission = async () => { claims++; return claim(); };
  f.ops.reserveBudget = async () => { throw new Error('DOCUMENT_MONTHLY_BUDGET_EXHAUSTED'); };
  await assert.rejects(processDocumentJob(job, f.ops), /BUDGET_EXHAUSTED/);
  assert.equal(claims, 0);
  assert.equal(f.submissions(), 0);
  f.ops.reserveBudget = async () => {};
  await processDocumentJob(job, f.ops);
  assert.equal(f.submissions(), 1);
});

test('accepted and completed jobs do not require new budget to finish', async () => {
  const f = fixture();
  f.ops.poll = async () => ({ status: 'running' });
  await processDocumentJob(job, f.ops);
  f.ops.reserveBudget = async () => { throw new Error('budget unavailable'); };
  f.ops.poll = async () => ({ status: 'succeeded', result: {} });
  assert.equal(await processDocumentJob(job, f.ops), 'complete');
  assert.equal(await processDocumentJob(job, f.ops), 'complete');
  assert.equal(f.submissions(), 1);
});

test('official-archive origin is accepted, kept in the job id, and anything else is refused', () => {
  const plain = parseDocumentJob({ version: 1, sha256: job.sha256, pages: [1] });
  const archived = parseDocumentJob({ version: 1, sha256: job.sha256, pages: [1], origin: 'official-archive' });
  assert.equal(archived.origin, 'official-archive');
  assert.equal('origin' in plain, false);
  assert.notEqual(documentJobId(plain), documentJobId(archived));
  assert.equal(documentJobId(plain), documentJobId(parseDocumentJob({ version: 1, sha256: job.sha256, pages: [1] })));
  assert.throws(() => parseDocumentJob({ version: 1, sha256: job.sha256, pages: [1], origin: 'canonical-derivatives' }));
  assert.throws(() => parseDocumentJob({ version: 1, sha256: job.sha256, pages: [1], container: 'briefs' }));
});
