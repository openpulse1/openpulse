import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  auth: vi.fn(), load: vi.fn(), acquire: vi.fn(), generate: vi.fn(), persist: vi.fn(), db: {},
}));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: h.auth, handleAuthError: () => new Response('denied', { status: 401 }) }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/knowledge/catalogue', async original => ({
  ...await original<typeof import('@/lib/knowledge/catalogue')>(), sharedCatalogueResponse: h.load,
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: h.acquire, releasePaidUsage: vi.fn() }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: h.generate }));
vi.mock('@/lib/ai/agent-context', async original => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(), appendAgentSession: h.persist,
  updateClientPreferences: vi.fn(),
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: vi.fn() }));
import { POST } from '@/app/api/agent/chat/route';

function request(extra: Record<string, unknown> = {}) {
  return new NextRequest('https://test.invalid/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Which party manifestos are available in PULSE, and which election years do they cover?', ...extra }),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ id: 'server-client', userId: 'server-user', plan: 'tier2' });
  h.load.mockResolvedValue('23 manifesto documents\nANC 2024 Election Manifesto\nANC 2026 Local Government Elections Manifesto');
  h.acquire.mockResolvedValue({ ok: false, status: 503, error: 'TEST_GUARD' });
  h.persist.mockResolvedValue({ ok: true });
});

it('lists the complete catalogue through SSE without semantic sampling or a paid call', async () => {
  const response = await POST(request({ session_id: 'owned-session', client_id: 'other-client' }));
  const body = await response.text();
  const answer = body.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))).filter(event => event.type === 'text').map(event => event.text).join('');
  expect(answer).toContain('23 manifesto documents');
  expect(answer).toContain('2024'); expect(answer).toContain('2026');
  expect(body).toContain('"tokens_used":0');
  expect(h.acquire).not.toHaveBeenCalled(); expect(h.generate).not.toHaveBeenCalled();
  expect(h.persist.mock.calls[0]?.[0]).toBe('server-client');
});

it('requires authentication before reading catalogue metadata', async () => {
  h.auth.mockRejectedValue(new Error('signed out'));
  expect((await POST(request())).status).toBe(401);
  expect(h.load).not.toHaveBeenCalled();
});

it('returns a visible unavailable error instead of a partial or invented inventory', async () => {
  h.load.mockRejectedValue(new Error('database down'));
  const response = await POST(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'CATALOGUE_UNAVAILABLE' });
  expect(h.generate).not.toHaveBeenCalled();
});

it('preserves pinned-document and ordinary policy request paths', async () => {
  expect((await POST(request({ articleId: 'article-123' }))).status).toBe(503);
  expect((await POST(request({ message: 'What does the ANC 2026 manifesto say about water?' }))).status).toBe(503);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.acquire).toHaveBeenCalledTimes(2);
});
