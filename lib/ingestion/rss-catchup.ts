import type { SupabaseClient } from '@supabase/supabase-js';
import { CRON_JOB_KEYS, type CronExecutionHandle } from '@/lib/cron/execution';
import { createBudgetSignal, ITEM_LOOKBACK_MS } from './rss-run';

const HOUR_MS = 3_600_000;
const MAX_LOOKBACK_MS = 14 * 24 * HOUR_MS;
const MARGIN_MS = 2 * HOUR_MS;
const LEDGER_TIMEOUT_MS = 2_000;

// The completion RPC records that the window ran and clears error_code on
// success. A separate, owner-checked annotation proves that the pass drained
// its eligible work. Legacy successes lack that proof.
const COVERAGE_CODE = 'RSS_ITEMS_DRAINED';

type History = 'normal' | 'history_unknown' | 'history_read_failed';
type Lookback = { active: false; history: History; lookbackMs: number; capped: false }
  | { active: true; lookbackMs: number; capped: boolean };

function standardLookback(history: History): Lookback {
  return { active: false, history, lookbackMs: ITEM_LOOKBACK_MS, capped: false };
}

export async function readRssCatchup(
  db: SupabaseClient, currentWindow: string, now: number, deadline: number,
): Promise<Lookback> {
  const budget = createBudgetSignal(Math.min(deadline, Date.now() + LEDGER_TIMEOUT_MS));
  try {
    if (budget.signal.aborted) return standardLookback('history_read_failed');
    const { data, error } = await db.from('cron_job_executions')
      .select('scheduled_window')
      .eq('job_key', CRON_JOB_KEYS.ingestRss)
      .eq('state', 'succeeded')
      .eq('error_code', COVERAGE_CODE)
      .lt('scheduled_window', currentWindow)
      .order('scheduled_window', { ascending: false })
      .limit(1)
      .abortSignal(budget.signal)
      .maybeSingle();
    if (error) return standardLookback('history_read_failed');
    if (!data) return standardLookback('history_unknown');
    const previous = Date.parse(data.scheduled_window);
    const windowStart = Date.parse(currentWindow);
    const gap = windowStart - previous;
    if (!Number.isFinite(gap) || gap <= 0) return standardLookback('history_read_failed');
    if (gap <= ITEM_LOOKBACK_MS) return standardLookback('normal');
    const requestedMs = Math.max(now, windowStart) - previous + MARGIN_MS;
    return { active: true, lookbackMs: Math.min(MAX_LOOKBACK_MS, requestedMs), capped: requestedMs > MAX_LOOKBACK_MS };
  } catch {
    return standardLookback('history_read_failed');
  } finally {
    budget.dispose();
  }
}

export async function recordRssCoverage(db: SupabaseClient, execution: CronExecutionHandle, deadline: number): Promise<boolean> {
  const budget = createBudgetSignal(Math.min(deadline, Date.now() + LEDGER_TIMEOUT_MS));
  try {
    if (budget.signal.aborted) return false;
    const { data, error } = await db.from('cron_job_executions')
      .update({ error_code: COVERAGE_CODE })
      .eq('id', execution.executionId)
      .eq('owner', execution.owner)
      .eq('job_key', CRON_JOB_KEYS.ingestRss)
      .eq('state', 'succeeded')
      .select('id')
      .abortSignal(budget.signal)
      .maybeSingle();
    return !error && data?.id === execution.executionId;
  } catch {
    return false;
  } finally {
    budget.dispose();
  }
}
