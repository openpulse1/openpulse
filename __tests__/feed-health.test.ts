import { describe, it, expect } from 'vitest';
import {
  classifyFetchError, assessSystemic, assessFleet, breakerActionFor, capacityExhausted,
  SYSTEMIC_FAILURE_RATE, type FeedErrorClass, type FeedOutcome,
} from '@/lib/ingestion/feed-health';

/** One clean, fully processed outcome. */
const good = (over: Partial<FeedOutcome> = {}): FeedOutcome => ({
  feedId: 'f', ok: true, fetched: 5, excludedByAge: 0, excludedByFeedCap: 0,
  excludedByRunCap: 0, processed: 5, itemsSaved: 5, duplicates: 0, discarded: 0,
  leftUnprocessed: 0, ...over,
});

/** One failed outcome of a given class. */
const failure = (cls: FeedErrorClass): FeedOutcome => ({
  feedId: `f-${cls}`, ok: false, errorClass: cls,
  fetched: 0, excludedByAge: 0, excludedByFeedCap: 0, excludedByRunCap: 0,
  processed: 0, itemsSaved: 0, duplicates: 0, discarded: 0, leftUnprocessed: 0,
});

const fail = (n: number, cls: FeedErrorClass): FeedOutcome[] =>
  Array.from({ length: n }, (_, i) => ({
    feedId: `f-${cls}-${i}`, ok: false, errorClass: cls,
    fetched: 0, excludedByAge: 0, excludedByFeedCap: 0, excludedByRunCap: 0,
    processed: 0, itemsSaved: 0, duplicates: 0, discarded: 0, leftUnprocessed: 0,
  }));
const ok = (n: number, items = 3): FeedOutcome[] =>
  Array.from({ length: n }, (_, i) => ({
    feedId: `ok-${i}`, ok: true, fetched: items, excludedByAge: 0, excludedByFeedCap: 0,
    excludedByRunCap: 0, processed: items, itemsSaved: items, duplicates: 0, discarded: 0,
    leftUnprocessed: 0,
  }));

describe('error classification', () => {
  it.each([
    ['Invalid IP address: undefined', 'LOOKUP_CONTRACT_ERROR'],
    ['REMOTE_ADDRESS_BLOCKED', 'SSRF_REJECTED'],
    ['REMOTE_HOST_BLOCKED', 'SSRF_REJECTED'],
    ['REMOTE_DNS_FAILED', 'DNS_FAILURE'],
    ['REMOTE_TIMEOUT', 'TIMEOUT'],
    ['CERT_HAS_EXPIRED', 'TLS_FAILURE'],
    ['RSS_HTTP_403', 'HTTP_403_FORBIDDEN'],
    ['RSS_HTTP_404', 'HTTP_404_GONE'],
    ['RSS_HTTP_429', 'HTTP_429_THROTTLED'],
    ['RSS_HTTP_503', 'HTTP_5XX_SERVER'],
    ['RSS_HTTP_418', 'HTTP_4XX_CLIENT'],
    ['RSS_ACCESS_CHALLENGE', 'SOURCE_ACCESS_CHALLENGE'],
    ['RSS_NON_FEED_RESPONSE', 'NON_FEED_RESPONSE'],
    ['Unexpected close tag', 'XML_PARSE_FAILURE'],
    ['EMPTY_FEED', 'EMPTY_FEED'],
    ['REMOTE_RESPONSE_TOO_LARGE', 'RESPONSE_TOO_LARGE'],
  ])('classifies %s as %s', (msg, expected) => {
    expect(classifyFetchError(new Error(msg))).toBe(expected);
  });

  it('falls closed to INTERNAL_ERROR for anything unrecognised', () => {
    // Failing closed here suppresses breaker damage rather than causing it.
    expect(classifyFetchError(new Error('something nobody predicted'))).toBe('INTERNAL_ERROR');
    expect(classifyFetchError(null)).toBe('INTERNAL_ERROR');
  });
});

describe('combined socket failures preserve source-local classification', () => {
  const socketError = (code: string) => Object.assign(new Error(''), { code });
  const cases: Array<[string[], FeedErrorClass]> = [
    [['ENETUNREACH', 'ETIMEDOUT'], 'TIMEOUT'],
    [['ETIMEDOUT', 'ENETUNREACH'], 'TIMEOUT'],
    [['ENETUNREACH', 'ECONNRESET'], 'CONNECTION_RESET'],
    [['ECONNREFUSED', 'ECONNREFUSED'], 'CONNECTION_REFUSED'],
    [['ENETUNREACH', 'EHOSTUNREACH'], 'HOST_UNREACHABLE'],
  ];
  it.each(cases)('classifies %j as %s without relying on the top-level message', (codes, expected) => {
    const error = new AggregateError(codes.map(socketError));
    const code = classifyFetchError(error);
    expect(code).toBe(expected);
    expect(breakerActionFor(failure(code), { applyBreakerTransitions: true })).toBe('increment');
  });

  it('keeps TLS and SSRF rejections distinct from retryable connection failures', () => {
    expect(classifyFetchError(new AggregateError([socketError('ECONNRESET'), new Error('CERT_HAS_EXPIRED')]))).toBe('TLS_FAILURE');
    const code = classifyFetchError(new AggregateError([socketError('ETIMEDOUT'), new Error('REMOTE_ADDRESS_BLOCKED')]));
    expect(code).toBe('SSRF_REJECTED');
    expect(breakerActionFor(failure(code), { applyBreakerTransitions: false })).toBe('quarantine');
  });

  it('does not blame the source when any failure is an unknown application error', () => {
    const code = classifyFetchError(new AggregateError([socketError('ECONNRESET'), new Error('unexpected application fault')]));
    expect(code).toBe('INTERNAL_ERROR');
    expect(breakerActionFor(failure(code), { applyBreakerTransitions: true })).toBe('none');
  });

  it('bounds malformed, oversized and cyclic aggregate inspection', () => {
    const cyclic = new AggregateError([]);
    cyclic.errors.push(cyclic);
    for (const error of [new AggregateError([]), new AggregateError(Array.from({ length: 17 }, () => socketError('ECONNRESET'))), cyclic]) {
      expect(classifyFetchError(error)).toBe('INTERNAL_ERROR');
    }
  });
});

describe('systemic thresholds — the exact boundaries', () => {
  it.each([
    [2, 3, false], [3, 3, true],
    [3, 5, false], [4, 5, true],
    [20, 30, false], [21, 30, true],
  ])('%i failures of %i -> systemic=%s', (f, total, expected) => {
    const outcomes = [...fail(f, 'DNS_FAILURE'), ...ok(total - f)];
    expect(assessSystemic(outcomes).systemic).toBe(expected);
  });

  it('is not systemic below the minimum sample size', () => {
    expect(assessSystemic(fail(2, 'DNS_FAILURE')).systemic).toBe(false);
  });

  it('requires a dominant class, not just a high failure rate', () => {
    // 4 of 4 failed but across 4 classes: an unhealthy day, not one defect.
    const mixed = [
      ...fail(1, 'DNS_FAILURE'), ...fail(1, 'TIMEOUT'),
      ...fail(1, 'HTTP_5XX_SERVER'), ...fail(1, 'XML_PARSE_FAILURE'),
    ];
    expect(assessSystemic(mixed).systemic).toBe(false);
  });

  it('applies the absolute override regardless of ratio', () => {
    // 10 sharing one fingerprint among 100 is 10% — still systemic.
    const outcomes = [...fail(10, 'LOOKUP_CONTRACT_ERROR'), ...ok(90)];
    expect(assessSystemic(outcomes).systemic).toBe(true);
  });

  it('never lets SSRF drive a systemic verdict', () => {
    // 3/3 SSRF is three compromised publishers, not our bug.
    expect(assessSystemic(fail(3, 'SSRF_REJECTED')).systemic).toBe(false);
  });

  it('uses a 0.70 gate, so 0.50 would be wrong', () => {
    expect(SYSTEMIC_FAILURE_RATE).toBeCloseTo(0.70, 5);
    expect(assessSystemic([...fail(2, 'DNS_FAILURE'), ...ok(2)]).systemic).toBe(false);
  });
});

describe('fleet assessment and breaker suppression', () => {
  it('reports config_error and suppresses breakers when nothing is configured', () => {
    const a = assessFleet({ configured: 0, eligible: 0, attempted: 0, outcomes: [] });
    expect(a.health).toBe('config_error');
    expect(a.code).toBe('NO_ACTIVE_FEEDS');
    expect(a.applyBreakerTransitions).toBe(false);
  });

  it('reports fleet_unavailable when every feed is breaker-blocked', () => {
    const a = assessFleet({ configured: 20, eligible: 0, attempted: 0, outcomes: [] });
    expect(a.health).toBe('fleet_unavailable');
    expect(a.applyBreakerTransitions).toBe(false);
  });

  it('SUPPRESSES all breaker transitions on a systemic run', () => {
    // The August failure mode: our defect must not retire the fleet.
    const a = assessFleet({
      configured: 30, eligible: 30, attempted: 30,
      outcomes: fail(30, 'LOOKUP_CONTRACT_ERROR'),
    });
    expect(a.health).toBe('systemic_failure');
    expect(a.applyBreakerTransitions).toBe(false);
  });

  it('APPLIES breaker transitions when all failures are source-local', () => {
    const a = assessFleet({
      configured: 4, eligible: 4, attempted: 4,
      outcomes: [...fail(1,'HTTP_404_GONE'), ...fail(1,'TIMEOUT'), ...fail(1,'XML_PARSE_FAILURE'), ...ok(1)],
    });
    expect(a.health).toBe('degraded');
    expect(a.applyBreakerTransitions).toBe(true);
  });

  it('distinguishes healthy_no_items from degraded', () => {
    expect(assessFleet({ configured: 3, eligible: 3, attempted: 3, outcomes: ok(3, 0) }).health)
      .toBe('healthy_no_items');
    expect(assessFleet({ configured: 3, eligible: 3, attempted: 3, outcomes: ok(3, 5) }).health)
      .toBe('healthy');
  });

  it('treats an all-duplicate run as healthy', () => {
    const dupes: FeedOutcome[] = [{ feedId: 'a', ok: true, fetched: 10, excludedByAge: 0, excludedByFeedCap: 0,
       excludedByRunCap: 0, processed: 10, itemsSaved: 0, duplicates: 10, discarded: 0,
       leftUnprocessed: 0 }];
    expect(assessFleet({ configured: 1, eligible: 1, attempted: 1, outcomes: dupes }).health).toBe('healthy');
  });

  it('reports fleet_failed when every source-local fetch fails', () => {
    const a = assessFleet({
      configured: 3, eligible: 3, attempted: 3,
      outcomes: [...fail(1,'HTTP_404_GONE'), ...fail(1,'HTTP_403_FORBIDDEN'), ...fail(1,'XML_PARSE_FAILURE')],
    });
    expect(a.health).toBe('fleet_failed');
    expect(a.applyBreakerTransitions).toBe(true);
  });
});


// ---------------------------------------------------------------------------
// Source-local transport, redirect, encoding and URL classes.
// Every one of these is a fact about ONE publisher, so each must advance that
// feed's breaker and none may be mistaken for our own defect.
// ---------------------------------------------------------------------------

describe('source-local error classes', () => {
  const cases: Array<[string, unknown, FeedErrorClass]> = [
    ['connection refused', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'CONNECTION_REFUSED'],
    ['connection reset', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'CONNECTION_RESET'],
    ['broken pipe', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), 'CONNECTION_RESET'],
    ['host unreachable', Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }), 'HOST_UNREACHABLE'],
    ['network unreachable', Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }), 'HOST_UNREACHABLE'],
    ['redirect without a location', new Error('REMOTE_REDIRECT_INVALID'), 'REDIRECT_INVALID'],
    ['redirect loop', new Error('REMOTE_REDIRECT_LIMIT'), 'REDIRECT_LIMIT'],
    ['rejected content encoding', new Error('REMOTE_ENCODING_BLOCKED'), 'ENCODING_REJECTED'],
    ['malformed source url', new Error('REMOTE_URL_INVALID'), 'SOURCE_URL_INVALID'],
    ['dns never answered', new Error('REMOTE_DNS_TIMEOUT'), 'DNS_FAILURE'],
    ['incomplete certificate chain', Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), 'TLS_FAILURE'],
    ['missing issuer certificate', Object.assign(new Error('unable to get issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT' }), 'TLS_FAILURE'],
    ['missing local issuer certificate', Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }), 'TLS_FAILURE'],
    ['self-signed certificate in chain', Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }), 'TLS_FAILURE'],
    ['certificate hostname mismatch', Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'TLS_FAILURE'],
  ];

  for (const [label, err, expected] of cases) {
    it(`classifies ${label} as ${expected}`, () => {
      expect(classifyFetchError(err)).toBe(expected);
    });

    it(`${label} advances that feed's breaker and nothing else`, () => {
      const outcome = failure(expected);
      expect(breakerActionFor(outcome, { applyBreakerTransitions: true })).toBe('increment');
      // Suppressed under a systemic verdict, like every other source-local class.
      expect(breakerActionFor(outcome, { applyBreakerTransitions: false })).toBe('none');
    });
  }

  it('a malformed source URL is NOT treated as an SSRF rejection', () => {
    // Nothing was reached and nothing was refused for safety: it is the
    // source's own record being wrong, and quarantining for it would need a
    // human to clear a typo.
    expect(classifyFetchError(new Error('REMOTE_URL_INVALID'))).not.toBe('SSRF_REJECTED');
    expect(breakerActionFor(failure('SOURCE_URL_INVALID'), { applyBreakerTransitions: true }))
      .toBe('increment');
  });

  it('an unrecognised application or database fault stays INTERNAL_ERROR', () => {
    for (const err of [
      new Error('column "x" does not exist'),
      new Error('Cannot read properties of undefined'),
      new Error(''),
      null,
      undefined,
      { code: 'SOME_PG_CODE' },
    ]) {
      expect(classifyFetchError(err)).toBe('INTERNAL_ERROR');
    }
    // And never penalises a feed, at any sample size.
    expect(breakerActionFor(failure('INTERNAL_ERROR'), { applyBreakerTransitions: true })).toBe('none');
  });

  it('every declared class has a defined breaker action', () => {
    const all: FeedErrorClass[] = [
      'DNS_FAILURE', 'TLS_FAILURE', 'TIMEOUT', 'CONNECTION_REFUSED', 'CONNECTION_RESET',
      'HOST_UNREACHABLE', 'REDIRECT_INVALID', 'REDIRECT_LIMIT', 'ENCODING_REJECTED',
      'SOURCE_URL_INVALID', 'HTTP_403_FORBIDDEN', 'HTTP_404_GONE', 'HTTP_429_THROTTLED',
      'HTTP_4XX_CLIENT', 'HTTP_5XX_SERVER', 'XML_PARSE_FAILURE', 'EMPTY_FEED',
      'SOURCE_ACCESS_CHALLENGE', 'NON_FEED_RESPONSE',
      'RESPONSE_TOO_LARGE', 'SSRF_REJECTED', 'LOOKUP_CONTRACT_ERROR', 'INTERNAL_ERROR',
    ];
    for (const cls of all) {
      const action = breakerActionFor(failure(cls), { applyBreakerTransitions: true });
      expect(['none', 'increment', 'quarantine']).toContain(action);
    }
    expect(all).toHaveLength(23);
  });
});

describe('capacity verdict', () => {
  it('is not exhausted when nothing was left behind', () => {
    expect(capacityExhausted({ unattempted: 0, leftUnprocessed: 0, excludedByRunCap: 0 })).toBe(false);
  });

  for (const field of ['unattempted', 'leftUnprocessed', 'excludedByRunCap'] as const) {
    it(`is exhausted when ${field} is non-zero`, () => {
      const base = { unattempted: 0, leftUnprocessed: 0, excludedByRunCap: 0 };
      expect(capacityExhausted({ ...base, [field]: 1 })).toBe(true);
    });
  }

  it('an unattempted feed degrades an otherwise perfect run', () => {
    const a = assessFleet({ configured: 3, eligible: 3, attempted: 2, outcomes: [good(), good()], unattempted: 1 });
    expect(a.health).toBe('degraded');
    expect(a.code).toBe('CAPACITY_EXHAUSTED');
    // Still allowed to record what it learned about the feeds it did reach.
    expect(a.applyBreakerTransitions).toBe(true);
  });

  it('items left unprocessed degrade the run', () => {
    const a = assessFleet({ configured: 1, eligible: 1, attempted: 1, outcomes: [good({ leftUnprocessed: 4 })] });
    expect(a.code).toBe('CAPACITY_EXHAUSTED');
  });

  it('items dropped by the run ceiling degrade the run', () => {
    const a = assessFleet({ configured: 1, eligible: 1, attempted: 1, outcomes: [good({ excludedByRunCap: 7 })] });
    expect(a.code).toBe('CAPACITY_EXHAUSTED');
  });

  it('age and per-feed cap exclusions are NOT capacity exhaustion', () => {
    // A healthy archive and a first activation are not shortfalls.
    const a = assessFleet({
      configured: 1, eligible: 1, attempted: 1,
      outcomes: [good({ excludedByAge: 40, excludedByFeedCap: 12 })],
    });
    expect(a.health).toBe('healthy');
  });

  it('a totally failed fleet still reports fleet_failed, not capacity', () => {
    const bad = failure('HTTP_404_GONE');
    const a = assessFleet({ configured: 1, eligible: 1, attempted: 1, outcomes: [bad], unattempted: 3 });
    expect(a.code).toBe('ALL_FEEDS_FAILED');
  });

  it('a systemic verdict still wins over capacity', () => {
    const outcomes = Array.from({ length: 4 }, () => failure('LOOKUP_CONTRACT_ERROR'));
    const a = assessFleet({ configured: 4, eligible: 4, attempted: 4, outcomes, unattempted: 2 });
    expect(a.health).toBe('systemic_failure');
    expect(a.applyBreakerTransitions).toBe(false);
  });
});

describe('health-write failures', () => {
  it('degrade an otherwise perfect run', () => {
    const a = assessFleet({ configured: 1, eligible: 1, attempted: 1, outcomes: [good()], healthWriteFailures: 1 });
    expect(a.health).toBe('degraded');
    expect(a.code).toBe('HEALTH_WRITE_FAILED');
  });

  it('take precedence over capacity, because the record itself is wrong', () => {
    const a = assessFleet({
      configured: 2, eligible: 2, attempted: 1, outcomes: [good()],
      unattempted: 1, healthWriteFailures: 2,
    });
    expect(a.code).toBe('HEALTH_WRITE_FAILED');
  });

  it('do not resurrect a systemic run into a writable one', () => {
    const outcomes = Array.from({ length: 4 }, () => failure('LOOKUP_CONTRACT_ERROR'));
    const a = assessFleet({ configured: 4, eligible: 4, attempted: 4, outcomes, healthWriteFailures: 1 });
    expect(a.health).toBe('systemic_failure');
  });
});


describe('classification shortfalls', () => {
  it('degrade an otherwise perfect run', () => {
    const a = assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()],
      classificationIncomplete: 3,
    });
    expect(a.health).toBe('degraded');
    expect(a.code).toBe('CLASSIFICATION_INCOMPLETE');
    // Still allowed to record feed health: the feeds themselves were fine.
    expect(a.applyBreakerTransitions).toBe(true);
  });

  it('rank below capacity and health-write failures, which are not self-repairing', () => {
    expect(assessFleet({
      configured: 2, eligible: 2, attempted: 1, outcomes: [good()],
      unattempted: 1, classificationIncomplete: 3,
    }).code).toBe('CAPACITY_EXHAUSTED');

    expect(assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()],
      healthWriteFailures: 1, classificationIncomplete: 3,
    }).code).toBe('HEALTH_WRITE_FAILED');
  });

  it('rank below a failing feed', () => {
    const a = assessFleet({
      configured: 2, eligible: 2, attempted: 2,
      outcomes: [good(), failure('HTTP_404_GONE')],
      classificationIncomplete: 3,
    });
    expect(a.code).toBe('PARTIAL_SUCCESS');
  });

  it('do not fire when everything was classified', () => {
    const a = assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()],
      classificationIncomplete: 0,
    });
    expect(a.health).toBe('healthy');
  });

  it('never turn a systemic run into a writable one', () => {
    const outcomes = Array.from({ length: 4 }, () => failure('LOOKUP_CONTRACT_ERROR'));
    const a = assessFleet({
      configured: 4, eligible: 4, attempted: 4, outcomes, classificationIncomplete: 9,
    });
    expect(a.health).toBe('systemic_failure');
    expect(a.applyBreakerTransitions).toBe(false);
  });
});


describe('dedupe lookup failures', () => {
  it('degrade an otherwise perfect run', () => {
    const a = assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()], dedupeLookupFailures: 1,
    });
    expect(a.health).toBe('degraded');
    expect(a.code).toBe('DEDUPE_LOOKUP_FAILED');
    // The feeds themselves were fine, so their health may still be recorded.
    expect(a.applyBreakerTransitions).toBe(true);
  });

  it('outrank capacity, because they explain it', () => {
    // Without the lookup the ceiling was spent on duplicates, so naming
    // capacity as the cause would point an operator at the wrong thing.
    const a = assessFleet({
      configured: 2, eligible: 2, attempted: 1, outcomes: [good({ excludedByRunCap: 30 })],
      unattempted: 1, dedupeLookupFailures: 1,
    });
    expect(a.code).toBe('DEDUPE_LOOKUP_FAILED');
  });

  it('rank below a health-write failure', () => {
    const a = assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()],
      healthWriteFailures: 1, dedupeLookupFailures: 1,
    });
    expect(a.code).toBe('HEALTH_WRITE_FAILED');
  });

  it('outrank a partial failure and a classification shortfall', () => {
    const a = assessFleet({
      configured: 2, eligible: 2, attempted: 2,
      outcomes: [good(), failure('HTTP_404_GONE')],
      dedupeLookupFailures: 1, classificationIncomplete: 4,
    });
    expect(a.code).toBe('DEDUPE_LOOKUP_FAILED');
  });

  it('a small all-duplicate run with a failed lookup is never healthy', () => {
    // Nothing near the ceiling, nothing saved, nothing wrong with the feeds —
    // and still not a clean run, because it did not know what it already had.
    const a = assessFleet({
      configured: 2, eligible: 2, attempted: 2,
      outcomes: [good({ itemsSaved: 0, duplicates: 3 }), good({ itemsSaved: 0, duplicates: 3 })],
      dedupeLookupFailures: 1,
    });
    expect(a.health).not.toBe('healthy');
    expect(a.health).toBe('degraded');
    expect(a.code).toBe('DEDUPE_LOOKUP_FAILED');
  });

  it('do not fire when the lookup succeeded', () => {
    expect(assessFleet({
      configured: 1, eligible: 1, attempted: 1, outcomes: [good()], dedupeLookupFailures: 0,
    }).health).toBe('healthy');
  });

  it('never turn a systemic run into a writable one', () => {
    const outcomes = Array.from({ length: 4 }, () => failure('LOOKUP_CONTRACT_ERROR'));
    const a = assessFleet({
      configured: 4, eligible: 4, attempted: 4, outcomes, dedupeLookupFailures: 1,
    });
    expect(a.health).toBe('systemic_failure');
    expect(a.applyBreakerTransitions).toBe(false);
  });
});
