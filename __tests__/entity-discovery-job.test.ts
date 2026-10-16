import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const h = vi.hoisted(() => ({ refresh:vi.fn(),collect: vi.fn(), store: vi.fn(), open: vi.fn(), head: null as null | { observed_at: string; revoked: boolean } }));
vi.mock('@/lib/entities/refresh-published-registers',()=>({refreshPublishedEntityRegisters:h.refresh}));
vi.mock('@/lib/entities/connectors/parliament', () => ({ collectParliamentMembers: h.collect, PARLIAMENT_POLICY: { registerId: 'za-parliament-members' } }));
vi.mock('@/lib/entities/repository', () => ({ storeRegisterCollection: h.store, createEntityEvidenceRepository: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.open }));
import { POST } from '@/app/api/cron/entity-discovery/route';
function request(token?: string) { return new NextRequest('https://app.test/api/cron/entity-discovery', { method: 'POST', headers: token ? { authorization: token } : {} }); }
beforeEach(() => {
  vi.stubEnv('CRON_SECRET', 'local-secret'); vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  h.head = null; h.collect.mockReset().mockResolvedValue({}); h.store.mockReset().mockResolvedValue({ records: 449 });
  h.refresh.mockReset().mockResolvedValue([]);
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: h.head, error: null }) };
  h.open.mockReset().mockReturnValue({ from: () => query });
});
afterEach(() => vi.unstubAllEnvs());
describe('protected directory refresh', () => {
  it.each([undefined, 'Bearer wrong', 'Basic local-secret'])('denies %s before effects', async token => {
    expect((await POST(request(token))).status).toBe(401);
    expect(h.open).not.toHaveBeenCalled(); expect(h.collect).not.toHaveBeenCalled(); expect(h.store).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });
  it('fails closed without a configured secret', async () => {
    vi.stubEnv('CRON_SECRET', ''); expect((await POST(request('Bearer local-secret'))).status).toBe(401); expect(h.open).not.toHaveBeenCalled();
  });
  it('does no work until enabled', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false'); expect(await (await POST(request('Bearer local-secret'))).json()).toEqual({ status: 'disabled', health: 'config_error' }); expect(h.open).not.toHaveBeenCalled();
  });
  it('collects and stores through the authorized path', async () => {
    expect(await (await POST(request('Bearer local-secret'))).json()).toEqual({ status: 'stored', health: 'healthy', processed: 449, records: 449 }); expect(h.collect).toHaveBeenCalledTimes(1); expect(h.store).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('skips revoked or recently collected records (%s)', async revoked => {
    h.head = { revoked, observed_at: new Date().toISOString() };
    const response = await POST(request('Bearer local-secret'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ health: revoked ? 'degraded' : 'healthy_no_items' });
    expect(h.collect).not.toHaveBeenCalled();
  });
  it('returns a controlled failure without leaking source or credential errors', async () => {
    h.collect.mockRejectedValue(new Error('sensitive-error-text'));
    const response = await POST(request('Bearer local-secret'));
    expect(response.status).toBe(503); expect(await response.text()).not.toContain('sensitive-error-text'); expect(h.store).not.toHaveBeenCalled();
  });
  it('reports a failed published-register refresh while retaining the member refresh result',async()=>{
    h.head={revoked:false,observed_at:new Date().toISOString()};
    h.refresh.mockResolvedValue([{registerId:'za-verified-organizations',status:'failed'}]);
    expect(await (await POST(request('Bearer local-secret'))).json()).toMatchObject({status:'fresh',health:'degraded',registerRefresh:[{status:'failed'}]});
  });
});
