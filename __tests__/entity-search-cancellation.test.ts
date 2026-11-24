import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET as search } from '@/app/api/entities/search/route';
import { GET as discovery } from '@/app/api/entities/discovery/route';

const h = vi.hoisted(() => ({ lookup: vi.fn(), rpc: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: 'test' }) }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({
  from: () => {
    const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: h.lookup };
    return query;
  },
  rpc: () => ({ abortSignal: h.rpc }),
}) }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

async function quiet(response: Response) {
  expect(response.status).toBe(499);
  expect(await response.text()).toBe('');
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
}

it.each([search, discovery])('handles a cancelled current or legacy client lookup', async route => {
  for (const legacy of [false, true]) {
    const controller = new AbortController();
    if (legacy) h.lookup.mockResolvedValueOnce({ error: { code: '42703', message: 'missing status column' } });
    h.lookup.mockImplementationOnce(() => {
      controller.abort();
      return { error: { message: 'connection closed' } };
    });
    await quiet(await route(new NextRequest('https://app.test/?q=test', { signal: controller.signal })));
  }
  expect(h.rpc).not.toHaveBeenCalled();
});

it('silences cancellation during the legacy auth lookup', async () => {
  const controller = new AbortController();
  h.lookup.mockResolvedValueOnce({ error: { code: '42703', message: 'missing status column' } });
  h.lookup.mockImplementationOnce(() => { controller.abort(); throw controller.signal.reason; });
  await quiet(await search(new NextRequest('https://app.test/?q=test', { signal: controller.signal })));
  expect(h.lookup).toHaveBeenCalledTimes(2);
  expect(h.rpc).not.toHaveBeenCalled();
});

it('reports an auth lookup failure even if the driver calls it an abort', async () => {
  h.lookup.mockResolvedValue({ error: { message: 'AbortError: connection closed' } });
  const response = await search(new NextRequest('https://app.test/?q=test'));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'AUTH_LOOKUP_FAILED' });
  expect(console.error).toHaveBeenCalledOnce();
});

it('returns 499 when the canonical RPC reports a disconnect', async () => {
  const controller = new AbortController();
  h.lookup.mockResolvedValue({ data: { id: 'test', status: 'approved' } });
  h.rpc.mockImplementation(() => { controller.abort(); return { error: { message: 'aborted' } }; });
  await quiet(await search(new NextRequest('https://app.test/?q=test', { signal: controller.signal })));
});

it('retains the canonical failure when only the two-second RPC timer expires', async () => {
  h.lookup.mockResolvedValue({ data: { id: 'test', status: 'approved' } });
  h.rpc.mockImplementation((signal: AbortSignal) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ error: { message: 'timeout' } }), { once: true });
  }));
  const response = await search(new NextRequest('https://app.test/?q=test'));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'ENTITY_SEARCH_FAILED' });
  expect(console.error).toHaveBeenCalledOnce();
});
