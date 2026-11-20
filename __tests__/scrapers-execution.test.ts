import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  rpc: vi.fn(), scrape: vi.fn(),
  client: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: h.client }));
vi.mock('@/lib/scrapers/base-scraper', () => ({ scrapeSource: h.scrape }));
import { GET } from '@/app/api/ingest/scrapers/route';

const request = (token = 'test-secret') => new NextRequest('https://example.test/api/ingest/scrapers', {
  headers: { authorization: `Bearer ${token}` },
});
const claim = (outcome = 'acquired') => ({ data: [{
  out_outcome: outcome, out_execution_id: 'run',
  out_window: new Date(Math.floor(Date.now() / 21_600_000) * 21_600_000).toISOString(), out_attempt: 1,
}], error: null });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('CRON_SECRET', 'test-secret');
  h.client.mockReturnValue({ rpc: h.rpc });
  h.rpc.mockResolvedValueOnce(claim()).mockImplementation(async name => ({data: name === 'record_scheduler_source_health' ? 0 : true, error: null}));
  h.scrape.mockImplementation(async (config) => ({ source: config.name, articles_found: 1,
    articles_matched: 1, articles_saved: 1, errors: [], duration_ms: 1 }));
});

describe('scraper scheduler contract', () => {
  it('rejects invalid auth before creating clients or doing work', async () => {
    expect((await GET(request('wrong'))).status).toBe(401);
    expect(h.client).not.toHaveBeenCalled();
    expect(h.scrape).not.toHaveBeenCalled();
  });
  it.each(['lease_held', 'already_succeeded', 'retry_exhausted'])('does no source work for %s', async (outcome) => {
    h.rpc.mockReset().mockResolvedValue(claim(outcome));
    const response = await GET(request());
    expect(response.status).toBe(outcome === 'retry_exhausted' ? 503 : 200);
    expect(h.scrape).not.toHaveBeenCalled();
  });
  it('fails closed if the claim cannot be acquired', async () => {
    h.rpc.mockReset().mockResolvedValue({ error: { message: 'private-connection' } });
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private-connection');
    expect(h.scrape).not.toHaveBeenCalled();
  });
  it('reports all five successes and applies a bounded deadline', async () => {
    const before = Date.now();
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ success: true, health: 'healthy', sources_succeeded: 5, sources_failed: 0 });
    expect(h.scrape).toHaveBeenCalledTimes(5);
    for (const call of h.scrape.mock.calls) expect(call[2]).toBeLessThanOrEqual(before + 220_100);
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_job_key: 'ingest-scrapers', p_window_seconds: 21600 });
  });
  it('exposes partial failure and terminally records the serviced window', async () => {
    h.scrape.mockRejectedValueOnce(new Error('private-provider-response'));
    const body = await (await GET(request())).json();
    expect(body).toMatchObject({ success: false, health: 'degraded', sources_failed: 1, sources_succeeded: 4 });
    expect(JSON.stringify(body)).not.toContain('private-provider-response');
    expect(h.rpc.mock.calls.at(-1)?.[1].p_succeeded).toBe(true);
  });
  it.each([[1,'warning'],[2,'warning'],[3,'degraded']])('classifies failure streak %s', async (count,health) => {
    h.rpc.mockImplementation(async (name,args) => ({data: name === 'record_scheduler_source_health' ? (args.p_failed ? count : 0) : true,error:null}));
    h.scrape.mockResolvedValueOnce({source:'IEC',errors:['private listing failure'],articles_saved:0,articles_matched:0});
    expect(await (await GET(request())).json()).toMatchObject({health,failedSources:[{source:'IEC',code:'SCRAPER_SOURCE_FAILED'}]});
  });
  it('never labels an entirely failed fleet successful', async () => {
    h.scrape.mockRejectedValue(new Error('source unavailable'));
    expect(await (await GET(request())).json()).toMatchObject({ success: false, health: 'fleet_failed', sources_failed: 5 });
  });
  it('exposes a lost completion claim even when all sources succeed', async () => {
    h.rpc.mockReset().mockResolvedValueOnce(claim()).mockImplementation(async name => ({data: name === 'record_scheduler_source_health' ? 0 : false, error: null}));
    expect(await (await GET(request())).json()).toMatchObject({ health: 'systemic_failure', health_write_failures: 1 });
  });
});
