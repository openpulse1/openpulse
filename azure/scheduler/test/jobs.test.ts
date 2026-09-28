import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enabledJobs, JOBS } from '../src/lib/jobs.js';
import { invokeRoute } from '../src/lib/invoke-route.js';

test('deploying without explicit activation registers no new timers', () => {
  assert.deepEqual(enabledJobs({}), []);
  assert.deepEqual(enabledJobs({ NARRATIVE_TIMER_ENABLED: 'false', ALERTS_TIMER_ENABLED: '1' }), []);
});

test('activation is per job and cannot silently activate its neighbours', () => {
  assert.deepEqual(enabledJobs({ NARRATIVE_TIMER_ENABLED: 'true' }), [JOBS[0]]);
  assert.deepEqual(enabledJobs({ ALERTS_TIMER_ENABLED: 'true', SNAPSHOTS_TIMER_ENABLED: 'true' }), [JOBS[1], JOBS[2]]);
});

test('an unknown skip cannot hide failed work or inject telemetry text', async () => {
  const result = await invokeRoute({ baseUrl: 'https://example.test', cronSecret: 'fixture',
    invocationId: 'test', route: JOBS[0].route, requireHealth: true,
    fetchImpl: async () => Response.json({ skipped: true, reason: 'private backend message' }),
  });
  assert.equal(result.outcome, 'upstream_failed');
  assert.equal(JSON.stringify(result).includes('private backend message'), false);
});
