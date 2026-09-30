import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const h = vi.hoisted(() => ({ clients: [] as { id: string; name: string }[], watchlist: [] as { client_id: string }[],
  watchlistError: null as unknown, generate: vi.fn(), claim: vi.fn() }));
vi.mock('@/lib/ai/pdf-brief', () => ({ generateClientBrief: h.generate }));
vi.mock('@/lib/cron/scheduled-work', () => ({ scheduledWork: async (_job: string, _seconds: number, work: (db: unknown, deadline: number) => Promise<Response>) => {
  const db = { from: (table: string) => {
    const result = table === 'clients' ? { data: h.clients, error: null } : { data: h.watchlist, error: h.watchlistError };
    const q = { select: () => q, eq: () => Promise.resolve(result), in: () => Promise.resolve(result) }; return q;
  } }; return work(db, Date.now() + 200_000);
} }));
vi.mock('@/lib/cron/execution', async original => ({ ...await original<typeof import('@/lib/cron/execution')>(), withCronExecution: h.claim }));
import { GET } from '@/app/api/briefs/generate-all/route';
const request = () => new NextRequest('https://example.test/api/briefs/generate-all', { headers: { authorization: 'Bearer fixture' } });
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('CRON_SECRET', 'fixture'); h.watchlistError = null;
  h.clients = [{ id: 'watched', name: 'Watched client' }, { id: 'empty', name: 'Unconfigured client' }];
  h.watchlist = [{ client_id: 'watched' }]; h.generate.mockResolvedValue(Buffer.from('PDF'));
  h.claim.mockImplementation(async (_db, _job, _options, work) => ({ ran: true, result: await work(), completion: { confirmed: true } }));
});
it('skips clients without a configured watchlist and generates only eligible briefs', async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ health: 'healthy', generated: 1, failed: 0, skipped_no_watchlist: 1 });
  expect(h.generate).toHaveBeenCalledTimes(1); expect(h.generate.mock.calls[0][0]).toBe('watched');
  expect(h.claim.mock.calls[0][1]).toBe('brief:watched');
});
it('keeps an eligible generation failure retryable rather than classifying it as a skip', async () => {
  h.generate.mockRejectedValue(new Error('private upload detail'));
  const response = await GET(request());
  expect(response.status).toBe(503);
  const body = await response.text(); expect(body).not.toContain('private upload detail');
  expect(JSON.parse(body)).toMatchObject({ generated: 0, failed: 1, skipped_no_watchlist: 1 });
});
it('fails closed on watchlist lookup errors before generating or claiming a client', async () => {
  h.watchlistError = { message: 'private database detail' };
  const response = await GET(request()); expect(response.status).toBe(500);
  expect(await response.text()).not.toContain('private database detail'); expect(h.claim).not.toHaveBeenCalled();
});
it('denies requests without machine authorization before any generation', async () => {
  expect((await GET(new NextRequest('https://example.test/api/briefs/generate-all'))).status).toBe(401);
  expect(h.generate).not.toHaveBeenCalled();
});
it('does not regenerate a client brief whose weekly ledger already succeeded', async () => {
  h.claim.mockResolvedValue({ ran: false, skip: { reason: 'already_succeeded' } });
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ health: 'healthy', generated: 1, failed: 0, skipped_no_watchlist: 1 });
  expect(h.generate).not.toHaveBeenCalled();
});
