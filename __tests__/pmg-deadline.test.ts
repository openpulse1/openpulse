import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  now: 0, mode: 'timeout', ingest: vi.fn(),
  rows: new Map<string, { state: string; owner: string; attempt: number }>(),
  fetch: vi.fn(),
}));
vi.mock('@/lib/redis/rate-limit', () => ({
  checkRateLimit: async () => ({ allowed: true }), getClientIp: () => 'fixture',
}));
vi.mock('@/lib/supabase/server', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  return { createServiceClient: (fetchImpl: typeof fetch) => createClient('https://database.example.test', 'fixture', {
    global: { fetch: fetchImpl }, auth: { persistSession: false, autoRefreshToken: false },
  }) };
});
vi.mock('@/lib/ingestion/pmg', async original => ({
  ...await original<typeof import('@/lib/ingestion/pmg')>(), ingestPmgContentType: h.ingest,
}));
import { PMG_CONTENT_TYPES } from '@/lib/ingestion/pmg';
import { GET } from '@/app/api/ingest/pmg/route';

const request = () => new NextRequest('https://example.test/api/ingest/pmg', {
  headers: { authorization: 'Bearer fixture' },
});
function acquireFixture(args: { p_job_key: string; p_owner: string }) {
  const previous = h.rows.get(args.p_job_key);
  let outcome = 'acquired';
  if (previous?.state === 'succeeded') outcome = 'already_succeeded';
  else if (previous?.state === 'running') outcome = 'lease_held';
  else if (previous) outcome = 'retry_after_failure';
  const proceeding = outcome === 'acquired' || outcome === 'retry_after_failure';
  const attempt = (previous?.attempt ?? 0) + Number(proceeding);
  if (proceeding) h.rows.set(args.p_job_key, { state: 'running', owner: args.p_owner, attempt });
  return [{ out_outcome: outcome, out_execution_id: args.p_job_key,
    out_window: '2026-10-11T00:00:00Z', out_attempt: attempt }];
}
function completeFixture(args: { p_execution_id: string; p_owner: string; p_succeeded: boolean }) {
  const row = h.rows.get(args.p_execution_id);
  const owned = row?.state === 'running' && row.owner === args.p_owner;
  if (owned && row) row.state = args.p_succeeded ? 'succeeded' : 'failed';
  return owned;
}
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('CRON_SECRET', 'fixture');
  h.now = Date.parse('2026-10-11T14:00:00Z'); h.mode = 'timeout'; h.rows.clear();
  vi.spyOn(Date, 'now').mockImplementation(() => h.now);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const type of PMG_CONTENT_TYPES.filter(type => type !== 'daily-schedule')) {
    h.rows.set(`pmg:${type}`, { state: 'succeeded', owner: 'previous', attempt: 1 });
  }
  h.fetch.mockImplementation(async (input: string | URL | Request, init: RequestInit) => {
    const args = JSON.parse(String(init.body));
    const name = String(input).split('/').at(-1);
    let data: unknown = 0;
    if (name === 'acquire_cron_execution') {
      data = acquireFixture(args);
    } else if (name === 'complete_cron_execution') {
      data = completeFixture(args);
    }
    return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', h.fetch);
  h.ingest.mockImplementation(async (type: string, db: SupabaseClient, _pages: number, deadline: number) => {
    if (h.mode !== 'normal') h.now = deadline + 1;
    if (h.mode === 'timeout') {
      const { error } = await db.rpc('upsert_pmg_chunks', { p_rows: [] });
      if (error) throw new Error('PMG_DEADLINE');
    }
    return { content_type: type, pages_fetched: 1, items_fetched: 1,
      items_upserted: 1, items_skipped_premium: 0, chunk_rows_upserted: 1 };
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('releases a failed child claim after its data deadline and retries only the unfinished source', async () => {
  const first = await GET(request());
  expect(first.status).toBe(503);
  expect(h.rows.get('pmg:daily-schedule')?.state).toBe('failed');
  expect(h.rows.get('ingest-pmg-v3')?.state).toBe('failed');
  expect(h.fetch.mock.calls.some(([url]) => String(url).endsWith('/upsert_pmg_chunks'))).toBe(false);

  h.mode = 'normal'; h.ingest.mockClear();
  const retry = await GET(request());
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ health: 'healthy', content_types_processed: 1,
    content_types_previously_completed: 7, content_types_errored: 0 });
  expect(h.ingest).toHaveBeenCalledTimes(1);
  expect(h.ingest.mock.calls[0][0]).toBe('daily-schedule');
});

it('records a completed child after the data budget expires without replaying its writes', async () => {
  h.mode = 'late_success';
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(h.rows.get('pmg:daily-schedule')?.state).toBe('succeeded');
  expect(h.rows.get('ingest-pmg-v3')?.state).toBe('succeeded');
  h.ingest.mockClear();
  expect((await GET(request())).status).toBe(200);
  expect(h.ingest).not.toHaveBeenCalled();
});

it('preserves the exhausted old parent and completed sources during versioned recovery', async () => {
  h.rows.set('ingest-pmg-v2', { state: 'failed', owner: 'previous', attempt: 3 });
  h.mode = 'normal';
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ content_types_processed: 1,
    content_types_previously_completed: 7, content_types_errored: 0 });
  expect(h.rows.get('ingest-pmg-v2')).toEqual({ state: 'failed', owner: 'previous', attempt: 3 });
  expect(h.rows.get('ingest-pmg-v3')?.state).toBe('succeeded');
  expect(h.ingest).toHaveBeenCalledTimes(1);
  expect(h.ingest.mock.calls[0][0]).toBe('daily-schedule');
});
