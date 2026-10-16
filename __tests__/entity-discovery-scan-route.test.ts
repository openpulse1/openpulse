import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const h = vi.hoisted(() => ({ scan: vi.fn(), open: vi.fn() }));
vi.mock('@/lib/entities/corpus-discovery', () => ({ CORPUS_SOURCES: ['articles', 'knowledge_chunks', 'pmg_content'], scanCorpusBatch: h.scan }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.open }));
import { POST } from '@/app/api/cron/entity-discovery/scan/route';
function request(source = 'articles', token = 'Bearer local-secret') {
  return new NextRequest(`https://app.test/api/cron/entity-discovery/scan?source=${source}`, {
    method: 'POST', headers: { authorization: token },
  });
}
beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 'local-secret'); vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  h.open.mockReset().mockReturnValue({});
  h.scan.mockReset().mockResolvedValue({ source: 'articles', records: 50, observations: 90, pages: 1, sweepComplete: false });
});
afterEach(() => vi.unstubAllEnvs());
describe('corpus discovery route', () => {
  it('denies unauthorized requests before database work', async () => {
    expect((await POST(request('articles', 'Bearer wrong'))).status).toBe(401);
    expect(h.open).not.toHaveBeenCalled(); expect(h.scan).not.toHaveBeenCalled();
  });
  it('remains disabled unless explicitly enabled', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false');
    expect(await (await POST(request())).json()).toMatchObject({ status: 'disabled', health: 'config_error' });
    expect(h.open).not.toHaveBeenCalled();
  });
  it('rejects arbitrary table names', async () => {
    expect((await POST(request('clients'))).status).toBe(400);
    expect(h.open).not.toHaveBeenCalled();
  });
  it('reports scheduler-compatible counts through the protected route', async () => {
    expect(await (await POST(request())).json()).toMatchObject({ status: 'scanned', health: 'healthy', processed: 50, collected: 90 });
    expect(h.scan).toHaveBeenCalledWith({}, 'articles', expect.any(Number));
  });
  it('reports a failed scan without leaking database error contents', async () => {
    h.scan.mockRejectedValue(new Error('private database text'));
    const response = await POST(request());
    expect(response.status).toBe(503); expect(await response.text()).not.toContain('private database text');
  });
});
