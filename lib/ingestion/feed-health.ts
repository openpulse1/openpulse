/**
 * Fleet-health classification for RSS ingestion.
 *
 * Pure and dependency-free so every threshold is testable without a network,
 * a database or a clock. The August outage was invisible because the route
 * reported HTTP 200 with zero feeds; these types make "the run happened" and
 * "the fleet is healthy" separately expressible.
 */

/** Shared by scheduled ingestion, operator resets and source-status reporting. */
export const CIRCUIT_BREAKER_THRESHOLD = 10;

/** Stable, sanitized error codes. Never a raw driver or publisher message:
 *  those carry URLs, hostnames and occasionally credentials. */
export type FeedErrorClass =
  | 'DNS_FAILURE'
  | 'TLS_FAILURE'
  | 'TIMEOUT'
  | 'CONNECTION_REFUSED'
  | 'CONNECTION_RESET'
  | 'HOST_UNREACHABLE'
  | 'REDIRECT_INVALID'
  | 'REDIRECT_LIMIT'
  | 'ENCODING_REJECTED'
  | 'SOURCE_URL_INVALID'
  | 'HTTP_403_FORBIDDEN'
  | 'HTTP_404_GONE'
  | 'HTTP_429_THROTTLED'
  | 'HTTP_4XX_CLIENT'
  | 'HTTP_5XX_SERVER'
  | 'SOURCE_ACCESS_CHALLENGE'
  | 'NON_FEED_RESPONSE'
  | 'XML_PARSE_FAILURE'
  | 'EMPTY_FEED'
  | 'RESPONSE_TOO_LARGE'
  | 'SSRF_REJECTED'
  | 'LOOKUP_CONTRACT_ERROR'
  | 'INTERNAL_ERROR';

/** Our defect, not the publisher's. These are systemic on sight: a lookup or
 *  invariant failure is identical for every feed, so counting it against
 *  individual feeds retires a healthy fleet — which is exactly what happened. */
export const INTERNAL_ERROR_CLASSES: ReadonlySet<FeedErrorClass> = new Set([
  'LOOKUP_CONTRACT_ERROR',
  'INTERNAL_ERROR',
]);

/** Source-local security failure. A publisher redirecting to a private address
 *  is compromised, misconfigured or hostile — a fact about THAT source. It is
 *  never systemic, and it warrants a human, not a slow breaker count. */
export const QUARANTINE_CLASSES: ReadonlySet<FeedErrorClass> = new Set(['SSRF_REJECTED']);

export type FleetHealth =
  | 'healthy'
  | 'healthy_no_items'
  | 'degraded'
  | 'fleet_failed'
  | 'systemic_failure'
  | 'fleet_unavailable'
  | 'config_error';

/** Work the run could not reach. Every one of these means real articles were
 *  left on the floor, so none of them may report as a healthy run: a fleet
 *  that silently ingests half its sources is the failure mode this package
 *  exists to end. */
export interface CapacityShortfall {
  /** Feeds never claimed, because too little budget remained. */
  unattempted: number;
  /** Items fetched and selected but never persisted before the deadline. */
  leftUnprocessed: number;
  /** Items dropped by the global per-run ceiling. */
  excludedByRunCap: number;
}

export function capacityExhausted(c: CapacityShortfall): boolean {
  return c.unattempted > 0 || c.leftUnprocessed > 0 || c.excludedByRunCap > 0;
}

/** Maps a thrown error to a stable class. Falls closed to INTERNAL_ERROR:
 *  an unrecognised failure is more likely ours than the publisher's, and
 *  INTERNAL_ERROR suppresses breaker damage rather than causing it. */
export function classifyFetchError(err: unknown): FeedErrorClass {
  if (err instanceof AggregateError) return classifyConnectionAggregate(err);
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const code = (err as { code?: string } | null)?.code ?? '';
  const m = `${code} ${raw}`;

  if (/Invalid IP address|ERR_INVALID_IP|lookup .*undefined/i.test(m)) return 'LOOKUP_CONTRACT_ERROR';
  if (/REMOTE_ADDRESS_BLOCKED|REMOTE_HOST_BLOCKED|REMOTE_URL_SCHEME_BLOCKED|REMOTE_URL_CREDENTIALS_BLOCKED|REMOTE_URL_PORT_BLOCKED/.test(m)) {
    return 'SSRF_REJECTED';
  }
  // A malformed feed URL is the source's own record being wrong. It is not an
  // SSRF rejection: nothing was reached, and nothing was refused for safety.
  if (/REMOTE_URL_INVALID/.test(m)) return 'SOURCE_URL_INVALID';
  if (/REMOTE_DNS_TIMEOUT|REMOTE_DNS_FAILED|ENOTFOUND|EAI_AGAIN/.test(m)) return 'DNS_FAILURE';
  // Transport refusals are source-local facts: this host, right now, said no.
  if (/ECONNREFUSED/.test(m)) return 'CONNECTION_REFUSED';
  if (/ECONNRESET|EPIPE|ERR_STREAM_PREMATURE_CLOSE|socket hang up/i.test(m)) return 'CONNECTION_RESET';
  if (/EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL/.test(m)) return 'HOST_UNREACHABLE';
  if (/REMOTE_REDIRECT_INVALID/.test(m)) return 'REDIRECT_INVALID';
  if (/REMOTE_REDIRECT_LIMIT/.test(m)) return 'REDIRECT_LIMIT';
  if (/REMOTE_ENCODING_BLOCKED/.test(m)) return 'ENCODING_REJECTED';
  if (/REMOTE_TIMEOUT|ETIMEDOUT|ESOCKETTIMEDOUT|timeout/i.test(m)) return 'TIMEOUT';
  // OpenSSL verification codes without a CERT_ prefix: an incomplete publisher
  // chain raised UNABLE_TO_VERIFY_LEAF_SIGNATURE and fell through to
  // INTERNAL_ERROR, so the feed never advanced its breaker.
  if (/CERT_|ERR_TLS|DEPTH_ZERO|SELF_SIGNED|EPROTO|SSL|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_CRL|INVALID_CA|unable to verify the first certificate/i.test(m)) return 'TLS_FAILURE';
  if (/REMOTE_RESPONSE_TOO_LARGE|REMOTE_BODY_TOO_LARGE|too large/i.test(m)) return 'RESPONSE_TOO_LARGE';
  if (/RSS_HTTP_403/.test(m)) return 'HTTP_403_FORBIDDEN';
  if (/RSS_HTTP_404|RSS_HTTP_410/.test(m)) return 'HTTP_404_GONE';
  if (/RSS_HTTP_429/.test(m)) return 'HTTP_429_THROTTLED';
  if (/RSS_HTTP_5\d\d/.test(m)) return 'HTTP_5XX_SERVER';
  if (/RSS_HTTP_4\d\d/.test(m)) return 'HTTP_4XX_CLIENT';
  if (/RSS_ACCESS_CHALLENGE/.test(m)) return 'SOURCE_ACCESS_CHALLENGE';
  if (/RSS_NON_FEED_RESPONSE/.test(m)) return 'NON_FEED_RESPONSE';
  if (/XML|parse|Unexpected close tag|Non-whitespace before first tag/i.test(m)) return 'XML_PARSE_FAILURE';
  if (/EMPTY_FEED/.test(m)) return 'EMPTY_FEED';
  return 'INTERNAL_ERROR';
}

const CONNECTION_ERROR_CLASSES: readonly FeedErrorClass[] = [
  'TIMEOUT', 'CONNECTION_RESET', 'CONNECTION_REFUSED', 'HOST_UNREACHABLE',
];

function classifyConnectionAggregate(error: AggregateError): FeedErrorClass {
  // Dual-stack connection attempts fail as one AggregateError. An empty top
  // level message must not turn known socket failures into an internal fault.
  const errors: unknown = error.errors;
  if (!Array.isArray(errors) || errors.length === 0 || errors.length > 16
    || errors.some(item => item instanceof AggregateError)) return 'INTERNAL_ERROR';
  const classes = errors.map(classifyFetchError);
  if (classes.includes('SSRF_REJECTED')) return 'SSRF_REJECTED';
  if (classes.includes('INTERNAL_ERROR') || classes.includes('LOOKUP_CONTRACT_ERROR')) return 'INTERNAL_ERROR';
  if (classes.includes('TLS_FAILURE')) return 'TLS_FAILURE';
  if (!classes.every(code => CONNECTION_ERROR_CLASSES.includes(code))) return 'INTERNAL_ERROR';
  // Prefer the failed reachable attempt's timeout/reset over an unreachable
  // address family, regardless of the resolver's address order.
  return CONNECTION_ERROR_CLASSES.find(code => classes.includes(code)) ?? 'INTERNAL_ERROR';
}

export interface FeedOutcome {
  feedId: string;
  ok: boolean;
  errorClass?: FeedErrorClass;
  /** Items the publisher actually returned, before any selection. */
  fetched: number;
  excludedByAge: number;
  excludedByFeedCap: number;
  excludedByRunCap: number;
  /** Selected and offered to persistence. */
  processed: number;
  itemsSaved: number;
  duplicates: number;
  discarded: number;
  /** Selected but never persisted because the run deadline arrived. */
  leftUnprocessed: number;
}

export interface SystemicVerdict {
  systemic: boolean;
  dominantErrorCode: FeedErrorClass | null;
  dominantShare: number;
  failureRate: number;
  distinctErrorClasses: number;
  reason: string;
}

/** Ratio gate. 0.70 was chosen so the rule behaves at both ends of the fleet:
 *  3/3 qualifies but 2/3 (0.667) does not; 4/5 qualifies but 3/5 does not;
 *  21/30 qualifies but 20/30 (0.667) does not. A 0.50 gate would call a single
 *  failure in a three-feed probation run "systemic". */
export const SYSTEMIC_FAILURE_RATE = 0.70;
export const SYSTEMIC_DOMINANT_SHARE = 0.80;
export const SYSTEMIC_MIN_ATTEMPTED = 3;
export const SYSTEMIC_MAX_DISTINCT_CLASSES = 2;
/** Absolute override: at this many feeds sharing one internal/transport
 *  fingerprint, proportion stops mattering. */
export const SYSTEMIC_ABSOLUTE_FEEDS = 10;

export function assessSystemic(outcomes: FeedOutcome[]): SystemicVerdict {
  const attempted = outcomes.length;
  const failures = outcomes.filter((o) => !o.ok);
  const failed = failures.length;
  const none: SystemicVerdict = {
    systemic: false, dominantErrorCode: null, dominantShare: 0,
    failureRate: attempted ? failed / attempted : 0, distinctErrorClasses: 0,
    reason: 'no failures',
  };
  if (failed === 0) return none;

  const counts = new Map<FeedErrorClass, number>();
  for (const f of failures) {
    const c = f.errorClass ?? 'INTERNAL_ERROR';
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  // SSRF is source-local and must never contribute to a systemic verdict.
  const systemicEligible = failures.filter((f) => !QUARANTINE_CLASSES.has(f.errorClass ?? 'INTERNAL_ERROR'));
  const eligibleCounts = new Map<FeedErrorClass, number>();
  for (const f of systemicEligible) {
    const c = f.errorClass ?? 'INTERNAL_ERROR';
    eligibleCounts.set(c, (eligibleCounts.get(c) ?? 0) + 1);
  }

  let dominant: FeedErrorClass | null = null;
  let dominantCount = 0;
  for (const [c, n] of eligibleCounts) if (n > dominantCount) { dominant = c; dominantCount = n; }

  const failureRate = failed / attempted;
  const dominantShare = failed ? dominantCount / failed : 0;
  const distinct = counts.size;
  const base = { dominantErrorCode: dominant, dominantShare, failureRate, distinctErrorClasses: distinct };

  // Absolute override, INTERNAL classes only. Our own defect reaching ten feeds
  // is systemic whatever the ratio says. Correlated PUBLISHER failures must
  // still clear the ratio gate: 20 of 30 feeds failing DNS is a bad network
  // day, not our bug, and retiring 20 sources over it is the damage this
  // whole mechanism exists to prevent.
  if (dominant && INTERNAL_ERROR_CLASSES.has(dominant) && dominantCount >= SYSTEMIC_ABSOLUTE_FEEDS) {
    return { ...base, systemic: true, reason: `${dominantCount} feeds share internal ${dominant}` };
  }
  if (attempted < SYSTEMIC_MIN_ATTEMPTED) {
    return { ...base, systemic: false, reason: `attempted ${attempted} < ${SYSTEMIC_MIN_ATTEMPTED}` };
  }
  if (failureRate < SYSTEMIC_FAILURE_RATE) {
    return { ...base, systemic: false, reason: `failure rate ${failureRate.toFixed(3)} < ${SYSTEMIC_FAILURE_RATE}` };
  }
  if (dominantShare < SYSTEMIC_DOMINANT_SHARE) {
    return { ...base, systemic: false, reason: `dominant share ${dominantShare.toFixed(3)} < ${SYSTEMIC_DOMINANT_SHARE}` };
  }
  if (distinct > SYSTEMIC_MAX_DISTINCT_CLASSES) {
    return { ...base, systemic: false, reason: `${distinct} distinct error classes > ${SYSTEMIC_MAX_DISTINCT_CLASSES}` };
  }
  return { ...base, systemic: true, reason: `${failed}/${attempted} failed, ${dominantShare.toFixed(2)} share of ${dominant}` };
}

export interface FleetAssessment {
  health: FleetHealth;
  code: string;
  systemic: SystemicVerdict;
  /** True only when per-feed breaker transitions may be applied. */
  applyBreakerTransitions: boolean;
}

export function assessFleet(params: {
  configured: number;
  eligible: number;
  attempted: number;
  outcomes: FeedOutcome[];
  /** Feeds never claimed. Defaults to 0 so existing callers keep working. */
  unattempted?: number;
  /** Lifecycle/health RPC writes that failed or were abandoned. */
  healthWriteFailures?: number;
  /** Articles stored without a keyword classification. */
  classificationIncomplete?: number;
  /** Run-level existence lookups that failed (0 or 1 in practice). */
  dedupeLookupFailures?: number;
}): FleetAssessment {
  const { configured, eligible, attempted, outcomes } = params;
  const unattempted = params.unattempted ?? 0;
  const healthWriteFailures = params.healthWriteFailures ?? 0;
  const classificationIncomplete = params.classificationIncomplete ?? 0;
  const dedupeLookupFailures = params.dedupeLookupFailures ?? 0;
  const shortfall: CapacityShortfall = {
    unattempted,
    leftUnprocessed: outcomes.reduce((n, o) => n + o.leftUnprocessed, 0),
    excludedByRunCap: outcomes.reduce((n, o) => n + o.excludedByRunCap, 0),
  };
  const systemic = assessSystemic(outcomes);
  const succeeded = outcomes.filter((o) => o.ok).length;
  const items = outcomes.reduce((n, o) => n + o.fetched, 0);

  if (configured === 0) {
    return { health: 'config_error', code: 'NO_ACTIVE_FEEDS', systemic, applyBreakerTransitions: false };
  }
  if (eligible === 0) {
    // Every active feed is breaker-blocked. Retrying seconds later cannot
    // change that, so this is terminal for the window, not retryable.
    return { health: 'fleet_unavailable', code: 'FLEET_UNAVAILABLE', systemic, applyBreakerTransitions: false };
  }
  if (attempted === 0) {
    return { health: 'fleet_unavailable', code: 'NO_FEEDS_ATTEMPTED', systemic, applyBreakerTransitions: false };
  }
  if (systemic.systemic) {
    // Our defect: record it, alert on it, and touch no feed's health.
    return { health: 'systemic_failure', code: 'SYSTEMIC_FAILURE', systemic, applyBreakerTransitions: false };
  }
  if (succeeded === 0) {
    return { health: 'fleet_failed', code: 'ALL_FEEDS_FAILED', systemic, applyBreakerTransitions: true };
  }
  // A run that could not record what it did is not a clean run. The feed
  // health the next run reads is now wrong, so this must reach an operator
  // rather than be absorbed as success.
  if (healthWriteFailures > 0) {
    return { health: 'degraded', code: 'HEALTH_WRITE_FAILED', systemic, applyBreakerTransitions: true };
  }
  // Ranked ABOVE capacity deliberately. Without the existence lookup the run
  // cannot tell a new article from a stored one, so it spends the ceiling on
  // duplicates — which means a CAPACITY_EXHAUSTED verdict here would name the
  // wrong cause, and a healthy verdict would be a plain lie about what the run
  // knew. The unique constraint still refuses every duplicate write, so
  // nothing is corrupted; the run is simply less informed than it reports.
  if (dedupeLookupFailures > 0) {
    return { health: 'degraded', code: 'DEDUPE_LOOKUP_FAILED', systemic, applyBreakerTransitions: true };
  }
  // Capacity is checked BEFORE partial success: an operator reading
  // PARTIAL_SUCCESS looks at the failing feed, while the actual problem is
  // that the run is too small for its fleet. Both verdicts are `degraded`, so
  // a scheduler treats them identically; only the code differs.
  if (capacityExhausted(shortfall)) {
    return { health: 'degraded', code: 'CAPACITY_EXHAUSTED', systemic, applyBreakerTransitions: true };
  }
  if (succeeded < attempted) {
    return { health: 'degraded', code: 'PARTIAL_SUCCESS', systemic, applyBreakerTransitions: true };
  }
  // Last of the degraded codes, because it is the only one the system repairs
  // by itself: the scheduled keyword sweep picks these articles up. It is
  // still degraded — until the sweep runs, the articles are stored and
  // invisible, which is the state this whole package exists to make loud.
  if (classificationIncomplete > 0) {
    return { health: 'degraded', code: 'CLASSIFICATION_INCOMPLETE', systemic, applyBreakerTransitions: true };
  }
  if (items === 0) {
    // Every feed answered correctly and had nothing new. Legitimate overnight.
    return { health: 'healthy_no_items', code: 'NO_ITEMS', systemic, applyBreakerTransitions: true };
  }
  return { health: 'healthy', code: 'OK', systemic, applyBreakerTransitions: true };
}

/** What a single feed's outcome may do to its own health record.
 *
 *  A single run-level boolean is not enough. Three things are true at once:
 *  a systemic verdict must suppress everything; an internal or database fault
 *  must never penalise the feed it happened to occur on, even when it is the
 *  only feed in the run; and an SSRF rejection is a security transition rather
 *  than a breaker step.
 */
export type BreakerAction = 'none' | 'reset' | 'increment' | 'quarantine';

export function breakerActionFor(
  outcome: FeedOutcome,
  assessment: Pick<FleetAssessment, 'applyBreakerTransitions'>
): BreakerAction {
  if (outcome.ok) {
    return assessment.applyBreakerTransitions ? 'reset' : 'none';
  }
  const cls: FeedErrorClass = outcome.errorClass ?? 'INTERNAL_ERROR';
  // A security transition applies even under fleet-level suppression: a
  // publisher redirecting inward is a fact about that source, and a systemic
  // run elsewhere is no reason to keep fetching it.
  if (QUARANTINE_CLASSES.has(cls)) return 'quarantine';
  if (!assessment.applyBreakerTransitions) return 'none';
  // Our defect, never the publisher's — no penalty at ANY sample size.
  if (INTERNAL_ERROR_CLASSES.has(cls)) return 'none';
  return 'increment';
}
