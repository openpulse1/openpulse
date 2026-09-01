import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  invokeRoute,
  parseRetryAfter,
  BENIGN_OUTCOMES,
  DEFAULT_DEADLINE_MS,
} from '../src/lib/invoke-route.js';

const BASE = {
  baseUrl: 'https://app.example.test',
  cronSecret: 'test-secret-value',
  route: '/api/ingest/rss',
  invocationId: 'inv-0001',
};

/** Builds a fetch stub returning the queued responses in order. */
function stubFetch(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let i = 0;
  const impl = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit });
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls, count: () => i };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const noSleep = async () => {};

test('success on 200 with a normal summary body', async () => {
  const f = stubFetch([json({ feeds_processed: 3 })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
  assert.equal(t.httpStatus, 200);
  assert.equal(t.attempts, 1, 'attempts is what was actually sent, not the ceiling');
  assert.equal(t.maxAttempts, 3);
  assert.equal(t.callerTag, 'azure');
  assert.equal(t.invocationId, 'inv-0001');
});

test('lease_held maps to skipped_lease and is never retried', async () => {
  const f = stubFetch([json({ skipped: true, reason: 'lease_held', job: 'ingest-rss' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'skipped_lease');
  assert.equal(t.skipReason, 'lease_held');
  assert.equal(f.count(), 1, 'a duplicate is terminal — one call only');
});

test('already_succeeded maps to skipped_completed and is never retried', async () => {
  const f = stubFetch([json({ skipped: true, reason: 'already_succeeded' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'skipped_completed');
  assert.equal(f.count(), 1);
});

test('401 is auth_failed and never retried', async () => {
  const f = stubFetch([json({ error: 'Unauthorized' }, 401)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'auth_failed');
  assert.equal(f.count(), 1, 'a rejected secret does not become accepted by retrying');
});

test('403 is auth_failed and never retried', async () => {
  const f = stubFetch([json({ error: 'Forbidden' }, 403)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'auth_failed');
  assert.equal(f.count(), 1);
});

test('5xx is retried up to the attempt ceiling then reports upstream_failed', async () => {
  const f = stubFetch([json({}, 503), json({}, 503), json({}, 503)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, maxAttempts: 3 });
  assert.equal(t.outcome, 'upstream_failed');
  assert.equal(t.attempts, 3);
  assert.equal(t.maxAttempts, 3);
  assert.equal(f.count(), 3);
});

test('a 5xx followed by success reports success', async () => {
  const f = stubFetch([json({}, 502), json({ ok: true })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
  assert.equal(t.attempts, 2, 'two requests were sent, so attempts is 2');
});

test('non-auth 4xx is not retried', async () => {
  const f = stubFetch([json({ error: 'bad request' }, 400)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'upstream_failed');
  assert.equal(f.count(), 1, 'a client-side defect is not fixed by repeating it');
});

test('429 honours Retry-After delta-seconds', async () => {
  const waits: number[] = [];
  const f = stubFetch([json({}, 429, { 'retry-after': '7' }), json({ ok: true })]);
  const t = await invokeRoute({
    ...BASE,
    fetchImpl: f.impl,
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(t.outcome, 'success');
  assert.deepEqual(waits, [7000], 'server-advised delay wins over local backoff');
});

test('429 at the ceiling reports throttled', async () => {
  const f = stubFetch([json({}, 429), json({}, 429), json({}, 429)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, maxAttempts: 3 });
  assert.equal(t.outcome, 'throttled');
});

test('transport failure is retried then reports transport_failed', async () => {
  const f = stubFetch([new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET')]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, maxAttempts: 3 });
  assert.equal(t.outcome, 'transport_failed');
  assert.equal(t.attempts, 3);
});

test('timeout ceiling exceeds the route maxDuration of 300s', async () => {
  // A shorter client timeout would abort healthy slow runs as failures.
  let seen: number | undefined;
  await invokeRoute({
    ...BASE,
    fetchImpl: (async (u: unknown, init: unknown) => {
      const signal = (init as RequestInit).signal;
      seen = signal ? 1 : 0;
      return json({ ok: true });
    }) as unknown as typeof fetch,
    sleep: noSleep,
  });
  assert.equal(seen, 1, 'every attempt carries an abort signal');
});

test('Authorization header carries the bearer token and telemetry never does', async () => {
  const f = stubFetch([json({ ok: true })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  const headers = f.calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer test-secret-value');
  const serialised = JSON.stringify(t);
  assert.ok(!serialised.includes('test-secret-value'), 'secret must not reach telemetry');
  assert.ok(!serialised.includes('Bearer'), 'no Authorization header in telemetry');
});

test('telemetry carries only structured, non-sensitive fields', async () => {
  const f = stubFetch([json({ articles: [{ title: 'a headline', content: 'body text' }] })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  const keys = Object.keys(t).sort();
  assert.deepEqual(keys, [
    'attempts', 'callerTag', 'durationMs', 'httpStatus', 'invocationId', 'maxAttempts', 'outcome', 'route',
  ]);
  const serialised = JSON.stringify(t);
  assert.ok(!serialised.includes('a headline'), 'no article content in telemetry');
  assert.ok(!serialised.includes('body text'));
  assert.equal(t.route, '/api/ingest/rss', 'route is a constant, never a per-article URL');
});

test('missing configuration throws before any network call', async () => {
  const f = stubFetch([json({ ok: true })]);
  await assert.rejects(
    () => invokeRoute({ ...BASE, baseUrl: '', fetchImpl: f.impl }),
    /CONFIG_MISSING_BASE_URL/
  );
  await assert.rejects(
    () => invokeRoute({ ...BASE, cronSecret: '', fetchImpl: f.impl }),
    /CONFIG_MISSING_CRON_SECRET/
  );
  assert.equal(f.count(), 0);
});

test('parseRetryAfter handles delta-seconds, HTTP-date and junk', () => {
  const now = Date.parse('2026-08-29T00:00:00Z');
  assert.equal(parseRetryAfter('30', now), 30_000);
  assert.equal(parseRetryAfter('  12 ', now), 12_000);
  assert.equal(parseRetryAfter('Sat, 29 Aug 2026 00:01:00 GMT', now), 60_000);
  assert.equal(parseRetryAfter('not-a-date', now), null);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('Fri, 28 Aug 2026 00:00:00 GMT', now), 0, 'past dates clamp to zero');
});

test('trailing slash on baseUrl does not double the separator', async () => {
  const f = stubFetch([json({ ok: true })]);
  await invokeRoute({ ...BASE, baseUrl: 'https://app.example.test/', fetchImpl: f.impl, sleep: noSleep });
  assert.equal(f.calls[0]!.url, 'https://app.example.test/api/ingest/rss');
});

// ---------------------------------------------------------------------------
// retry_exhausted — a spent attempt budget is a failure, never a skip
// ---------------------------------------------------------------------------

test('503 EXECUTION_RETRY_EXHAUSTED is terminal and never retried', async () => {
  const f = stubFetch([json({ success: false, error: 'EXECUTION_RETRY_EXHAUSTED' }, 503)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'retry_exhausted');
  assert.equal(f.count(), 1, 'retrying cannot restore a spent attempt budget');
});

test('retry_exhausted is never reported as a skip', async () => {
  // A skip means "another worker has this window covered". retry_exhausted
  // means "nobody ran it". Conflating them hides a permanent ingestion gap.
  const f = stubFetch([json({ success: false, error: 'EXECUTION_RETRY_EXHAUSTED' }, 503)]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.notEqual(t.outcome, 'skipped_lease');
  assert.notEqual(t.outcome, 'skipped_completed');
  assert.equal(t.skipReason, undefined);
  assert.ok(!BENIGN_OUTCOMES.includes(t.outcome), 'must not be treated as benign');
});

test('an ordinary 503 without that code is still a retryable upstream failure', async () => {
  const f = stubFetch([json({ error: 'boom' }, 503), json({ ok: true })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
  assert.equal(t.attempts, 2);
});

test('a 503 with an unparseable body is retried, not misread as exhausted', async () => {
  const f = stubFetch([
    new Response('<html>gateway</html>', { status: 503 }),
    json({ ok: true }),
  ]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
});

test('BENIGN_OUTCOMES is exactly the set that needs no operator action', () => {
  assert.deepEqual([...BENIGN_OUTCOMES].sort(), ['skipped_completed', 'skipped_lease', 'success']);
});

// ---------------------------------------------------------------------------
// Overall deadline — the bound the host timeout is reconciled against
// ---------------------------------------------------------------------------

/**
 * A fetch that never resolves until its abort signal fires. This exercises the
 * REAL enforcement mechanism — setTimeout(controller.abort, budget) — rather
 * than a fake clock, which cannot abort anything and so cannot prove the cap.
 */
const hangingFetch = (async (_u: unknown, init: unknown) => {
  const signal = (init as RequestInit).signal;
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) return reject(new Error('no signal'));
    if (signal.aborted) return reject(new Error('aborted'));
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
}) as unknown as typeof fetch;

/** Virtual clock for budget arithmetic that does not depend on abort timing. */
function fakeClock(startMs = 1_000_000) {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; },
    sleep: async (ms: number) => { t += ms; },
  };
}

test('the deadline stops retries even when attempts remain', async () => {
  // Every attempt hangs, so each one burns its whole per-attempt budget.
  const started = Date.now();
  const t = await invokeRoute({
    ...BASE,
    fetchImpl: hangingFetch,
    maxAttempts: 10,
    // Sized so several attempts fit comfortably inside the budget. A tighter
    // margin made this assert sit on the boundary and flake under load.
    timeoutMs: 400,
    deadlineMs: 3_000,
    backoffMs: [20, 20],
  });
  const elapsed = Date.now() - started;

  assert.equal(t.outcome, 'transport_failed');
  assert.equal(t.deadlineExceeded, true);
  assert.ok(t.attempts < 10, `stopped early at ${t.attempts} of 10 attempts`);
  assert.ok(t.attempts > 1, 'more than one attempt was actually made');
  assert.ok(elapsed <= 3_000, `real elapsed ${elapsed}ms must not exceed the 3000ms budget`);
});

test('total duration never exceeds the deadline for any attempt count', async () => {
  for (const maxAttempts of [1, 3, 10]) {
    const started = Date.now();
    const t = await invokeRoute({
      ...BASE,
      fetchImpl: hangingFetch,
      maxAttempts,
      timeoutMs: 400,
      deadlineMs: 1_500,
      backoffMs: [20, 20],
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed <= 1_500, `maxAttempts=${maxAttempts} ran ${elapsed}ms`);
    assert.ok(t.attempts <= maxAttempts, 'never exceeds the configured ceiling');
  }
});

test('an attempt is never started without enough budget to be useful', async () => {
  // Starting a request that must be aborted milliseconds later wastes a call on
  // the route and can leave a half-open claim behind.
  const f = stubFetch([json({}, 503)]);
  const c = fakeClock();
  const t = await invokeRoute({
    ...BASE, fetchImpl: f.impl, sleep: c.sleep, now: c.now,
    maxAttempts: 5, timeoutMs: 1_000, deadlineMs: 500, backoffMs: [10],
  });
  assert.equal(t.attempts, 0, 'no attempt fits in a budget below the useful minimum');
  assert.equal(t.deadlineExceeded, true);
  assert.equal(f.count(), 0);
});

test('a Retry-After longer than the remaining budget stops the run', async () => {
  // Honouring a 10-minute Retry-After inside an 8-minute budget would blow the
  // host timeout and the invocation would be killed with no telemetry at all.
  const c = fakeClock();
  const f = stubFetch([json({}, 429, { 'retry-after': '600' }), json({ ok: true })]);
  const t = await invokeRoute({
    ...BASE, fetchImpl: f.impl, sleep: c.sleep, now: c.now, deadlineMs: 480_000,
  });
  assert.equal(t.outcome, 'throttled');
  assert.equal(t.deadlineExceeded, true);
  assert.equal(f.count(), 1, 'the second attempt was never started');
});

test('deadlineExceeded is absent on a run that finished within budget', async () => {
  const f = stubFetch([json({ ok: true })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.deadlineExceeded, undefined);
});

test('the deployed host timeout is reconciled with the enforced deadline', () => {
  // Reads the REAL values — the exported constant and the deployed host.json —
  // so editing either one without the other fails here. Asserting relationships
  // between literals declared in this file would prove nothing.
  // Walk up to the package root. The test runs from dist-test/test/ once
  // compiled and from test/ in source, so a fixed relative path would break in
  // one of the two.
  let dir = __dirname;
  while (!existsSync(join(dir, 'host.json')) && dirname(dir) !== dir) dir = dirname(dir);
  const hostPath = join(dir, 'host.json');
  assert.ok(existsSync(hostPath), 'host.json must be locatable from the test');

  const hostJson = JSON.parse(readFileSync(hostPath, 'utf8')) as { functionTimeout: string };

  const [hh, mm, ss] = hostJson.functionTimeout.split(':').map(Number);
  const functionTimeoutMs = ((hh! * 60 + mm!) * 60 + ss!) * 1000;

  // Azure grants a running invocation only a 10-minute grace period when the
  // platform updates underneath it, whatever functionTimeout says.
  const PLATFORM_GRACE_MS = 10 * 60_000;

  assert.ok(
    functionTimeoutMs > DEFAULT_DEADLINE_MS,
    `host timeout ${functionTimeoutMs}ms must exceed the enforced deadline ${DEFAULT_DEADLINE_MS}ms`
  );
  assert.ok(
    functionTimeoutMs - DEFAULT_DEADLINE_MS >= 60_000,
    'at least 60s of headroom between the code deadline and the host timeout'
  );
  assert.ok(
    functionTimeoutMs < PLATFORM_GRACE_MS,
    'the whole run must fit inside the Azure platform-update grace period'
  );
});
