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

test('scrapers remain opt-in and propagate partial-source failure', async () => {
  const [job] = enabledJobs({ SCRAPERS_TIMER_ENABLED: 'true' });
  assert.ok(job);
  assert.equal(job.route, '/api/ingest/scrapers');
  assert.equal(job.schedule, '0 20 */6 * * *');
  const result = await invokeRoute({ baseUrl: 'https://example.test', cronSecret: 'fixture',
    invocationId: 'test', route: job.route, requireHealth: true,
    fetchImpl: async () => Response.json({ health: 'degraded', sources_failed: 1, sources_succeeded: 4 }),
  });
  assert.equal(result.outcome, 'degraded');
  assert.equal(result.attempts, 1);
  assert.equal(result.aggregates?.sources_failed, 1);
});

test('retired Bluesky cannot register even with an obsolete activation flag', () => {
  const env = { BLUESKY_TIMER_ENABLED: 'true', NARRATIVE_TIMER_ENABLED: 'true' };
  assert.deepEqual(enabledJobs(env).map(job => job.name), ['narrativeTimer']);
  assert.equal(JOBS.some(job => String(job.route) === '/api/ingest/bluesky'), false);
});

test('official documents have an independent six-hour timer', () => {
  const [job] = enabledJobs({ OFFICIAL_DOCUMENTS_TIMER_ENABLED: 'true' });
  assert.ok(job);
  assert.equal(job.name, 'officialDocumentsTimer');
  assert.equal(job.route, '/api/ingest/official-documents');
  assert.equal(job.schedule, '0 35 */6 * * *');
  assert.equal(enabledJobs({ OFFICIAL_DOCUMENTS_TIMER_ENABLED: 'false' }).length, 0);
});
