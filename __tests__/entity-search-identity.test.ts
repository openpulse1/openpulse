import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const h = vi.hoisted(() => ({ auth: vi.fn().mockResolvedValue({ id: 'client' }) }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: h.auth, handleAuthError: () => new Response(null, { status: 401 }) }));
vi.mock('@/lib/supabase/server', () => {
  const row = { id: 'party', name: 'African National Congress', type: 'political_party', slug: 'anc',
    keywords: ['water', 'corruption'], metadata: { aliases: ['ANC'] } };
  return { createServiceClient: () => ({ rpc: () => ({ abortSignal: async () => ({ data: [row], error: null }) }) }) };
});
import { GET } from '@/app/api/entities/search/route';

describe('entity search labels', () => {
  it('keeps topic search available without presenting topics as identity aliases', async () => {
    const response = await GET(new NextRequest('https://app.test/api/entities/search?q=water'));
    expect(await response.json()).toEqual([expect.objectContaining({ name: 'African National Congress', aliases: ['ANC'] })]);
  });
  it('retains actual aliases for identity search', async () => {
    const response = await GET(new NextRequest('https://app.test/api/entities/search?q=ANC'));
    expect(await response.json()).toEqual([expect.objectContaining({ aliases: ['ANC'] })]);
  });
});
