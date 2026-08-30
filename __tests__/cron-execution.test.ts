import { describe, it, expect, vi } from 'vitest';
import {
  acquireCronExecution,
  completeCronExecution,
  withCronExecution,
  CRON_JOB_KEYS,
  RSS_WINDOW_SECONDS,
  RSS_LEASE_TTL,
  COMPLETION_MAX_ATTEMPTS,
} from '@/lib/cron/execution';

/** Minimal Supabase stub exposing only the rpc surface the wrapper uses. */
function stubClient(responses: Array<{ data?: unknown; error?: { message: string } | null }>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  let i = 0;
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return { data: r.data ?? null, error: r.error ?? null };
  });
  // Only `rpc` is exercised; the rest of the client is irrelevant here.
  return { client: { rpc } as never, calls, rpc };
}

const acquired = (outcome: string, attempt = 1) => ({
  data: [
    {
      out_outcome: outcome,
      out_execution_id: '11111111-1111-1111-1111-111111111111',
      out_window: '2026-08-29T02:00:00+00:00',
      out_attempt: attempt,
    },
  ],
});

const OPTS = { windowSeconds: RSS_WINDOW_SECONDS, leaseTtl: RSS_LEASE_TTL, callerTag: 'http' };

describe('cron execution constants', () => {
  it('uses a 30-minute window matching the shortest real RSS schedule', () => {
    // GitHub runs */30 and the Azure canary is proposed on the same cadence. A
    // window shorter than the cadence would let consecutive scheduled runs fall
    // into different windows and both execute — the duplicate this prevents.
    expect(RSS_WINDOW_SECONDS).toBe(1800);
  });

  it('sets a lease TTL above the route maxDuration of 300s', () => {
    expect(RSS_LEASE_TTL).toBe('6 minutes');
  });

  it('exposes job keys as compile-time constants, not request input', () => {
    expect(CRON_JOB_KEYS.ingestRss).toBe('ingest-rss');
  });
});

describe('acquireCronExecution', () => {
  it('proceeds on acquired and returns a handle with a server-minted owner', async () => {
    const { client, calls } = stubClient([acquired('acquired')]);
    const res = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
    expect(res.proceed).toBe(true);
    if (!res.proceed) throw new Error('unreachable');
    expect(res.handle.outcome).toBe('acquired');
    expect(res.handle.job).toBe('ingest-rss');
    expect(res.handle.attempt).toBe(1);
    // Owner is generated here, never supplied by a caller.
    expect(res.handle.owner).toMatch(/^http:[0-9a-f-]{36}$/);
    expect(calls[0]?.args.p_job_key).toBe('ingest-rss');
    expect(calls[0]?.args.p_window_seconds).toBe(1800);
  });

  it.each(['expired_takeover', 'retry_after_failure'])('proceeds on %s', async (outcome) => {
    const { client } = stubClient([acquired(outcome, 2)]);
    const res = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
    expect(res.proceed).toBe(true);
  });

  it.each(['lease_held', 'already_succeeded', 'retry_exhausted'])(
    'refuses on %s and returns a stable machine-readable skip',
    async (outcome) => {
      const { client } = stubClient([acquired(outcome)]);
      const res = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
      expect(res.proceed).toBe(false);
      if (res.proceed) throw new Error('unreachable');
      expect(res.skip).toEqual({
        skipped: true,
        reason: outcome,
        job: 'ingest-rss',
        scheduledWindow: '2026-08-29T02:00:00+00:00',
      });
    }
  );

  it('never exposes the owner id in the skip payload', async () => {
    const { client } = stubClient([acquired('lease_held')]);
    const res = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
    if (res.proceed) throw new Error('unreachable');
    expect(JSON.stringify(res.skip)).not.toContain('http:');
    expect(Object.keys(res.skip).sort()).toEqual(['job', 'reason', 'scheduledWindow', 'skipped']);
  });

  it('fails closed when the guard cannot be evaluated', async () => {
    // A guard that errors must not silently allow the work: two schedulers
    // would then both proceed, which is the exact failure it exists to prevent.
    const { client } = stubClient([{ error: { message: 'connection refused' } }]);
    await expect(acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS)).rejects.toThrow(
      /CRON_GUARD_UNAVAILABLE/
    );
  });

  it('fails closed when the guard returns no row', async () => {
    const { client } = stubClient([{ data: [] }]);
    await expect(acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS)).rejects.toThrow(
      /CRON_GUARD_UNAVAILABLE/
    );
  });

  it('mints a distinct owner per invocation', async () => {
    const { client } = stubClient([acquired('acquired')]);
    const a = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
    const b = await acquireCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS);
    if (!a.proceed || !b.proceed) throw new Error('unreachable');
    expect(a.handle.owner).not.toBe(b.handle.owner);
  });
});

describe('completeCronExecution', () => {
  const handle = {
    executionId: '11111111-1111-1111-1111-111111111111',
    owner: 'http:abc',
    job: CRON_JOB_KEYS.ingestRss,
    scheduledWindow: '2026-08-29T02:00:00+00:00',
    attempt: 1,
    outcome: 'acquired' as const,
  };
  const noSleep = async () => {};

  it('passes the owner so completion is owner-scoped in SQL', async () => {
    const { client, calls } = stubClient([{ data: true }]);
    const res = await completeCronExecution(client, handle, true, undefined, { sleep: noSleep });
    expect(res).toEqual({ confirmed: true, attempts: 1 });
    expect(calls[0]?.args.p_owner).toBe('http:abc');
    expect(calls[0]?.args.p_succeeded).toBe(true);
    expect(calls[0]?.args.p_error_code).toBeNull();
  });

  it('reports not_owner without retrying when the row is no longer ours', async () => {
    // `false` is a definite answer — the lease expired and someone took over.
    // Repeating the call cannot change it, so it must not consume the budget.
    const { client, rpc } = stubClient([{ data: false }]);
    const res = await completeCronExecution(client, handle, true, undefined, { sleep: noSleep });
    expect(res).toEqual({ confirmed: false, attempts: 1, reason: 'not_owner' });
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('retries a transport error and confirms when a later attempt succeeds', async () => {
    const { client, rpc } = stubClient([{ error: { message: 'ECONNRESET' } }, { data: true }]);
    const res = await completeCronExecution(client, handle, true, undefined, { sleep: noSleep });
    expect(res).toEqual({ confirmed: true, attempts: 2 });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('gives up after a bounded number of attempts and reports rpc_error', async () => {
    // An unrecorded success is not harmless: the window stays claimed until the
    // lease lapses and is then re-run, so the work is repeated.
    const { client, rpc } = stubClient([{ error: { message: 'boom' } }]);
    const res = await completeCronExecution(client, handle, true, undefined, { sleep: noSleep });
    expect(res.confirmed).toBe(false);
    expect(res.reason).toBe('rpc_error');
    expect(res.attempts).toBe(COMPLETION_MAX_ATTEMPTS);
    expect(rpc).toHaveBeenCalledTimes(COMPLETION_MAX_ATTEMPTS);
  });

  it('never throws, whatever the ledger does', async () => {
    const { client } = stubClient([{ error: { message: 'boom' } }]);
    await expect(
      completeCronExecution(client, handle, true, undefined, { sleep: noSleep })
    ).resolves.toBeTruthy();
  });

  it('bounds the retry backoff so completion cannot stall the request', async () => {
    const waits: number[] = [];
    const { client } = stubClient([{ error: { message: 'boom' } }]);
    await completeCronExecution(client, handle, true, undefined, {
      sleep: async (ms) => { waits.push(ms); },
    });
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1000);
  });

  it('truncates an error code to the column bound', async () => {
    const { client, calls } = stubClient([{ data: true }]);
    await completeCronExecution(client, handle, false, 'X'.repeat(200), { sleep: noSleep });
    expect(String(calls[0]?.args.p_error_code)).toHaveLength(64);
  });
});

describe('withCronExecution', () => {
  it('runs the work and marks the window succeeded', async () => {
    const { client, calls } = stubClient([acquired('acquired'), { data: true }]);
    const work = vi.fn(async () => 'done');
    const res = await withCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS, work);
    expect(res).toEqual({ ran: true, result: 'done', completion: { confirmed: true, attempts: 1 } });
    expect(work).toHaveBeenCalledOnce();
    expect(calls[1]?.args.p_succeeded).toBe(true);
  });

  it('does not run the work when the window is already served', async () => {
    const { client } = stubClient([acquired('already_succeeded')]);
    const work = vi.fn(async () => 'done');
    const res = await withCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS, work);
    expect(res.ran).toBe(false);
    expect(work).not.toHaveBeenCalled();
  });

  it('surfaces completion uncertainty rather than reporting a clean success', async () => {
    const { client } = stubClient([acquired('acquired'), { data: false }]);
    const res = await withCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS, async () => 'done');
    if (!res.ran) throw new Error('unreachable');
    expect(res.completion.confirmed).toBe(false);
    expect(res.completion.reason).toBe('not_owner');
  });

  it('marks the window failed and rethrows when the work throws', async () => {
    const { client, calls } = stubClient([acquired('acquired'), { data: true }]);
    const boom = new Error('kaboom');
    boom.name = 'FeedFetchError';
    await expect(
      withCronExecution(client, CRON_JOB_KEYS.ingestRss, OPTS, async () => {
        throw boom;
      })
    ).rejects.toThrow('kaboom');
    expect(calls[1]?.args.p_succeeded).toBe(false);
    expect(calls[1]?.args.p_error_code).toBe('FeedFetchError');
  });
});
