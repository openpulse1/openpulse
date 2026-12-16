import { failedSources } from './failed-sources.js';
/**
 * Calls one OpenPulse cron route and reports a structured outcome.
 *
 * This is the whole of the Azure scheduler's responsibility. It is an
 * ORCHESTRATION plane: it triggers work that already exists behind an HTTP
 * route and performs no ingestion, parsing, classification or embedding of its
 * own. Heavy workloads belong in their own resources with their own budgets.
 *
 * Extracted from the timer binding so it can be tested without an Azure host.
 */

export type InvokeOutcome =
  | 'success'
  | 'skipped_lease'
  | 'skipped_completed'
  | 'retry_exhausted'
  | 'config_error'
  | 'fleet_unavailable'
  | 'systemic_failure'
  | 'fleet_failed'
  | 'warning'
  | 'degraded'
  | 'throttled'
  | 'auth_failed'
  | 'transport_failed'
  | 'upstream_failed';

/** Outcomes the caller may treat as a normal, no-action-needed run.
 *
 *  `degraded` is deliberately ABSENT. The route reports degraded when it ran
 *  out of capacity (feeds unattempted, items left unprocessed, items dropped by
 *  the run ceiling), when a feed failed, or when it could not record what it
 *  did. All of those mean real articles were missed, so the invocation must
 *  mark Failed and surface in Application Insights rather than be absorbed as
 *  a healthy run — which is precisely how a dead fleet stayed invisible. */
export const BENIGN_OUTCOMES: readonly InvokeOutcome[] = [
  'success',
  'warning',
  'skipped_lease',
  'skipped_completed',
];

export interface InvokeTelemetry {
  /** Stable per-invocation id, supplied by the Functions host. */
  invocationId: string;
  /** Which scheduler called. Lets the route's ledger attribute an execution. */
  callerTag: 'azure';
  route: string;
  outcome: InvokeOutcome;
  /**
   * How many requests were ACTUALLY sent. Previously this field carried the
   * configured ceiling, so a run that succeeded first try still reported
   * `attempts: 3` and every dashboard built on it overstated real load.
   */
  attempts: number;
  /** The configured ceiling, so `attempts: 3` can be read as exhausted or not. */
  maxAttempts: number;
  durationMs: number;
  httpStatus: number | null;
  /** Present only when the route reported a duplicate. */
  skipReason?: string;
  /** Fleet health reported by the route inside a 200. Aggregate word only. */
  fleetHealth?: string;
  catchupState?: CatchupState;
  /** Allowlisted numeric aggregates. Never free text. */
  failedSources?: ReturnType<typeof failedSources>;
  aggregates?: Record<string, number>;
  /** Restricted, bounded entity-readiness diagnostics for operators. */
  personReadiness?: Record<string, unknown>;
  /** Present only when the overall deadline, not the ceiling, stopped retries. */
  deadlineExceeded?: true;
}

type CatchupState = 'normal' | 'history_unknown' | 'history_read_failed' | 'complete' | 'incomplete';

function extractCatchupState(body: unknown): CatchupState | undefined {
  if (typeof body !== 'object' || body === null || !('catchup_state' in body)) return;
  const state = body.catchup_state;
  if (state === 'normal' || state === 'history_unknown' || state === 'history_read_failed'
    || state === 'complete' || state === 'incomplete') return state;
  return undefined;
}

export interface InvokeOptions {
  baseUrl: string;
  cronSecret: string;
  route: string;
  invocationId: string;
  /**
   * Per-attempt ceiling. The route declares maxDuration = 300s, so this must
   * exceed it or a healthy slow run would be aborted as a timeout.
   */
  timeoutMs?: number;
  /**
   * Overall ceiling across ALL attempts including backoff. This, not
   * maxAttempts * timeoutMs, is what the host timeout is reconciled against.
   * See RETRY BUDGET below.
   */
  deadlineMs?: number;
  maxAttempts?: number;
  /** Injected for tests so the clock can be controlled. */
  now?: () => number;
  /** Injected for tests so deadline behaviour is reachable in real time. */
  backoffMs?: readonly number[];
  /** When true, a 200 without a recognised `health` is a failure, not success.
   *  Set for the ingest route, whose 200 means "window serviced", not "healthy". */
  requireHealth?: boolean;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests so retry backoff does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 310_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const BACKOFF_MS = [2_000, 8_000];

/**
 * RETRY BUDGET vs HOST TIMEOUT
 * ---------------------------------------------------------------------------
 * These two numbers have to be reconciled explicitly, because the arithmetic
 * that looks obvious is wrong. Attempts alone bound the run at
 *
 *     3 attempts x 310s + 2s + 8s backoff = 940s
 *
 * against a host functionTimeout that was 00:06:00 = 360s. The host would have
 * killed the invocation 580s into a bad run, mid-retry, with no telemetry
 * emitted at all — the failure would have been invisible.
 *
 * Raising functionTimeout to cover 940s is the wrong fix. Flex Consumption
 * allows it (default 30 min, no maximum), but Azure grants only a 10-MINUTE
 * grace period when the platform updates underneath a running invocation, so
 * any run longer than that can be killed regardless of the configured timeout.
 *
 * So the budget is enforced in code and sized to fit inside that grace period:
 *
 *     DEFAULT_DEADLINE_MS   480s   provable worst case, enforced below
 *     functionTimeout       540s   host ceiling, 60s (12.5%) headroom
 *     platform-update grace 600s   the real constraint
 *
 * The deadline is enforced by capping each attempt's timeout at the remaining
 * budget and refusing to start an attempt that cannot make progress, so the
 * bound holds for any combination of timeouts, backoffs and attempt counts.
 *
 * Consequence, accepted deliberately: after one full 310s timeout, a retry gets
 * only the remainder rather than a fresh 310s. That is the right trade. If the
 * first attempt hung, the route is still executing server-side holding its
 * 6-minute lease, so the retry will be answered `lease_held` almost
 * immediately — it does not need 300s to find that out.
 *
 * The 230s Azure Load Balancer limit does NOT apply here: it constrains
 * HTTP-triggered functions responding to a request, and this is a timer.
 */
export const DEFAULT_DEADLINE_MS = 480_000;

/** Below this, a further attempt cannot do anything useful. */
const MIN_ATTEMPT_MS = 1_000;

/** Stable code the guarded route returns when a window used its whole budget. */
const RETRY_EXHAUSTED_CODE = 'EXECUTION_RETRY_EXHAUSTED';

/** Body shape the guarded route returns for a duplicate call. */
interface SkipBody {
  skipped?: boolean;
  reason?: string;
}

/** Fleet-health values the ingest route reports inside a 200 response.
 *  A 200 means "the window was serviced", NOT "the fleet is healthy" — the
 *  RSS fleet was dead for 21 days behind an unbroken run of 200s. */
/** Numeric aggregate fields retained from the route body. Strictly numeric and
 *  strictly allowlisted: anything else — a URL, a feed name, an article title,
 *  a nested object, a response body — must never reach telemetry. */
export const TELEMETRY_AGGREGATE_FIELDS = [
  'lag_seconds', 'diff_count', 'diff_age_seconds', 'batches', 'missing', 'orphans', 'upserts', 'deletes',
  'feeds_configured', 'feeds_eligible', 'feeds_attempted', 'feeds_succeeded',
  'feeds_errored', 'feeds_blocked', 'feeds_unattempted', 'feeds_cooldown_started',
  'fetched', 'excluded_by_age', 'excluded_by_feed_cap', 'excluded_by_run_cap',
  'left_unprocessed', 'processed', 'articles_saved', 'duplicates', 'discarded',
  'classify_launches', 'duration_ms',
  // Bookkeeping. A run whose lifecycle writes failed leaves the NEXT run
  // reading stale feed health, so the count has to reach the operator.
  'health_write_failures', 'health_writes_applied',
  // Classification. An article stored without entity_mentions is invisible on
  // the dashboard until the sweep repairs it, which is indistinguishable from
  // never having ingested it — so the shortfall is a first-class metric.
  'entities_loaded', 'classified', 'classification_pending', 'classification_errors',
  // A run that could not resolve which articles it already had spent its
  // ceiling on duplicates. Numeric so it can be summed and alerted on.
  'dedupe_lookup_failures', 'lookback_hours', 'catchup_checkpoint_failures',
  'coverage_probation_ignored',
  'entities_total', 'entities_checked', 'entities_previously_completed',
  'entities_failed', 'entities_remaining', 'work_items', 'shifts_detected',
  'snapshots_created', 'alerts_triggered',
  'documents_parked', 'documents_failed', 'sources_configured', 'sources_succeeded', 'sources_failed',
  'articles_processed', 'articles_matched', 'articles_no_match', 'articles_succeeded', 'articles_failed',
  'post_processing_errors', 'generated', 'failed', 'saved', 'collected', 'matched',
  'content_types_processed', 'content_types_previously_completed', 'content_types_errored', 'total_items_upserted',
  'channels_active', 'channels_held', 'channels_attempted', 'channels_processed', 'channels_failed', 'videos_saved', 'insert_failed', 'quota_used_estimate',
  'videos_classification_pending', 'videos_classification_failed', 'skipped_no_watchlist',
] as const;

export function extractAggregates(body: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof body !== 'object' || body === null) return out;
  const rec = body as Record<string, unknown>;
  for (const key of TELEMETRY_AGGREGATE_FIELDS) {
    const v = rec[key];
    // Finite numbers only. A numeric-looking string is rejected rather than
    // coerced: coercion is how free text reaches a metrics pipeline.
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

// Security audit F12: readiness diagnostics once kept up to 4,000 characters of free message text,
// which can carry personal or source text. Only these fixed codes are kept; anything else becomes
// PERSON_READ_FAILED. The producer sends only codes since the 7 November consumer fixes.
const READINESS_MESSAGE_CODES = new Set(['PERSON_READ_FAILED', 'PERSON_READ_INCOMPLETE', 'PERSON_READINESS_TELEMETRY_INVALID']);
function safeReadinessCode(message: string): string {
  return READINESS_MESSAGE_CODES.has(message) ? message : 'PERSON_READ_FAILED';
}

/** Retain only the restricted person-readiness envelope, never arbitrary route text. */
export function extractPersonReadiness(body: unknown, cronSecret = ''): Record<string, unknown> | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const raw = (body as Record<string, unknown>).personReadiness;
  if (raw === undefined) return undefined;
  const invalid = (): Record<string, unknown> => ({
    state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
    operatorDiagnostic: { sqlstate: null, message: 'PERSON_READINESS_TELEMETRY_INVALID' },
  });
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return invalid();
  const value = raw as Record<string, unknown>;
  if (typeof value.state !== 'string' || !['ready', 'unreconciled', 'unavailable', 'absent', 'revoked', 'not_requested'].includes(value.state)) return invalid();
  const out: Record<string, unknown> = { state: value.state };
  const hash = (item: unknown): item is string => typeof item === 'string' && /^[a-f0-9]{64}$/u.test(item);
  const sqlstate = (item: unknown) => item === null || typeof item === 'string' && /^[A-Z0-9]{5}$/u.test(item);
  const uuid = (item: unknown) => item === null || typeof item === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(item);
  const identityReasons = ['PERSON_LEGACY_RECONCILIATION_REQUIRED', 'PERSON_IDENTITY_PUBLICATION_MISMATCH', 'PERSON_IDENTITY_PROOF_STALE'];
  const registerReasons = ['PERSON_RECEIPT_MANIFEST_INVALID'];
  if (value.state === 'ready') {
    if (typeof value.revision !== 'string' || !/^[1-9]\d{0,18}$/u.test(value.revision)
      || BigInt(value.revision) > BigInt('9223372036854775807') || value.reason !== null
      || typeof value.acceptedCount !== 'number' || !Number.isSafeInteger(value.acceptedCount) || value.acceptedCount < 0) return invalid();
  } else if (value.revision !== null || (value.state === 'unavailable' ? value.reason !== 'PERSON_READ_FAILED'
    : value.state === 'unreconciled' ? !['PERSON_PUBLICATION_HEAD_MISSING', 'PERSON_PUBLICATION_HEAD_MISMATCH', 'PERSON_RECEIPT_MANIFEST_INVALID'].includes(String(value.reason))
    : value.reason !== null)) return invalid();
  out.revision = value.revision;
  out.reason = value.reason;
  for (const key of ['acceptedCount', 'diagnosticCount', 'registerDiagnosticCount', 'hydrationDiagnosticCount']) {
    const item = value[key];
    if (item === undefined) continue;
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) return invalid();
    out[key] = item;
  }
  for (const key of ['nextDiagnosticCursor', 'nextRegisterDiagnosticCursor', 'nextHydrationDiagnosticCursor']) {
    if (value[key] === undefined) continue;
    if (value[key] !== null && !hash(value[key])) return invalid();
    out[key] = value[key];
  }
  for (const key of ['hasMoreDiagnostics', 'hasMoreRegisterDiagnostics', 'hasMoreHydrationDiagnostics']) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'boolean') return invalid();
    out[key] = value[key];
  }
  for (const fields of [
    { key: 'diagnostics', id: 'identityKey', count: 'diagnosticCount', cursor: 'nextDiagnosticCursor', hasMore: 'hasMoreDiagnostics', reasons: identityReasons },
    { key: 'registerDiagnostics', id: 'receiptHash', count: 'registerDiagnosticCount', cursor: 'nextRegisterDiagnosticCursor', hasMore: 'hasMoreRegisterDiagnostics', reasons: registerReasons },
    { key: 'hydrationDiagnostics', id: 'identityKey', count: 'hydrationDiagnosticCount', cursor: 'nextHydrationDiagnosticCursor', hasMore: 'hasMoreHydrationDiagnostics', reasons: ['PERSON_IDENTITY_PUBLICATION_MISMATCH'] },
  ]) {
    const { key, id } = fields;
    const list = value[key];
    const isHydration = key === 'hydrationDiagnostics';
    const isIdentity = id === 'identityKey';
    const count = value[fields.count];
    const cursor = value[fields.cursor];
    const hasMore = value[fields.hasMore];
    if (list === undefined && count === undefined && cursor === undefined && hasMore === undefined) continue;
    if (!Array.isArray(list) || list.length > 100 || typeof count !== 'number' || list.length > count
      || cursor === undefined || hasMore !== undefined && hasMore !== (cursor !== null)) return invalid();
    const rows: Record<string, unknown>[] = [];
    let previous = '';
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return invalid();
      const item = entry as Record<string, unknown>;
      const itemId = item[id];
      if (!hash(itemId) || itemId <= previous || typeof item.reason !== 'string'
        || !fields.reasons.includes(item.reason)) return invalid();
      previous = itemId;
      const diagnostic: Record<string, unknown> = { [id]: itemId, reason: item.reason };
      if (isIdentity) {
        if (!uuid(item.canonicalId) || item.sqlstate !== undefined && !sqlstate(item.sqlstate)
          || item.publicationHash !== undefined && item.publicationHash !== null && !hash(item.publicationHash)) return invalid();
        diagnostic.canonicalId = item.canonicalId;
        if (item.sqlstate !== undefined) diagnostic.sqlstate = item.sqlstate;
        if (item.publicationHash !== undefined) diagnostic.publicationHash = item.publicationHash;
        if (isHydration) {
          if (!sqlstate(item.sqlstate) || item.publicationHash !== null && !hash(item.publicationHash)
            || typeof item.message !== 'string' || item.message.length > 4000) return invalid();
          diagnostic.message = safeReadinessCode(item.message);
        }
      } else {
        if (typeof item.sqlstate !== 'string' || !sqlstate(item.sqlstate)) return invalid();
        diagnostic.sqlstate = item.sqlstate;
      }
      rows.push(diagnostic);
    }
    if (cursor !== null && (!rows.length || cursor !== rows.at(-1)?.[id])) return invalid();
    out[key] = rows;
  }
  const detail = value.operatorDiagnostic;
  if (value.state === 'unavailable' || detail !== undefined) {
    if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) return invalid();
    const item = detail as Record<string, unknown>;
    if (!sqlstate(item.sqlstate) || typeof item.message !== 'string') return invalid();
    out.operatorDiagnostic = { sqlstate: item.sqlstate, message: safeReadinessCode(item.message) };
  }
  return cronSecret && JSON.stringify(out).includes(cronSecret) ? invalid() : out;
}

const HEALTH_OUTCOME: Record<string, InvokeOutcome> = {
  healthy: 'success',
  healthy_no_items: 'success',
  warning: 'warning',
  degraded: 'degraded',
  fleet_failed: 'fleet_failed',
  systemic_failure: 'systemic_failure',
  fleet_unavailable: 'fleet_unavailable',
  config_error: 'config_error',
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Strips trailing slashes without a regex. `/\/+$/` backtracks super-linearly
 * on a long run of slashes, and baseUrl comes from an app setting an operator
 * types by hand.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function backoffFor(attempt: number, table: readonly number[]): number {
  return table[Math.min(attempt - 1, table.length - 1)] ?? 8_000;
}

/**
 * Parses Retry-After. Supports both forms in the spec: delta-seconds and an
 * HTTP-date. Returns null when absent or unparseable, so the caller falls back
 * to its own backoff rather than waiting forever.
 */
export function parseRetryAfter(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

/**
 * What to do about one HTTP response. Pure apart from reading the body, so the
 * retry loop below stays a loop and this stays a decision table.
 */
type Decision =
  | { retry: false; outcome: InvokeOutcome; skipReason?: string; health?: string; catchupState?: CatchupState; aggregates?: Record<string, number>; personReadiness?: Record<string, unknown> }
  | { retry: true; onGiveUp: InvokeOutcome; waitMs: number | null };

async function classifyResponse(res: Response, nowMs: number, requireHealth: boolean, cronSecret: string,
  recordSources: (value: unknown) => void): Promise<Decision> {
  // --- duplicate: the route's execution ledger already served this window
  if (res.status === 200) {
    const body = await readJson(res);
    recordSources(body?.failedSources);
    const personReadiness = extractPersonReadiness(body, cronSecret);
    if (body?.skipped === true) {
      if (body.reason !== 'already_succeeded' && body.reason !== 'lease_held') {
        return { retry: false, outcome: 'upstream_failed', personReadiness };
      }
      // Never retried: a duplicate is a correct, terminal answer.
      return {
        retry: false,
        outcome: body.reason === 'already_succeeded' ? 'skipped_completed' : 'skipped_lease',
        skipReason: body.reason,
        personReadiness,
      };
    }
    // A 200 means "the window was serviced", NOT "the fleet is healthy". The
    // RSS fleet was dead for 21 days behind an unbroken run of 200s, because
    // every 200 was classified as success. Parse the health the route reports.
    const rawHealth = (body as { health?: unknown } | null)?.health;
    const health = typeof rawHealth === 'string' ? rawHealth : undefined;
    const mapped = health ? HEALTH_OUTCOME[health] : undefined;
    const aggregates = extractAggregates(body);
    const catchupState = extractCatchupState(body);

    if (requireHealth) {
      // Fail closed. A 200 from the ingest route without a recognised health
      // value is exactly the shape that hid a dead fleet for 21 days: it is
      // NOT success, and it must not be reported as one.
      if (!health || !mapped) {
        return {
          retry: false, outcome: 'upstream_failed',
          health: health ?? 'missing', aggregates, personReadiness, catchupState,
        };
      }
      return { retry: false, outcome: mapped, health, aggregates, personReadiness, catchupState };
    }
    if (health && mapped) return { retry: false, outcome: mapped, health, aggregates, personReadiness, catchupState };
    return { retry: false, outcome: 'success', ...(health ? { health } : {}), aggregates, personReadiness, catchupState };
  }

  // --- auth: never retried. A rejected secret does not become accepted.
  if (res.status === 401 || res.status === 403) {
    return { retry: false, outcome: 'auth_failed' };
  }

  // --- the window used its whole attempt budget and the job did not run.
  // Terminal and distinct: retrying cannot restore a spent budget, and this must
  // never be reported as a skip, because a skip means "covered by someone else"
  // and this means "nobody ran it".
  if (res.status === 503) {
    const body = await readJson(res);
    recordSources(body?.failedSources);
    // A whole source already ran and failed. Retrying the entire job would
    // advance source streaks more than once for the same scheduled run.
    if (body?.health === 'degraded' && (extractAggregates(body).sources_failed ?? 0) > 0) {
      return { retry: false, outcome: 'degraded', health: 'degraded', aggregates: extractAggregates(body) };
    }
    if (body?.error === RETRY_EXHAUSTED_CODE) {
      return { retry: false, outcome: 'retry_exhausted' };
    }
  }

  // --- throttled: honour Retry-After when the server supplies one
  if (res.status === 429) {
    return {
      retry: true,
      onGiveUp: 'throttled',
      waitMs: parseRetryAfter(res.headers.get('retry-after'), nowMs),
    };
  }

  // --- 5xx: retryable
  if (res.status >= 500) {
    return { retry: true, onGiveUp: 'upstream_failed', waitMs: null };
  }

  // --- other 4xx: a client-side defect, retrying cannot fix it
  return { retry: false, outcome: 'upstream_failed' };
}

export async function invokeRoute(options: InvokeOptions): Promise<InvokeTelemetry> {
  const {
    baseUrl,
    cronSecret,
    route,
    invocationId,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    deadlineMs = DEFAULT_DEADLINE_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    fetchImpl = fetch,
    sleep = defaultSleep,
    now = Date.now,
    backoffMs = BACKOFF_MS,
    requireHealth = false,
  } = options;

  if (!baseUrl) throw new Error('CONFIG_MISSING_BASE_URL');
  if (!cronSecret) throw new Error('CONFIG_MISSING_CRON_SECRET');

  const url = `${stripTrailingSlashes(baseUrl)}${route}`;
  const started = now();
  const deadline = started + deadlineMs;

  let sources: ReturnType<typeof failedSources> = [];
  let attempt = 0;
  let lastStatus: number | null = null;
  let hitDeadline = false;

  /** Milliseconds left in the overall budget. */
  const remaining = () => deadline - now();

  /**
   * Waits `ms`, or stops the run if the budget cannot absorb the wait plus a
   * useful attempt afterwards. Returns false when the caller must stop.
   */
  const backoffWithin = async (ms: number): Promise<boolean> => {
    if (remaining() - ms < MIN_ATTEMPT_MS) {
      hitDeadline = true;
      return false;
    }
    await sleep(ms);
    return true;
  };

  while (attempt < maxAttempts) {
    // Refuse to start an attempt the remaining budget cannot make use of. The
    // floor applies to what is LEFT, never to the configured per-attempt
    // timeout: a deliberately short timeoutMs is a valid configuration, and
    // testing it against this floor would refuse the very first attempt.
    if (remaining() < MIN_ATTEMPT_MS) {
      hitDeadline = true;
      break;
    }
    // Cap this attempt at whatever budget is left, so the overall bound holds
    // regardless of how the per-attempt timeout is configured.
    const budget = Math.min(timeoutMs, remaining());

    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          // The secret is placed here and nowhere else. It is never logged,
          // never echoed into telemetry, and never put in a query string.
          Authorization: `Bearer ${cronSecret}`,
          'x-openpulse-invocation-id': invocationId,
          'x-openpulse-caller': 'azure',
        },
        signal: controller.signal,
      });
      lastStatus = res.status;

      const decision = await classifyResponse(res, now(), requireHealth, cronSecret,
        value => { sources = failedSources([...sources, ...failedSources(value)]); });
      if (!decision.retry) return telem(decision.outcome, decision.skipReason, decision.health, decision.aggregates, decision.personReadiness, decision.catchupState);
      if (attempt >= maxAttempts) return telem(decision.onGiveUp);
      if (!(await backoffWithin(decision.waitMs ?? backoffFor(attempt, backoffMs)))) {
        return telem(decision.onGiveUp);
      }
      continue;
    } catch {
      // Transport fault or abort. Retryable: the request may never have
      // reached the route at all.
      if (attempt >= maxAttempts) return telem('transport_failed');
      if (!(await backoffWithin(backoffFor(attempt, backoffMs)))) return telem('transport_failed');
    } finally {
      clearTimeout(timer);
    }
  }

  return telem('transport_failed');

  function telem(outcome: InvokeOutcome, skipReason?: string, health?: string, aggregates?: Record<string, number>,
    personReadiness?: Record<string, unknown>, catchupState?: CatchupState): InvokeTelemetry {
    return {
      invocationId,
      callerTag: 'azure',
      route,
      outcome,
      ...(!BENIGN_OUTCOMES.includes(outcome) || outcome === 'warning' ? { failedSources: sources } : {}),
      attempts: attempt,
      maxAttempts,
      durationMs: now() - started,
      httpStatus: lastStatus,
      ...(skipReason ? { skipReason } : {}),
      ...(health ? { fleetHealth: health } : {}),
      ...(catchupState ? { catchupState } : {}),
      ...(aggregates && Object.keys(aggregates).length > 0 ? { aggregates } : {}),
      ...(personReadiness ? { personReadiness } : {}),
      ...(hitDeadline ? { deadlineExceeded: true as const } : {}),
    };
  }
}

/** Reads a JSON body, tolerating a non-JSON or empty one. */
async function readJson(res: Response): Promise<(SkipBody & { error?: string; health?: string; failedSources?: unknown }) | null> {
  try {
    return (await res.json()) as SkipBody & { error?: string };
  } catch {
    return null;
  }
}
