import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
const h = vi.hoisted(() => ({ ingest: vi.fn(), completed: new Set<string>(), fail: '' }));
vi.mock('@/lib/redis/rate-limit', () => ({ checkRateLimit: async () => ({ allowed: true }), getClientIp: () => 'fixture' }));
vi.mock('@/lib/cron/scheduled-work', () => ({ scheduledWork: async (_job: string, _seconds: number, work: (db: unknown, deadline: number, ledger: unknown) => Promise<Response>) => work({}, Date.now()+200_000, {}) }));
vi.mock('@/lib/cron/execution', async original => ({ ...await original<typeof import('@/lib/cron/execution')>(),
  withCronExecution: async (_db: unknown, job: string, _options: unknown, work: () => Promise<unknown>) => {
    if (h.completed.has(job)) return { ran: false, skip: { reason: 'already_succeeded' } };
    const result = await work(); h.completed.add(job); return { ran: true, result, completion: { confirmed: true } };
  } }));
vi.mock('@/lib/ingestion/pmg', async original => ({ ...await original<typeof import('@/lib/ingestion/pmg')>(), ingestPmgContentType: h.ingest }));
import { GET } from '@/app/api/ingest/pmg/route';
const request = () => new NextRequest('https://example.test/api/ingest/pmg', { headers: { authorization: 'Bearer fixture' } });
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('CRON_SECRET', 'fixture'); h.completed.clear(); h.fail = '';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.ingest.mockImplementation(async type => {
    if (h.fail === type) throw Error('source failed');
    return { content_type: type, pages_fetched: 1, items_fetched: 1, items_upserted: 1, items_skipped_premium: 0, chunk_rows_upserted: 1 };
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it('reports partial failure and retries only the unfinished content type', async () => {
  h.fail = 'hansard';
  const first = await GET(request()); expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ content_types_processed: 7, content_types_errored: 1 });
  h.fail = ''; h.ingest.mockClear();
  const second = await GET(request()); expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ health: 'healthy', content_types_processed: 1, content_types_previously_completed: 7 });
  expect(h.ingest).toHaveBeenCalledTimes(1); expect(h.ingest.mock.calls[0][0]).toBe('hansard');
});
it('bounds a long transcript into database-accepted batches and propagates write failure', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ingestion/pmg')>('@/lib/ingestion/pmg');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ count: 1, next: null, results: [
    { id: 9876, title: 'Parliamentary transcript', date: '2024-01-01', body: 'Public parliamentary discussion. '.repeat(5000) },
  ] }), { status: 200 })));
  const rpc = vi.fn(async (_name: string, args: { p_rows: unknown[] }): Promise<{ data: number; error: { message: string } | null }> => {
    if (args.p_rows.length > 100) throw Error('server batch limit');
    return { data: 0, error: null };
  });
  const result = await actual.ingestPmgContentType('hansard', { rpc } as unknown as SupabaseClient);
  expect(result.chunk_rows_upserted).toBe(0);
  expect(rpc.mock.calls.length).toBeGreaterThan(1);
  expect(rpc.mock.calls.every(([name]) => name === 'upsert_pmg_chunks')).toBe(true);
  rpc.mockResolvedValueOnce({ data: 0, error: { message: 'write refused' } });
  await expect(actual.ingestPmgContentType('hansard', { rpc } as unknown as SupabaseClient)).rejects.toThrow('write refused');
});
