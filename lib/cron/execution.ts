import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Durable once-per-window execution control for scheduled routes.
 *
 * Three schedulers can call the same route — Vercel cron, GitHub Actions and
 * (soon) an Azure timer. A mutual-exclusion lock only stops them running at the
 * same instant; it does nothing about three callers firing minutes apart and
 * each doing a full pass. The ledger keys work to a server-derived window, so a
 * window that already succeeded is never re-run, whoever asks.
 *
 * WHAT THIS GUARANTEES, PRECISELY. At most one RECORDED SUCCESS per window, and
 * at most one live claim at a time. NOT at-most-once execution of the work: a
 * worker whose lease expires mid-run keeps going while a takeover worker starts,
 * and a worker that finishes but cannot record completion leaves the window to
 * be retried. Duplicate work is made rare and bounded, not impossible — callers
 * must not assume otherwise.
 *
 * Every time decision happens in the database. Nothing here reads the local
 * clock, and no window boundary, job key or owner is ever taken from a request.
 */

/** Job keys are compile-time constants owned by the route, never request input. */
export const CRON_JOB_KEYS = {
  ingestRss: 'ingest-rss',
  ingestScrapers: 'ingest-scrapers',
  keyword: 'classify-keyword',
  sentiment: 'sentiment-process',
  bluesky: 'ingest-bluesky',
  // Start the repaired parent budget without discarding completed source claims.
  pmg: 'ingest-pmg-v3',
  officialDocuments: 'ingest-official-documents-v2',
  briefs: 'weekly-briefs',
  narrative: 'narrative-detect',
  alerts: 'alerts-evaluate',
  snapshots: 'daily-snapshots',
} as const;

export type CronJobKey = (typeof CRON_JOB_KEYS)[keyof typeof CRON_JOB_KEYS]
  | `youtube:${number}:${number}` | `youtube:v${number}:${number}:${number}` | `brief:${string}` | `pmg:${string}` | `narrative:${string}` | `alerts:${string}` | `snapshots:${string}` | `alert:${string}`;

export type AcquireOutcome =
  | 'acquired'
  | 'expired_takeover'
  | 'retry_after_failure'
  | 'lease_held'
  | 'already_succeeded'
  | 'retry_exhausted';

/** Outcomes that mean "you own the window, do the work". */
const PROCEED: ReadonlySet<AcquireOutcome> = new Set<AcquireOutcome>([
  'acquired',
  'expired_takeover',
  'retry_after_failure',
]);

/**
 * RSS runs every 30 minutes on GitHub Actions today, and the Azure canary is
 * proposed on the same cadence. A 1,800s window makes those two schedulers plus
 * Vercel's daily 06:00 cron collapse into one execution per half-hour.
 *
 * The window must be at least as long as the shortest real schedule: a window
 * shorter than the cadence would let consecutive scheduled runs land in
 * different windows and both execute, which is the duplicate this exists to
 * prevent.
 */
export const RSS_WINDOW_SECONDS = 1800;

/**
 * Lease TTL bounds how long a crashed worker can park a window. The route
 * declares maxDuration = 300s, so 360s covers the longest possible run plus
 * headroom while still releasing well inside the 30-minute window.
 */
export const RSS_LEASE_TTL = '6 minutes';

export interface CronExecutionHandle {
  executionId: string;
  owner: string;
  /** The job this handle belongs to. Logged; never derived from a request. */
  job: CronJobKey;
  scheduledWindow: string;
  attempt: number;
  outcome: AcquireOutcome;
}

export interface CronSkip {
  skipped: true;
  reason: Exclude<AcquireOutcome, 'acquired' | 'expired_takeover' | 'retry_after_failure'>;
  job: CronJobKey;
  /** Window start, safe to expose: derived from the clock, not from any secret. */
  scheduledWindow: string;
}

export type AcquireResult =
  | { proceed: true; handle: CronExecutionHandle }
  | { proceed: false; skip: CronSkip };

/**
 * Shape returned by acquire_cron_execution. The OUT names are prefixed in SQL
 * because `scheduled_window` and `attempt` are also column names, and an
 * unprefixed RETURNS TABLE output makes every bare reference inside the
 * function ambiguous — including in ON CONFLICT (...), where a table alias is
 * not permitted.
 */
interface AcquireRow {
  out_outcome: AcquireOutcome;
  out_execution_id: string;
  out_window: string;
  out_attempt: number;
}

/**
 * Claims the current window for `jobKey`. The owner id is minted here and never
 * leaves the server: it identifies a worker to the database and appears in no
 * HTTP response.
 */
export async function acquireCronExecution(
  supabase: SupabaseClient,
  jobKey: CronJobKey,
  options: { windowSeconds: number; leaseTtl: string; maxAttempts?: number; callerTag?: string }
): Promise<AcquireResult> {
  const owner = `${options.callerTag ?? 'server'}:${randomUUID()}`;

  const { data, error } = await supabase.rpc('acquire_cron_execution', {
    p_job_key: jobKey,
    p_owner: owner,
    p_window_seconds: options.windowSeconds,
    p_lease_ttl: options.leaseTtl,
    p_max_attempts: options.maxAttempts ?? 3,
  });

  if (error) {
    // A guard that cannot be evaluated must not silently allow the work: two
    // schedulers would then both proceed, which is the exact failure this
    // exists to prevent.
    throw new Error(`CRON_GUARD_UNAVAILABLE: ${error.message}`);
  }

  const row = (Array.isArray(data) ? data[0] : data) as AcquireRow | undefined;
  if (!row) throw new Error('CRON_GUARD_UNAVAILABLE: acquire returned no row');

  if (PROCEED.has(row.out_outcome)) {
    return {
      proceed: true,
      handle: {
        executionId: row.out_execution_id,
        owner,
        job: jobKey,
        scheduledWindow: row.out_window,
        attempt: row.out_attempt,
        outcome: row.out_outcome,
      },
    };
  }

  return {
    proceed: false,
    skip: {
      skipped: true,
      reason: row.out_outcome as CronSkip['reason'],
      job: jobKey,
      scheduledWindow: row.out_window,
    },
  };
}

/** Outcome of trying to record a window's result in the ledger. */
export interface CompletionResult {
  /** True only when the ledger definitively recorded THIS owner's outcome. */
  confirmed: boolean;
  /** How many RPC calls were made (1 when it worked first time). */
  attempts: number;
  /**
   * Why it was not confirmed.
   * `not_owner` — a definite answer: this owner no longer held a running row,
   *   so its lease expired and someone else took the window over.
   * `rpc_error` — no answer at all: the ledger state is genuinely unknown.
   */
  reason?: 'not_owner' | 'rpc_error';
}

/** Bounded retry budget for the completion RPC. Total added latency ≤ 900ms. */
export const COMPLETION_MAX_ATTEMPTS = 3;
const COMPLETION_BACKOFF_MS = [200, 700];

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Marks the window succeeded or failed. Owner-scoped in SQL, so a worker whose
 * lease expired and was taken over cannot complete, release or overwrite the
 * new owner's execution.
 *
 * A transport failure here is retried a bounded number of times, because an
 * unrecorded success is not harmless: the window stays claimed until the lease
 * lapses and is then re-run by whoever asks next, so the work is repeated.
 *
 * Retries apply to RPC ERRORS only. A `false` result is a definite answer —
 * this owner does not hold the row — and repeating the call cannot change it.
 * Both outcomes leave the window's fate outside this worker's control, which is
 * why both report `confirmed: false` and the caller escalates.
 */
export async function completeCronExecution(
  supabase: SupabaseClient,
  handle: CronExecutionHandle,
  succeeded: boolean,
  errorCode?: string,
  options: { maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<CompletionResult> {
  const maxAttempts = options.maxAttempts ?? COMPLETION_MAX_ATTEMPTS;
  const sleep = options.sleep ?? defaultSleep;
  let attempts = 0;

  for (;;) {
    attempts += 1;
    const { data, error } = await supabase.rpc('complete_cron_execution', {
      p_execution_id: handle.executionId,
      p_owner: handle.owner,
      p_succeeded: succeeded,
      p_error_code: succeeded ? null : (errorCode ?? 'UNSPECIFIED').slice(0, 64),
    });

    if (!error) {
      // `true` = recorded. `false` = definitively not this owner's row any more.
      return data === true
        ? { confirmed: true, attempts }
        : { confirmed: false, attempts, reason: 'not_owner' };
    }

    if (attempts >= maxAttempts) {
      // Never echo the driver message: it can carry a connection string.
      console.error('[cron] complete_cron_execution unavailable', {
        job: handle.job,
        attempts,
        error_name: error.name ?? 'Error',
      });
      return { confirmed: false, attempts, reason: 'rpc_error' };
    }

    await sleep(COMPLETION_BACKOFF_MS[Math.min(attempts - 1, COMPLETION_BACKOFF_MS.length - 1)] ?? 700);
  }
}

/**
 * Convenience wrapper. Runs `work` only if this caller owns the window, and
 * always reports the outcome back to the ledger.
 *
 * `completion` is surfaced rather than swallowed: a run whose success could not
 * be recorded is not a clean success, and the caller has to be able to say so.
 */
export async function withCronExecution<T>(
  supabase: SupabaseClient,
  jobKey: CronJobKey,
  options: { windowSeconds: number; leaseTtl: string; maxAttempts?: number; callerTag?: string },
  work: (handle: CronExecutionHandle) => Promise<T>
): Promise<
  | { ran: true; result: T; completion: CompletionResult }
  | { ran: false; skip: CronSkip }
> {
  const acquired = await acquireCronExecution(supabase, jobKey, options);
  if (!acquired.proceed) return { ran: false, skip: acquired.skip };

  try {
    const result = await work(acquired.handle);
    const completion = await completeCronExecution(supabase, acquired.handle, true);
    return { ran: true, result, completion };
  } catch (err) {
    const code = err instanceof Error ? err.name.slice(0, 64) : 'UNKNOWN_ERROR';
    await completeCronExecution(supabase, acquired.handle, false, code);
    throw err;
  }
}
