import test from 'node:test';
import assert from 'node:assert/strict';
import { admissionRun } from '../src/admission-run.js';

test('off by default, no store call', async () => {
  let called = false;
  const outcome = await admissionRun(false, async () => { called = true; throw Error(); });
  assert.equal(called, false);
  assert.equal(outcome.outcome, 'disabled');
});

test('reports counters alone and retries after a failure', async () => {
  const failed = await admissionRun(true, async () => { throw Error('sensitive'); });
  assert.equal(failed.outcome, 'failed');
  assert.equal(JSON.stringify(failed).includes('sensitive'), false);
  const ok = await admissionRun(true, async () => ({ jobs: 100, groupsAdded: 3, overflow: 2, extra: 'private' }), () => 1);
  assert.deepEqual(ok, { jobs: 100, groupsAdded: 3, overflow: 2, durationMs: 0, event: 'scheduler_run',
    route: 'entityReviewAdmission', outcome: 'ok' });
});
