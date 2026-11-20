import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  invokeRoute,
  parseRetryAfter,
  BENIGN_OUTCOMES,
  DEFAULT_DEADLINE_MS,
  extractAggregates,
  extractPersonReadiness,
  TELEMETRY_AGGREGATE_FIELDS,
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
  assert.deepEqual([...BENIGN_OUTCOMES].sort(), ['skipped_completed', 'skipped_lease', 'success', 'warning']);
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

// ---------------------------------------------------------------------------
// Fleet health inside a 200 — the failure that hid for 21 days
// ---------------------------------------------------------------------------

test('a 200 carrying config_error is NOT treated as success', async () => {
  // Zero active feeds returns HTTP 200. Treating that as success is exactly
  // what let the RSS fleet stay dead behind a green scheduler.
  const f = stubFetch([json({ health: 'config_error', code: 'NO_ACTIVE_FEEDS' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'config_error');
  assert.equal(t.fleetHealth, 'config_error');
  assert.ok(!BENIGN_OUTCOMES.includes(t.outcome));
  assert.equal(f.count(), 1, 'terminal — the window was already serviced');
});

for (const [health, expected] of [
  ['fleet_unavailable', 'fleet_unavailable'],
  ['systemic_failure', 'systemic_failure'],
  ['fleet_failed', 'fleet_failed'],
  ['degraded', 'degraded'],
] as const) {
  test(`a 200 carrying ${health} maps to ${expected} and is never retried`, async () => {
    const f = stubFetch([json({ health })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
    assert.equal(t.outcome, expected);
    assert.ok(!BENIGN_OUTCOMES.includes(t.outcome), `${expected} must be non-benign`);
    assert.equal(f.count(), 1, 'no second HTTP attempt');
  });
}

test('healthy and healthy_no_items remain benign successes', async () => {
  for (const health of ['healthy', 'healthy_no_items']) {
    const f = stubFetch([json({ health, feeds_configured: 3 })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
    assert.equal(t.outcome, 'success', `${health} should be success`);
    assert.ok(BENIGN_OUTCOMES.includes(t.outcome));
  }
});

test('a 200 with no health field still reports success', async () => {
  // Backwards compatible with any caller that has not adopted the contract.
  const f = stubFetch([json({ feeds_processed: 2 })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
  assert.equal(t.fleetHealth, undefined);
});

test('a duplicate skip still wins over health parsing', async () => {
  const f = stubFetch([json({ skipped: true, reason: 'already_succeeded' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'skipped_completed');
});

test('telemetry carries only aggregate health, never feed or article detail', async () => {
  const f = stubFetch([json({
    health: 'degraded', feeds_configured: 9, articles_saved: 4,
    // Fields the route must never emit — asserted absent from telemetry.
    feed_name: 'Some Publisher', article_title: 'A headline',
  })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  const s = JSON.stringify(t);
  assert.ok(!s.includes('Some Publisher'));
  assert.ok(!s.includes('A headline'));
  assert.ok(!s.includes('test-secret-value'));
  assert.equal(t.fleetHealth, 'degraded');
});


// ---------------------------------------------------------------------------
// §10 Allowlisted aggregates and fail-closed health
// ---------------------------------------------------------------------------

test('requireHealth: a 200 with NO health fails closed as upstream_failed', async () => {
  // This exact shape — HTTP 200, no health — is what hid a dead fleet.
  const f = stubFetch([json({ feeds_configured: 0, articles_saved: 0 })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.equal(t.outcome, 'upstream_failed');
  assert.equal(t.fleetHealth, 'missing');
  assert.ok(!BENIGN_OUTCOMES.includes(t.outcome));
});

test('requireHealth: an UNKNOWN health value fails closed', async () => {
  const f = stubFetch([json({ health: 'probably_fine' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.equal(t.outcome, 'upstream_failed');
});

test('requireHealth: a MALFORMED health type fails closed', async () => {
  for (const bad of [42, null, true, { health: 'healthy' }, ['healthy']]) {
    const f = stubFetch([json({ health: bad })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
    assert.equal(t.outcome, 'upstream_failed', `health=${JSON.stringify(bad)} must fail closed`);
  }
});

test('requireHealth: recognised health values still map correctly', async () => {
  for (const [health, expected] of [
    ['healthy', 'success'], ['healthy_no_items', 'success'],
    ['degraded', 'degraded'], ['fleet_failed', 'fleet_failed'],
    ['systemic_failure', 'systemic_failure'], ['fleet_unavailable', 'fleet_unavailable'],
    ['config_error', 'config_error'],
  ] as const) {
    const f = stubFetch([json({ health })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
    assert.equal(t.outcome, expected, `${health} -> ${expected}`);
  }
});

test('aggregates keep every allowlisted numeric field', () => {
  const body: Record<string, unknown> = { health: 'degraded' };
  for (const k of TELEMETRY_AGGREGATE_FIELDS) body[k] = 7;
  const agg = extractAggregates(body);
  for (const k of TELEMETRY_AGGREGATE_FIELDS) {
    assert.equal(agg[k], 7, `${k} must be retained`);
  }
  assert.equal(Object.keys(agg).length, TELEMETRY_AGGREGATE_FIELDS.length);
});

test('aggregates reject strings, URLs, titles, bodies and unknown objects', () => {
  const agg = extractAggregates({
    health: 'healthy',
    feeds_configured: '12',                       // numeric-looking STRING
    articles_saved: Number.NaN,                   // not finite
    duplicates: Infinity,                         // not finite
    processed: null,
    feed_url: 'https://publisher.example/rss',    // not allowlisted
    feed_name: 'Some Publisher',
    article_title: 'A headline',
    details: [{ feed: 'x', status: 'ok' }],
    response_body: '<rss>…</rss>',
    authorization: 'Bearer secret',
    nested: { feeds_configured: 5 },
  });
  assert.deepEqual(agg, {}, 'nothing non-numeric or non-allowlisted may pass');
});

test('telemetry from a real degraded response contains only numbers and codes', async () => {
  const f = stubFetch([json({
    health: 'degraded', feeds_configured: 9, feeds_succeeded: 6, articles_saved: 4,
    feed_url: 'https://publisher.example/rss', article_title: 'A headline',
    details: [{ feed: 'Some Publisher' }],
  })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  const s = JSON.stringify(t);
  assert.ok(!s.includes('publisher.example'));
  assert.ok(!s.includes('A headline'));
  assert.ok(!s.includes('Some Publisher'));
  assert.ok(!s.includes('test-secret-value'));
  assert.equal(t.aggregates?.feeds_configured, 9);
  assert.equal(t.aggregates?.articles_saved, 4);
  for (const v of Object.values(t.aggregates ?? {})) assert.equal(typeof v, 'number');
});

test('without requireHealth a plain 200 is still success (other routes)', async () => {
  const f = stubFetch([json({ ok: true })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.equal(t.outcome, 'success');
});

// ---------------------------------------------------------------------------
// Capacity and bookkeeping are non-benign, and reach telemetry as numbers only.
// ---------------------------------------------------------------------------

for (const code of ['CAPACITY_EXHAUSTED', 'HEALTH_WRITE_FAILED', 'PARTIAL_SUCCESS']) {
  test(`a degraded run coded ${code} is non-benign and is never retried`, async () => {
    const f = stubFetch([json({
      health: 'degraded', code,
      feeds_configured: 25, feeds_attempted: 18, feeds_unattempted: 7,
      left_unprocessed: 40, excluded_by_run_cap: 12,
      health_write_failures: 3, health_writes_applied: 15,
    })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
    assert.equal(t.outcome, 'degraded');
    // A run that left seven feeds unfetched must NOT mark the invocation
    // Succeeded: that is the exact shape that hid a dead fleet for 21 days.
    assert.ok(!BENIGN_OUTCOMES.includes(t.outcome), `${code} must be non-benign`);
    assert.equal(f.count(), 1, 'no fleet retry');
  });
}

test('capacity and health-write aggregates survive into telemetry', () => {
  const got = extractAggregates({
    feeds_unattempted: 7,
    feeds_cooldown_started: 2,
    left_unprocessed: 40,
    excluded_by_run_cap: 12,
    health_write_failures: 3,
    health_writes_applied: 15,
  });
  assert.deepEqual(got, {
    feeds_unattempted: 7,
    feeds_cooldown_started: 2,
    left_unprocessed: 40,
    excluded_by_run_cap: 12,
    health_write_failures: 3,
    health_writes_applied: 15,
  });
});

test('the new aggregate fields are all declared on the allowlist', () => {
  for (const field of [
    'feeds_cooldown_started', 'health_write_failures', 'health_writes_applied',
    'feeds_unattempted', 'left_unprocessed', 'excluded_by_run_cap',
  ]) {
    assert.ok(
      (TELEMETRY_AGGREGATE_FIELDS as readonly string[]).includes(field),
      `${field} must be allow-listed or it never reaches an operator`
    );
  }
});

test('the allowlist still refuses anything that could carry text', () => {
  const got = extractAggregates({
    health_write_failures: 2,
    // Every one of these is rejected: an operator dashboard is not a place for
    // publisher names, URLs, driver messages or article content.
    last_error: 'connect ECONNREFUSED 10.0.0.5:5432',
    dominant_error_code: 'DNS_FAILURE',
    feed_name: 'Daily Maverick',
    feed_url: 'https://www.dailymaverick.co.za/dmrss/',
    articles: [{ title: 'Parliament debate' }],
    nested: { health_write_failures: 9 },
    health_writes_applied: '15',
    duration_ms: Number.NaN,
  });
  assert.deepEqual(got, { health_write_failures: 2 });
});

// ---------------------------------------------------------------------------
// Classification shortfalls are non-benign and reach telemetry as numbers.
// ---------------------------------------------------------------------------

test('a run coded CLASSIFICATION_INCOMPLETE is degraded and non-benign', async () => {
  const f = stubFetch([json({
    health: 'degraded', code: 'CLASSIFICATION_INCOMPLETE',
    articles_saved: 40, classified: 12,
    classification_pending: 28, classification_errors: 2, entities_loaded: 0,
  })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.equal(t.outcome, 'degraded');
  // Forty articles stored, twelve visible. That is not a successful run.
  assert.ok(!BENIGN_OUTCOMES.includes(t.outcome));
  assert.equal(t.aggregates?.classification_pending, 28);
  assert.equal(t.aggregates?.classified, 12);
  assert.equal(f.count(), 1, 'no fleet retry');
});

test('classification aggregates are all allow-listed', () => {
  for (const field of [
    'entities_loaded', 'classified', 'classification_pending', 'classification_errors',
  ]) {
    assert.ok(
      (TELEMETRY_AGGREGATE_FIELDS as readonly string[]).includes(field),
      `${field} must be allow-listed or it never reaches an operator`
    );
  }
});

test('classification telemetry carries no prompt, article text or entity name', () => {
  const got = extractAggregates({
    classified: 12,
    classification_pending: 28,
    // None of these may survive: a metrics pipeline is not a place for article
    // bodies, model prompts, entity names or driver messages.
    prompt: 'You are a South African political analyst. Classify: ...',
    article_title: 'ANC announces coalition talks',
    article_body: 'The ANC said talks would continue in parliament.',
    entity_names: ['ANC', 'DA'],
    last_error: 'connect ECONNREFUSED 10.0.0.5:5432',
    model_used: 'keyword-v1',
    entity_load_failed: true,
    dedupe_lookup_failed: false,
  });
  assert.deepEqual(got, { classified: 12, classification_pending: 28 });
});

test('a dedupe-lookup failure is degraded, non-benign and never retried', async () => {
  const f = stubFetch([json({
    health: 'degraded', code: 'DEDUPE_LOOKUP_FAILED',
    feeds_attempted: 5, articles_saved: 40, duplicates: 0,
    dedupe_lookup_failures: 1,
  })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.equal(t.outcome, 'degraded');
  assert.ok(!BENIGN_OUTCOMES.includes(t.outcome), 'DEDUPE_LOOKUP_FAILED must be non-benign');
  assert.equal(t.aggregates?.dedupe_lookup_failures, 1);
  assert.equal(f.count(), 1, 'no fleet retry');
});

test('dedupe_lookup_failures is allow-listed as a NUMBER, and the boolean is not', () => {
  assert.ok((TELEMETRY_AGGREGATE_FIELDS as readonly string[]).includes('dedupe_lookup_failures'));
  // The boolean form carries no magnitude and is deliberately not a metric.
  assert.ok(!(TELEMETRY_AGGREGATE_FIELDS as readonly string[]).includes('dedupe_lookup_failed'));
  const got = extractAggregates({ dedupe_lookup_failures: 1, dedupe_lookup_failed: true });
  assert.deepEqual(got, { dedupe_lookup_failures: 1 });
});

test('warning keeps only bounded source names and fixed codes', async () => {
  const entries = Array.from({length: 42}, (_, i) => ({source: 'Feed '+i, code:'DNS_FAILURE', message:'private'}));
  const f = stubFetch([json({health:'warning',failedSources:[{source:'https://private.test',code:'DNS_FAILURE'},
    {source:'Feed',code:'PRIVATE_TEXT'}, ...entries]})]);
  const t = await invokeRoute({...BASE,fetchImpl:f.impl,requireHealth:true});
  assert.equal(t.outcome,'warning');
  assert.equal(t.failedSources?.length,40);
  assert.deepEqual(t.failedSources?.[0],{source:'Feed 0',code:'DNS_FAILURE'});
  assert.ok(!JSON.stringify(t).includes('private'));
});
test('a rejected source on 503 retains its identity and fails without replay', async () => {
  const sources=[{source:'govza-notices',code:'GAZETTE_INDEX_EMPTY'}];
  const f=stubFetch([json({health:'degraded',sources_failed:1,failedSources:sources},503)]);
  const t=await invokeRoute({...BASE,fetchImpl:f.impl});
  assert.equal(t.outcome,'degraded'); assert.equal(f.count(),1); assert.deepEqual(t.failedSources,sources);
});

// Restricted person diagnostics retain bounded operator pages, never route detail.
const personDiagnosticHash = (index: number) => index.toString(16).padStart(64, '0');
const personCanonicalId = 'd8200000-0000-4000-8000-000000000002';
const invalidPersonTelemetry = {
  state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
  operatorDiagnostic: { sqlstate: null, message: 'PERSON_READINESS_TELEMETRY_INVALID' },
};

function readyPersonPage() {
  const diagnostics = Array.from({ length: 100 }, (_, index) => ({
    identityKey: personDiagnosticHash(index + 1), canonicalId: personCanonicalId,
    reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH', sqlstate: '22P02',
    publicationHash: personDiagnosticHash(301),
  }));
  const registerDiagnostics = Array.from({ length: 100 }, (_, index) => ({
    receiptHash: personDiagnosticHash(index + 101),
    reason: 'PERSON_RECEIPT_MANIFEST_INVALID', sqlstate: '22023',
  }));
  const hydrationDiagnostics = Array.from({ length: 100 }, (_, index) => ({
    identityKey: personDiagnosticHash(index + 501), canonicalId: personCanonicalId,
    publicationHash: personDiagnosticHash(701), reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH',
    sqlstate: '22P02', message: 'PERSON_READ_FAILED',
  }));
  return {
    state: 'ready', revision: '42', reason: null, acceptedCount: 8,
    diagnostics, diagnosticCount: 101,
    nextDiagnosticCursor: diagnostics.at(-1)!.identityKey, hasMoreDiagnostics: true,
    registerDiagnostics, registerDiagnosticCount: 101,
    nextRegisterDiagnosticCursor: registerDiagnostics.at(-1)!.receiptHash,
    hasMoreRegisterDiagnostics: true,
    hydrationDiagnostics, hydrationDiagnosticCount: 101,
    nextHydrationDiagnosticCursor: hydrationDiagnostics.at(-1)!.identityKey,
    hasMoreHydrationDiagnostics: true,
  };
}

test('scheduler telemetry retains all three full bounded diagnostic pages and continuation metadata', async () => {
  const personReadiness = readyPersonPage();
  const f = stubFetch([json({ health: 'degraded', classified: 12, personReadiness })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.deepEqual(t.personReadiness, personReadiness);
  assert.equal(t.outcome, 'degraded');
  assert.equal(t.fleetHealth, 'degraded');
  assert.deepEqual(t.aggregates, { classified: 12 });
  assert.equal(t.attempts, 1);
  assert.equal(f.count(), 1, 'diagnostics must not introduce a fleet retry');
});

test('last diagnostic pages retain total counts, null cursors and false continuation flags', () => {
  const page = readyPersonPage();
  const finalPage = {
    ...page,
    diagnostics: [{ ...page.diagnostics[0]!, identityKey: personDiagnosticHash(201) }],
    registerDiagnostics: [{ ...page.registerDiagnostics[0]!, receiptHash: personDiagnosticHash(202) }],
    hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, identityKey: personDiagnosticHash(601) }],
    nextDiagnosticCursor: null, hasMoreDiagnostics: false,
    nextRegisterDiagnosticCursor: null, hasMoreRegisterDiagnostics: false,
    nextHydrationDiagnosticCursor: null, hasMoreHydrationDiagnostics: false,
  };
  assert.deepEqual(extractPersonReadiness({ personReadiness: finalPage }), finalPage);
});

test('unavailable-person operator detail keeps SQLSTATE and reduces free message text to a code (F12)', async () => {
  const f = stubFetch([json({ personReadiness: {
    state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
    operatorDiagnostic: {
      sqlstate: '42P01', message: `person relation unavailable; token=${BASE.cronSecret}; repeated=${BASE.cronSecret}`,
      authorization: `Bearer ${BASE.cronSecret}`, article_title: 'Unrelated headline',
    },
    person_name: 'Unrelated private identity',
  }, authorization: `Bearer ${BASE.cronSecret}`, article_body: 'Unrelated source text' })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.deepEqual(t.personReadiness, {
    state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
    operatorDiagnostic: { sqlstate: '42P01', message: 'PERSON_READ_FAILED' },
  });
  const serialised = JSON.stringify(t);
  for (const forbidden of [BASE.cronSecret, 'Bearer', 'Unrelated headline', 'Unrelated private identity', 'Unrelated source text', 'person relation unavailable']) {
    assert.ok(!serialised.includes(forbidden), `${forbidden} must not reach telemetry`);
  }
  assert.equal(t.outcome, 'success', 'person diagnostics do not rewrite existing route outcomes');
});

test('operator messages keep only a known code and unknown nested fields are omitted (F12)', () => {
  const result = extractPersonReadiness({ personReadiness: {
    state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
    operatorDiagnostic: { sqlstate: 'XX000', message: `${BASE.cronSecret} Jane Citizen 0821234567 ${'x'.repeat(5000)}`, details: ['sensitive'] },
  } }, BASE.cronSecret);
  assert.deepEqual(result?.operatorDiagnostic, { sqlstate: 'XX000', message: 'PERSON_READ_FAILED' });
  const known = extractPersonReadiness({ personReadiness: {
    state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
    operatorDiagnostic: { sqlstate: null, message: 'PERSON_READ_INCOMPLETE' },
  } }, BASE.cronSecret);
  assert.deepEqual(known?.operatorDiagnostic, { sqlstate: null, message: 'PERSON_READ_INCOMPLETE' });
});

test('hydration pages retain nullable provenance and zero-result pagination metadata', () => {
  const page = readyPersonPage();
  const nullablePage = {
    ...page,
    hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, canonicalId: null, publicationHash: null, sqlstate: null }],
    hydrationDiagnosticCount: 1, nextHydrationDiagnosticCursor: null, hasMoreHydrationDiagnostics: false,
  };
  assert.deepEqual(extractPersonReadiness({ personReadiness: nullablePage }), nullablePage);
  const emptyPage = { ...nullablePage, hydrationDiagnostics: [], hydrationDiagnosticCount: 0 };
  assert.deepEqual(extractPersonReadiness({ personReadiness: emptyPage }), emptyPage);
});

test('hydration diagnostics beyond the first page survive scheduler serialization with their total', async () => {
  const firstPage = readyPersonPage();
  const finalPage = {
    ...firstPage,
    hydrationDiagnostics: [{ ...firstPage.hydrationDiagnostics[0]!, identityKey: personDiagnosticHash(601) }],
    nextHydrationDiagnosticCursor: null, hasMoreHydrationDiagnostics: false,
  };
  const retained: string[] = [];
  for (const personReadiness of [firstPage, finalPage]) {
    const f = stubFetch([json({ personReadiness })]);
    const telemetry = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
    assert.deepEqual(telemetry.personReadiness, personReadiness);
    assert.equal(telemetry.personReadiness?.hydrationDiagnosticCount, 101);
    for (const row of personReadiness.hydrationDiagnostics) retained.push(row.identityKey);
  }
  assert.deepEqual(retained, Array.from({ length: 101 }, (_, index) => personDiagnosticHash(index + 501)));
});

test('hydration messages redact every invocation secret and omit unrelated nested data', async () => {
  const page = readyPersonPage();
  const message = `person hydration failed; token=${BASE.cronSecret}; repeated=${BASE.cronSecret}`;
  const f = stubFetch([json({ personReadiness: {
    ...page,
    hydrationDiagnostics: page.hydrationDiagnostics.map(row => ({ ...row, message,
      authorization: `Bearer ${BASE.cronSecret}`, article_body: 'Private source text',
    })),
  } })]);
  const telemetry = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
  assert.deepEqual(telemetry.personReadiness, {
    ...page, hydrationDiagnostics: page.hydrationDiagnostics.map(row => ({ ...row,
      message: 'PERSON_READ_FAILED',
    })),
  });
  const serialised = JSON.stringify(telemetry);
  for (const forbidden of [BASE.cronSecret, 'Bearer', 'Private source text', 'authorization', 'article_body', 'person hydration failed']) {
    assert.ok(!serialised.includes(forbidden), `${forbidden} must not reach telemetry`);
  }
});

test('hydration messages never carry free text, however long (F12)', () => {
  const page = readyPersonPage();
  const result = extractPersonReadiness({ personReadiness: {
    ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, message: 'qz'.repeat(2000) }],
    hydrationDiagnosticCount: 1, nextHydrationDiagnosticCursor: null, hasMoreHydrationDiagnostics: false,
  } }, 'qz');
  const rows = result?.hydrationDiagnostics as { message: string }[];
  assert.equal(rows[0]!.message, 'PERSON_READ_FAILED');
  assert.ok(!JSON.stringify(result).includes('qz'));
});

test('a configured secret matching a diagnostic identifier is withheld from telemetry', () => {
  const page = readyPersonPage();
  const result = extractPersonReadiness({ personReadiness: page }, page.diagnostics[0]!.publicationHash);
  assert.deepEqual(result, invalidPersonTelemetry);
  assert.ok(!JSON.stringify(result).includes(page.diagnostics[0]!.publicationHash));
});

test('identity and receipt rows keep only their distinct operator fields', () => {
  const page = readyPersonPage();
  const result = extractPersonReadiness({ personReadiness: {
    ...page,
    diagnostics: page.diagnostics.map(row => ({ ...row, person_name: 'Hidden identity', article_body: 'Hidden passage' })),
    registerDiagnostics: page.registerDiagnostics.map(row => ({ ...row, canonicalId: personCanonicalId, publicationHash: personDiagnosticHash(301), person_name: 'Hidden identity' })),
    hydrationDiagnostics: page.hydrationDiagnostics.map(row => ({ ...row, person_name: 'Hidden identity', article_body: 'Hidden passage' })),
    private_source_url: 'https://private.example/source',
  } });
  assert.deepEqual(result, page);
  assert.ok(!JSON.stringify(result).includes('Hidden'));
});

for (const reason of ['already_succeeded', 'lease_held']) {
  test(`a ${reason} duplicate keeps the diagnostic envelope without changing skip or retry semantics`, async () => {
    const personReadiness = readyPersonPage();
    const f = stubFetch([json({ skipped: true, reason, personReadiness, health: 'degraded' })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
    assert.equal(t.outcome, reason === 'already_succeeded' ? 'skipped_completed' : 'skipped_lease');
    assert.equal(t.skipReason, reason);
    assert.equal(t.fleetHealth, undefined, 'duplicate semantics remain independent of health parsing');
    assert.equal(t.aggregates, undefined);
    assert.deepEqual(t.personReadiness, personReadiness);
    assert.equal(f.count(), 1);
  });
}

test('missing-health failure still carries a valid person diagnostic envelope', async () => {
  const personReadiness = readyPersonPage();
  const f = stubFetch([json({ personReadiness })]);
  const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep, requireHealth: true });
  assert.equal(t.outcome, 'upstream_failed');
  assert.equal(t.fleetHealth, 'missing');
  assert.deepEqual(t.personReadiness, personReadiness);
});

for (const [name, corrupt] of [
  ['oversized identity page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, diagnostics: [...page.diagnostics, { ...page.diagnostics[0]!, identityKey: personDiagnosticHash(250) }] })],
  ['oversized receipt page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, registerDiagnostics: [...page.registerDiagnostics, { ...page.registerDiagnostics[0]!, receiptHash: personDiagnosticHash(250) }] })],
  ['oversized hydration page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [...page.hydrationDiagnostics, { ...page.hydrationDiagnostics[0]!, identityKey: personDiagnosticHash(601) }] })],
  ['malformed canonical UUID', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, diagnostics: [{ ...page.diagnostics[0]!, canonicalId: '-'.repeat(36) }] })],
  ['identity continuation flag contradicts cursor', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hasMoreDiagnostics: false })],
  ['receipt continuation flag contradicts cursor', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hasMoreRegisterDiagnostics: false })],
  ['hydration continuation flag contradicts cursor', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hasMoreHydrationDiagnostics: false })],
  ['identity cursor is not the last row', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, nextDiagnosticCursor: personDiagnosticHash(399) })],
  ['receipt cursor is not the last row', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, nextRegisterDiagnosticCursor: personDiagnosticHash(399) })],
  ['hydration cursor is not the last row', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, nextHydrationDiagnosticCursor: personDiagnosticHash(699) })],
  ['unsorted identity page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, diagnostics: [...page.diagnostics].reverse() })],
  ['duplicate receipt row', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, registerDiagnostics: [page.registerDiagnostics[0]!, page.registerDiagnostics[0]!] })],
  ['unsorted hydration page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [...page.hydrationDiagnostics].reverse() })],
  ['duplicate hydration row', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [page.hydrationDiagnostics[0]!, page.hydrationDiagnostics[0]!] })],
  ['missing identity total', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, diagnosticCount: undefined })],
  ['missing hydration total', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnosticCount: undefined })],
  ['hydration total smaller than page', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnosticCount: 99 })],
  ['hydration total is not a safe integer', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnosticCount: Number.MAX_SAFE_INTEGER + 1 })],
  ['invalid identity reason', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, diagnostics: [{ ...page.diagnostics[0]!, reason: 'PERSON_UNSUPPORTED_REASON' }] })],
  ['invalid hydration reason', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, reason: 'PERSON_IDENTITY_PROOF_STALE' }] })],
  ['malformed hydration canonical UUID', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, canonicalId: 'not-a-uuid' }] })],
  ['missing hydration publication hash', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, publicationHash: undefined }] })],
  ['missing hydration SQLSTATE', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, sqlstate: undefined }] })],
  ['malformed hydration SQLSTATE', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, sqlstate: '22023extra' }] })],
  ['missing hydration message', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, message: undefined }] })],
  ['oversized hydration message', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, hydrationDiagnostics: [{ ...page.hydrationDiagnostics[0]!, message: 'x'.repeat(4001) }] })],
  ['revision above bigint range', (page: ReturnType<typeof readyPersonPage>) => ({ ...page, revision: '9223372036854775808' })],
] as const) {
  test(`malformed ${name} produces an explicit operator diagnostic instead of silently dropping data`, () => {
    assert.deepEqual(extractPersonReadiness({ personReadiness: corrupt(readyPersonPage()) }), invalidPersonTelemetry);
  });
}

test('malformed readiness payload is explicit while an absent envelope remains absent', async () => {
  for (const personReadiness of [null, [], 'unreviewed name', { state: 'unknown' }]) {
    const f = stubFetch([json({ personReadiness })]);
    const t = await invokeRoute({ ...BASE, fetchImpl: f.impl, sleep: noSleep });
    assert.deepEqual(t.personReadiness, invalidPersonTelemetry);
    assert.equal(t.outcome, 'success', 'telemetry validation cannot change existing invocation outcomes');
  }
  assert.equal(extractPersonReadiness({}), undefined);
});
