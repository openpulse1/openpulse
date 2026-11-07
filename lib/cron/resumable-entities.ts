import type { SupabaseClient } from '@supabase/supabase-js';
import { acquireCronExecution, completeCronExecution } from './execution';

export interface EntityRunSummary {
  entities_total: number;
  entities_checked: number;
  entities_previously_completed: number;
  entities_failed: number;
  entities_remaining: number;
  work_items: number;
  /** Failures by code only (a database code such as PGRST116 or an error class name), never message text. */
  entity_failure_codes?: Record<string, number>;
}

function failureCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9]{2,12}$/u.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z]{1,40}$/u.test(name) && name !== 'Error') return name;
  }
  return 'UNCLASSIFIED';
}

/** Successful entities survive a later failed request through the existing ledger. */
export async function runResumableEntities(options: {
  entities: { id: string }[];
  ledger: SupabaseClient;
  deadline: number;
  window: string;
  work: (id: string) => Promise<number>;
  now?: () => number;
  job?: 'narrative' | 'alerts' | 'snapshots';
  windowSeconds?: number;
}): Promise<EntityRunSummary> {
  const now = options.now ?? Date.now;
  const summary: EntityRunSummary = {
    entities_total: options.entities.length, entities_checked: 0,
    entities_previously_completed: 0, entities_failed: 0,
    entities_remaining: options.entities.length, work_items: 0,
  };
  const recordFailure = (error: unknown) => {
    summary.entities_failed++;
    const code = failureCode(error);
    summary.entity_failure_codes = { ...summary.entity_failure_codes, [code]: (summary.entity_failure_codes?.[code] ?? 0) + 1 };
  };
  let cursor = 0;
  const windowSeconds = options.windowSeconds ?? 7200;
  const stopAt = Math.min(options.deadline, Date.parse(options.window) + windowSeconds * 1000 - 30_000);
  async function worker() {
    while (cursor < options.entities.length && now() < stopAt) {
      const entity = options.entities[cursor++];
      try {
        const claim = await acquireCronExecution(options.ledger, `${options.job ?? 'narrative'}:${entity.id}`, {
          windowSeconds, leaseTtl: '6 minutes', callerTag: 'entity-worker',
        });
        if (!claim.proceed) {
          if (claim.skip.reason === 'already_succeeded' && claim.skip.scheduledWindow === options.window) {
            summary.entities_previously_completed++;
            summary.entities_remaining--;
          }
          continue;
        }
        if (claim.handle.scheduledWindow !== options.window) {
          await completeCronExecution(options.ledger, claim.handle, false, 'WINDOW_CHANGED');
          continue;
        }
        try {
          const count = await options.work(entity.id);
          const completion = await completeCronExecution(options.ledger, claim.handle, true);
          if (!completion.confirmed) throw new Error('COMPLETION_UNCONFIRMED');
          summary.entities_checked++;
          summary.entities_remaining--;
          summary.work_items += count;
        } catch (error) {
          await completeCronExecution(options.ledger, claim.handle, false, 'ENTITY_FAILED');
          recordFailure(error);
        }
      } catch (error) {
        recordFailure(error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, options.entities.length) }, worker));
  return summary;
}
