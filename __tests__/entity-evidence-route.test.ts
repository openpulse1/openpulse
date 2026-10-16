import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ denied: false, auth: vi.fn(), service: vi.fn(), lookup: vi.fn(), repository: vi.fn() }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => {
    h.auth();
    if (h.denied) throw new Error('denied');
    return { id: 'client-A' };
  },
  handleAuthError: () => new Response('unauthorized', { status: 401 }),
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => { h.service(); return { fixture: true }; } }));
vi.mock('@/lib/entities/connection-repository', () => ({
  createConnectionRepository: () => { h.repository(); return { lookupEntityEvidence: h.lookup }; },
}));
import { GET } from '@/app/api/entities/evidence/route';

const entityId = '11111111-1111-4111-8111-111111111111';
function request(query = 'id=' + entityId) { return new NextRequest('https://app.test/api/entities/evidence?' + query); }
beforeEach(() => {
  vi.clearAllMocks(); h.denied = false;
  h.lookup.mockResolvedValue({ citations: [], nextCursor: null });
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('authenticated shared entity evidence API', () => {
  it('requires authentication before input validation or storage access', async () => {
    h.denied = true;
    expect((await GET(request('id=invalid'))).status).toBe(401);
    expect(h.auth).toHaveBeenCalledOnce();
    expect(h.service).not.toHaveBeenCalled(); expect(h.lookup).not.toHaveBeenCalled();
  });
  it('performs no storage access when the feature is disabled', async () => {
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false');
    const response = await GET(request());
    expect(await response.json()).toEqual({ citations: [], nextCursor: null });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.service).not.toHaveBeenCalled();
  });
  it.each(['', 'id=invalid', 'id=' + entityId + '&limit=0', 'id=' + entityId + '&limit=51',
    'id=' + entityId + '&limit=1.5', 'id=' + entityId + '&limit=NaN'])('rejects invalid requests before storage: %s', async query => {
    const response = await GET(request(query));
    expect(response.status).toBe(400); expect(h.service).not.toHaveBeenCalled();
  });
  it('returns shared citations with the requested cursor and a private cache policy', async () => {
    const cursor = new Date().toISOString() + '|' + 'a'.repeat(64);
    const page = { citations: [{ sourceUrl: 'https://source.test/document', pageStart: 7, pageEnd: 8 }], nextCursor: cursor };
    h.lookup.mockResolvedValue(page);
    const response = await GET(request('id=' + entityId + '&limit=5&cursor=' + encodeURIComponent(cursor)));
    expect(await response.json()).toEqual(page);
    expect(h.lookup).toHaveBeenCalledWith(entityId, 5, cursor);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
  it('returns a validation error for a cursor rejected by the shared reader', async () => {
    h.lookup.mockRejectedValue(new Error('INVALID_EVIDENCE_LOOKUP'));
    const response = await GET(request('id=' + entityId + '&cursor=invalid'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'INVALID_EVIDENCE_LOOKUP' });
  });
  it('does not expose storage errors or substitute unverified evidence', async () => {
    h.lookup.mockRejectedValue(new Error('private storage detail'));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'ENTITY_EVIDENCE_UNAVAILABLE' });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
