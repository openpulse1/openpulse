import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardHarness } from './fixtures/dashboard-evidence/harness';
import { ENTITY_ID, OTHER_ENTITY_ID } from './fixtures/entity-connections/cases';
const h = vi.hoisted(() => ({ denied: false, client: 'client-A', service: vi.fn(), identities: vi.fn(), preload:vi.fn() }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => {
    if (h.denied) throw new Error('denied');
    return { id: h.client, userId: 'user', entity_limit: 20 };
  },
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.service() }));
vi.mock('@/lib/entities/repository', () => ({ createEntityEvidenceRepository: () => h.identities() }));
vi.mock('@/lib/entities/request-connection-repository', async () => {
  const {createConnectionRepository}=await import('@/lib/entities/connection-repository');
  return {createRequestConnectionRepository:(db:Parameters<typeof createConnectionRepository>[0],ids:string[])=>{
    h.preload(ids);const reader=createConnectionRepository(db,h.identities());const allowed=ids.slice(0,10);
    return {...reader,lookupEntityEvidence:(...args:Parameters<typeof reader.lookupEntityEvidence>)=>{
      if(!allowed.includes(args[0]))return Promise.reject(new Error('ENTITY_NOT_IN_REQUEST'));
      return reader.lookupEntityEvidence(...args);
    }};
  }};
});
import { GET } from '@/app/api/dashboard/watchlist/route';
let test: ReturnType<typeof dashboardHarness>;
beforeEach(() => {
  vi.clearAllMocks(); h.denied = false; h.client = 'client-A'; test = dashboardHarness();
  h.service.mockReturnValue(test.db); h.identities.mockReturnValue(test.identities);
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('dashboard watchlist through actual shared reader', () => {
  it('preloads the same ordered entities consumed by the preview after database selection',async()=>{
    test.state.watchlist=[...Array.from({length:10},(_,index)=>`00000000-0000-4000-8000-${String(index).padStart(12,'0')}`),ENTITY_ID];
    const body=await(await GET()).json();
    expect(h.preload).toHaveBeenCalledWith([ENTITY_ID]);
    expect(body.watchlist[0].evidence_preview.latest).toHaveLength(1);
  });
  it('denies unauthenticated requests before any storage access', async () => {
    h.denied = true; expect((await GET()).status).toBe(401); expect(h.service).not.toHaveBeenCalled();
  });
  it('delivers exact evidence and retains existing metrics', async () => {
    const response = await GET(); const body = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(body.total).toBe(1); expect(body.entity_limit).toBe(20);
    expect(body.pipeline_stats).toEqual({ total_articles: 7, articles_last_24h: 7, active_feeds: 7 });
    expect(body.watchlist[0]).toMatchObject({ entity_id: ENTITY_ID, current_score: 0.6, trend: 'rising', article_count_7d: 7, article_count_30d: 7 });
    expect(body.watchlist[0].volume_history).toHaveLength(2);
    expect(body.watchlist[0].evidence_preview).toMatchObject({ previewCount: 1, nextCursor: null,
      latest: [{ passage: test.fixture.source.observation.text, sourceId: test.fixture.source.row.id, pageStart: 7, pageEnd: 8 }] });
    expect(body.watchlist[0].evidence_preview).not.toHaveProperty('citationCount');
    expect(h.service).toHaveBeenCalledOnce();
  });
  it('scopes both selection and evidence lookup to the authenticated tenant', async () => {
    const first = await (await GET()).json(); h.client = 'client-B'; test.calls.length = 0;
    const second = await (await GET()).json();
    expect(first.watchlist.map((row: { entity_id: string }) => row.entity_id)).toEqual([ENTITY_ID]);
    expect(second.watchlist.map((row: { entity_id: string }) => row.entity_id)).toEqual([OTHER_ENTITY_ID]);
    expect(test.calls.find(call => call.table === 'client_watchlist')!.params.get('client_id')).toBe('eq.client-B');
    expect(test.calls.filter(call => call.table === 'entity_authority_bindings').map(call => call.params.get('entity_id'))).toEqual(['eq.' + OTHER_ENTITY_ID]);
    expect(second.watchlist[0].evidence_preview).toEqual({ previewCount: 0, latest: [], nextCursor: null });
  });
  it('returns an empty tenant watchlist without fallback or evidence reads', async () => {
    test.state.watchlist = []; const response = await GET(); const body = await response.json();
    expect(body.watchlist).toEqual([]); expect(body.total).toBe(0);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(test.calls.some(call => call.table === 'entity_authority_bindings')).toBe(false);
  });
  it.each(['changed', 'deleted', 'revoked', 'undated', 'stale', 'ambiguous'])('excludes %s sources from previews', async mode => {
    test.state.mode = mode; const body = await (await GET()).json();
    expect(body.watchlist[0].evidence_preview).toEqual({ previewCount: 0, latest: [], nextCursor: null });
  });
  it('distinguishes unavailable evidence from an empty successful preview', async () => {
    test.state.mode = 'failure'; const body = await (await GET()).json();
    expect(body.watchlist[0].evidence_preview).toBeNull(); expect(body.watchlist[0].current_score).toBeCloseTo(0.6);
  });
  it('leaves evidence disabled without making evidence queries', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false'); const body = await (await GET()).json();
    expect(body.watchlist[0].evidence_preview).toBeNull();
    expect(test.calls.some(call => call.table === 'entity_authority_bindings')).toBe(false);
  });
});
