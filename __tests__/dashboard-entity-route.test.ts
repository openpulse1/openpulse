import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { dashboardHarness } from './fixtures/dashboard-evidence/harness';
import { ENTITY_ID } from './fixtures/entity-connections/cases';
const h = vi.hoisted(() => ({ denied: false, service: vi.fn(), identities: vi.fn() }));
vi.mock('@/lib/auth/clerk', () => ({ getAuthenticatedClient: async () => h.denied ? null : { clientId: 'client-A', userId: 'user-A' } }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.service() }));
vi.mock('@/lib/entities/repository', () => ({ createEntityEvidenceRepository: () => h.identities() }));
vi.mock('@/lib/entities/request-connection-repository', async () => {
  const {createConnectionRepository}=await import('@/lib/entities/connection-repository');
  return {createRequestConnectionRepository:(db:Parameters<typeof createConnectionRepository>[0])=>createConnectionRepository(db,h.identities())};
});
import { GET } from '@/app/api/dashboard/entity/[id]/route';
let test: ReturnType<typeof dashboardHarness>;
beforeEach(() => {
  vi.clearAllMocks(); h.denied = false; test = dashboardHarness();
  h.service.mockReturnValue(test.db); h.identities.mockReturnValue(test.identities);
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const get = (id = ENTITY_ID) => GET(new NextRequest('https://app.test/api/dashboard/entity/' + id), { params: Promise.resolve({ id }) });
describe('dashboard entity route through the actual connection reader', () => {
  it('denies unauthenticated requests before storage access', async () => {
    h.denied = true; expect((await get()).status).toBe(401); expect(h.service).not.toHaveBeenCalled();
  });
  it('rejects invalid IDs before storage access', async () => {
    expect((await get('invalid')).status).toBe(400); expect(h.service).not.toHaveBeenCalled();
  });
  it('does not read evidence for an absent entity', async () => {
    test.state.missingEntity = true; expect((await get()).status).toBe(404);
    expect(test.calls.map(call => call.table)).toEqual(['entities']);
  });
  it('preserves actual existing values and delivers exact attributable source text', async () => {
    const response = await get(); const body = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(body.current_score).toBeCloseTo(0.6); expect(body.trend).toBe('rising');
    expect(body.sentiment_history).toHaveLength(2); expect(body.narratives[0]).toMatchObject({ id: 'narrative', label: 'Water', magnitude: 0.4 });
    expect(body.top_articles[0]).toMatchObject({ title: 'Water debate', sentiment: 0.7, source: 'Source' });
    expect(body.evidence.citations[0]).toMatchObject({ passage: test.fixture.source.observation.text,
      sourceId: test.fixture.source.row.id, connectionId: test.fixture.connection.id, sourceUrl: test.fixture.connection.sourceUrl,
      pageStart: 7, pageEnd: 8, publishedAt: test.fixture.connection.publishedAt });
    expect(test.calls.filter(call => ['entity_authority_bindings', 'lookup_entity_evidence', 'knowledge_chunks'].includes(call.table)).every(call => call.signal !== null)).toBe(true);
    expect(h.service).toHaveBeenCalledOnce();
  });
  it.each(['changed', 'deleted', 'revoked', 'stale', 'undated', 'ambiguous'])('withholds %s evidence without changing sentiment values', async mode => {
    test.state.mode = mode; const body = await (await get()).json();
    expect(body.evidence).toEqual({ citations: [], nextCursor: null }); expect(body.current_score).toBeCloseTo(0.6);
  });
  it('returns unavailable for reader failure, without exposing internal errors', async () => {
    test.state.mode = 'failure'; const body = await (await get()).json();
    expect(body.evidence).toBeNull(); expect(JSON.stringify(body)).not.toContain('private failure'); expect(body.current_score).toBeCloseTo(0.6);
  });
  it('performs no evidence reads when disabled', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false'); const body = await (await get()).json();
    expect(body.evidence).toBeNull(); expect(test.calls.some(call => call.table === 'entity_authority_bindings')).toBe(false);
  });
});
