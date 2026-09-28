import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  creations: 0, ids: [] as { id: string }[], failLookup: false, failGuard: false, completed: true,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => {
  h.creations++;
  return { from: (table: string) => {
    let start = 0;
    let end = 499;
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order']) chain[method] = () => chain;
    chain.range = (first: number, last: number) => { start = first; end = last; return chain; };
    chain.then = (resolve: (value: unknown) => void) => resolve({
      data: table === 'entities' ? h.ids.slice(start, end + 1) : [],
      error: h.failLookup ? { message: 'private connection detail' } : null,
    });
    return chain;
  } };
} }));
vi.mock('@/lib/cron/execution', () => ({
  CRON_JOB_KEYS: { narrative: 'narrative-detect' },
  acquireCronExecution: vi.fn(async (_db, job) => {
    if (h.failGuard) throw new Error('private guard detail');
    return { proceed: true, handle: { job, executionId: job, owner: 'test', scheduledWindow: '2026-09-27T16:00:00.000Z', attempt: 1 } };
  }),
  completeCronExecution: vi.fn(async () => ({ confirmed: h.completed, attempts: 1 })),
}));
vi.mock('@/lib/ai/narrative-shift', () => ({
  updateBaseline: vi.fn(async () => {}), detectShifts: vi.fn(async () => []), loadNarrativeArticles: vi.fn(async () => []),
}));
import { GET } from '@/app/api/narrative/detect/route';
import { updateBaseline, detectShifts, loadNarrativeArticles } from '@/lib/ai/narrative-shift';

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-27T16:10:00Z'));
  vi.stubEnv('CRON_SECRET', 'test-only-secret');
  h.creations = 0; h.ids = []; h.failLookup = false; h.failGuard = false; h.completed = true;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const request = (token = 'test-only-secret') => new NextRequest('http://localhost/api/narrative/detect', { headers: { authorization: `Bearer ${token}` } });

describe('narrative route boundaries', () => {
  it('rejects invalid credentials before creating any database clients', async () => {
    expect((await GET(request('wrong'))).status).toBe(401);
    expect(h.creations).toBe(0);
  });
  it('paginates entities and reads the shared article window once', async () => {
    h.ids = Array.from({ length: 1201 }, (_, i) => ({ id: String(i) }));
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entities_total: 1201, entities_checked: 1201, health: 'healthy' });
    expect(updateBaseline).toHaveBeenCalledTimes(1201);
    expect(loadNarrativeArticles).toHaveBeenCalledTimes(1);
  });
  it('fails closed when ownership cannot be established', async () => {
    h.failGuard = true;
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private');
    expect(updateBaseline).not.toHaveBeenCalled();
  });
  it('reports an incomplete run when one entity fails', async () => {
    h.ids = [{ id: 'one' }, { id: 'two' }];
    vi.mocked(detectShifts).mockRejectedValueOnce(new Error('private query detail'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ entities_failed: 1, entities_remaining: 1, health: 'degraded' });
  });
  it('does not report a lookup error as an empty healthy run', async () => {
    h.failLookup = true;
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private');
  });
});
