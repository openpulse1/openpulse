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
  | 'throttled'
  | 'auth_failed'
  | 'transport_failed'
  | 'upstream_failed';

/** Outcomes the caller may treat as a normal, no-action-needed run. */
export const BENIGN_OUTCOMES: readonly InvokeOutcome[] = [
  'success',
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
  /** Present only when the overall deadline, not the ceiling, stopped retries. */
  deadlineExceeded?: true;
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
  | { retry: false; outcome: InvokeOutcome; skipReason?: string }
  | { retry: true; onGiveUp: InvokeOutcome; waitMs: number | null };

async function classifyResponse(res: Response, nowMs: number): Promise<Decision> {
  // --- duplicate: the route's execution ledger already served this window
  if (res.status === 200) {
    const body = await readJson(res);
    if (body?.skipped === true) {
      // Never retried: a duplicate is a correct, terminal answer.
      return {
        retry: false,
        outcome: body.reason === 'already_succeeded' ? 'skipped_completed' : 'skipped_lease',
        skipReason: body.reason,
      };
    }
    return { retry: false, outcome: 'success' };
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
  } = options;

  if (!baseUrl) throw new Error('CONFIG_MISSING_BASE_URL');
  if (!cronSecret) throw new Error('CONFIG_MISSING_CRON_SECRET');

  const url = `${stripTrailingSlashes(baseUrl)}${route}`;
  const started = now();
  const deadline = started + deadlineMs;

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

      const decision = await classifyResponse(res, now());
      if (!decision.retry) return telem(decision.outcome, decision.skipReason);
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

  function telem(outcome: InvokeOutcome, skipReason?: string): InvokeTelemetry {
    return {
      invocationId,
      callerTag: 'azure',
      route,
      outcome,
      attempts: attempt,
      maxAttempts,
      durationMs: now() - started,
      httpStatus: lastStatus,
      ...(skipReason ? { skipReason } : {}),
      ...(hitDeadline ? { deadlineExceeded: true as const } : {}),
    };
  }
}

/** Reads a JSON body, tolerating a non-JSON or empty one. */
async function readJson(res: Response): Promise<(SkipBody & { error?: string }) | null> {
  try {
    return (await res.json()) as SkipBody & { error?: string };
  } catch {
    return null;
  }
}
