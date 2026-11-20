import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scheduleSearch, searchesAreEmpty } from '../app/dashboard/entities/use-search-results';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('coalesces edits and ignores a superseded response even if its transport finishes', async () => {
  let finish!: (response: Response) => void;
  const transport = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', transport);
  const receive = vi.fn();
  scheduleSearch('/short', 250, receive)();
  const cancel = scheduleSearch('/long', 250, receive);
  await vi.advanceTimersByTimeAsync(249);
  expect(transport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(transport).toHaveBeenCalledTimes(1);
  const [, options] = vi.mocked(fetch).mock.calls[0];
  cancel();
  expect(options?.signal?.aborted).toBe(true);
  finish(Response.json([]));
  await vi.advanceTimersByTimeAsync(0);
  expect(receive).not.toHaveBeenCalled();
});

it.each([
  [() => Response.json([]), [], false],
  [() => Response.json({}), [], true],
  [() => new Response(null, { status: 503 }), [], true],
  [() => { throw new Error('timeout'); }, [], true],
  [() => Response.json([], { headers: { 'X-Directory-Status': 'incomplete' } }), [], true],
  [() => Response.json(['verified'], { headers: { 'X-Person-Evidence-Status': 'unavailable' } }), ['verified'], true],
] as const)('distinguishes complete, partial and failed reads', async (response, records, unavailable) => {
  vi.stubGlobal('fetch', response);
  const receive = vi.fn();
  const cancel = scheduleSearch('/search', 250, receive);
  await vi.advanceTimersByTimeAsync(250);
  expect(receive).toHaveBeenCalledWith({ url: '/search', records, unavailable });
  cancel();
});

it('times a slow upstream operation without logging its search filters', async () => {
  const { entitySearchFetch } = await import('../lib/entities/search-fetch');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => { vi.advanceTimersByTime(350); return Response.json([]); });
  try {
    await entitySearchFetch('https://data.test/rest/v1/clients?clerk_user_id=private');
    expect(log).toHaveBeenCalledWith('[entities/search] slow Data API request', { operation: 'clients', elapsedMs: 350, aborted: false });
  } finally { log.mockRestore(); }
});

it('shows an empty list only when every requested part finishes successfully with zero rows', () => {
  const empty = { records: [], pending: false, unavailable: false };
  expect(searchesAreEmpty(empty, empty)).toBe(true);
  for (const change of [{ pending: true }, { unavailable: true }, { records: ['match'] }]) {
    expect(searchesAreEmpty(empty, { ...empty, ...change })).toBe(false);
    expect(searchesAreEmpty({ ...empty, ...change }, empty)).toBe(false);
  }
});
