import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
const h = vi.hoisted(() => ({ client: vi.fn(), rpc: vi.fn(), entities: vi.fn(), articles: vi.fn(), update: vi.fn(), classify: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.client }));
vi.mock('@/lib/redis/rate-limit', () => ({ checkRateLimit: async () => ({ allowed: true }), getClientIp: () => 'fixture' }));
vi.mock('@/lib/ai/keyword-classifier', () => ({ loadEntities: h.entities, getUnprocessedArticles: h.articles,
  classifyArticle: h.classify, updateArticleClassification: h.update, matchesContextKeywords: () => false }));
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { GET } from '@/app/api/classify/keyword/route';
const claim = (outcome = 'acquired') => ({ data: [{ out_outcome: outcome, out_execution_id: 'run',
  out_window: new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString(), out_attempt: 1 }], error: null });
beforeEach(() => {
  vi.resetAllMocks(); vi.stubEnv('CRON_SECRET', 'fixture');
  h.client.mockReturnValue({ rpc: h.rpc } as unknown as SupabaseClient);
  h.rpc.mockResolvedValueOnce(claim()).mockResolvedValue({ data: true, error: null });
});
it('denies the machine route before any client or provider effects', async () => {
  expect((await GET(new NextRequest('https://example.test/api/classify/keyword'))).status).toBe(401);
  expect(h.client).not.toHaveBeenCalled();
});
it.each(['lease_held', 'already_succeeded', 'retry_exhausted'])('performs no work for %s', async outcome => {
  h.rpc.mockReset().mockResolvedValue(claim(outcome)); const work = vi.fn();
  const response = await scheduledWork('classify-keyword', 3600, work);
  expect(response.status).toBe(outcome === 'retry_exhausted' ? 503 : 200);
  expect(work).not.toHaveBeenCalled();
});
it('fails closed when acquisition fails and does not disclose driver content', async () => {
  h.rpc.mockReset().mockResolvedValue({ error: { message: 'private database details' } });
  const work = vi.fn(); const response = await scheduledWork('classify-keyword', 3600, work);
  expect(response.status).toBe(500); expect(await response.text()).not.toContain('private database details');
  expect(work).not.toHaveBeenCalled();
});
it('records a partial serviced pass without replaying successful work', async () => {
  await scheduledWork('classify-keyword', 3600, async () => NextResponse.json({ health: 'degraded' }));
  expect(h.rpc.mock.calls[1][1].p_succeeded).toBe(true);
});
it('keeps incomplete resumable work retryable', async () => {
  await scheduledWork('classify-keyword', 3600, async () => NextResponse.json({ health: 'degraded' }, { status: 503 }));
  expect(h.rpc.mock.calls[1][1].p_succeeded).toBe(false);
});
it('does not report healthy work if completion ownership was lost', async () => {
  h.rpc.mockReset().mockResolvedValueOnce(claim()).mockResolvedValue({ data: false, error: null });
  const response = await scheduledWork('classify-keyword', 3600, async () => NextResponse.json({ health: 'healthy' }));
  expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ health: 'systemic_failure' });
});
it('does not loop forever when a full batch of article writes repeatedly fails', async () => {
  h.entities.mockResolvedValue([{ id: 'tracked' }]);
  h.articles.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({ id: String(i), title: 'News', summary: '', content: '' })));
  h.classify.mockReturnValue([]); h.update.mockRejectedValue(new Error('write failed'));
  const response = await GET(new NextRequest('https://example.test/api/classify/keyword', { headers: { authorization: 'Bearer fixture' } }));
  expect(await response.json()).toMatchObject({ health: 'degraded', errors: 50, articles_processed: 0 });
  expect(h.articles).toHaveBeenCalledTimes(2); expect(h.update).toHaveBeenCalledTimes(50);
});
