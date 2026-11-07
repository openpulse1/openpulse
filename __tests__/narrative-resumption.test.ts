import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { runResumableEntities } from '@/lib/cron/resumable-entities';
import { acquireCronExecution, completeCronExecution } from '@/lib/cron/execution';

vi.mock('@/lib/cron/execution', () => ({ acquireCronExecution: vi.fn(), completeCronExecution: vi.fn() }));
const window = '2026-09-27T16:00:00.000Z';
const now = Date.parse(window) + 60_000;
const ledger = {} as SupabaseClient;
const completed = new Set<string>();

beforeEach(() => {
  vi.resetAllMocks();
  completed.clear();
  vi.mocked(acquireCronExecution).mockImplementation(async (_db, job) => completed.has(job)
    ? { proceed: false, skip: { skipped: true, reason: 'already_succeeded', job, scheduledWindow: window } }
    : { proceed: true, handle: { job, executionId: job, owner: 'test', scheduledWindow: window, attempt: 1, outcome: 'acquired' } });
  vi.mocked(completeCronExecution).mockImplementation(async (_db, handle, success) => {
    if (success) completed.add(handle.job);
    return { confirmed: true, attempts: 1 };
  });
});

describe('narrative batch recovery', () => {
  it('resumes a 176-entity run without repeating completed entities', async () => {
    const entities = Array.from({ length: 176 }, (_, i) => ({ id: String(i) }));
    let active = 0;
    let peak = 0;
    const work = vi.fn(async (id: string) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      if (id === '99') throw new Error('database unavailable');
      return 1;
    });
    const options = { entities, ledger, deadline: now + 220_000, window, work, now: () => now };
    const first = await runResumableEntities(options);
    expect(first).toMatchObject({ entities_checked: 175, entities_failed: 1, entities_remaining: 1 });
    expect(peak).toBeLessThanOrEqual(4);
    work.mockResolvedValue(2);
    work.mockClear();
    const second = await runResumableEntities(options);
    expect(second).toMatchObject({ entities_checked: 1, entities_previously_completed: 175, entities_remaining: 0 });
    expect(work).toHaveBeenCalledExactlyOnceWith('99');
  });

  it('reports unattempted entities when the deadline is reached', async () => {
    const work = vi.fn();
    const result = await runResumableEntities({ entities: [{ id: '1' }], ledger, deadline: now, window, work, now: () => now });
    expect(result.entities_remaining).toBe(1);
    expect(work).not.toHaveBeenCalled();
  });

  it('does not treat an active lease or exhausted retry as completion', async () => {
    vi.mocked(acquireCronExecution).mockResolvedValue({ proceed: false, skip: { skipped: true, reason: 'lease_held', job: 'narrative:1', scheduledWindow: window } });
    const work = vi.fn();
    const result = await runResumableEntities({ entities: [{ id: '1' }], ledger, deadline: now + 1000, window, work, now: () => now });
    expect(result.entities_remaining).toBe(1);
    expect(work).not.toHaveBeenCalled();
  });

  it('does not claim completion when the completion write fails', async () => {
    vi.mocked(completeCronExecution).mockResolvedValue({ confirmed: false, attempts: 3, reason: 'rpc_error' });
    const result = await runResumableEntities({ entities: [{ id: '1' }], ledger, deadline: now + 1000, window, work: async () => 1, now: () => now });
    expect(result).toMatchObject({ entities_checked: 0, entities_failed: 1, entities_remaining: 1 });
  });

  it('refuses a claim from a different database window', async () => {
    vi.mocked(acquireCronExecution).mockResolvedValue({ proceed: true, handle: { job: 'narrative:1', executionId: '1', owner: 'test', scheduledWindow: '2026-09-27T18:00:00Z', attempt: 1, outcome: 'acquired' } });
    const work = vi.fn();
    const result = await runResumableEntities({ entities: [{ id: '1' }], ledger, deadline: now + 1000, window, work, now: () => now });
    expect(result.entities_remaining).toBe(1);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('narrative failure codes', () => {
  it('counts failures by safe code and never keeps message text', async () => {
    const work = vi.fn(async (id: string) => {
      if (id === 'a') throw Object.assign(new Error('JSON object requested, multiple (or no) rows returned'), { code: 'PGRST116' });
      if (id === 'b') throw new Error('free text with a name: Jane Citizen');
      return 0;
    });
    const result = await runResumableEntities({ entities: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], ledger,
      deadline: now + 220_000, window, work, now: () => now });
    expect(result).toMatchObject({ entities_failed: 2, entity_failure_codes: { PGRST116: 1, UNCLASSIFIED: 1 } });
    expect(JSON.stringify(result)).not.toMatch(/Jane|multiple/u);
  });
});
