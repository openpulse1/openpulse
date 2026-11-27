import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock('@/lib/http/safe-remote-fetch', () => ({
  validateRemoteUrl: (value: string) => new URL(value),
  resolvePublicAddresses: async () => [{ address: '192.0.2.1', family: 4 }],
  createPinnedLookup: () => undefined,
}));

vi.mock('node:https', () => ({
  request: () => {
    const req = Object.assign(new EventEmitter(), {
      end: () => { queueMicrotask(() => req.emit('error', state.failWith)); },
      destroy: (error: Error) => { req.emit('error', error); },
    });
    return req;
  },
}));

import { publisherFetch } from '@/lib/official-documents/http';

describe('official publisher fetch error codes', () => {
  beforeEach(() => { state.failWith = null; });

  it('gives an uncoded socket error a stable code and keeps the cause', async () => {
    state.failWith = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const failure = await publisherFetch('https://www.gov.za/x.pdf', Date.now() + 5_000).catch(e => e);
    expect(failure.message).toBe('OFFICIAL_NETWORK_FAILED');
    expect((failure.cause as { code: string }).code).toBe('ECONNRESET');
  });

  it('leaves an already coded failure unchanged', async () => {
    state.failWith = new Error('OFFICIAL_TIMEOUT');
    await expect(publisherFetch('https://www.gov.za/x.pdf', Date.now() + 5_000)).rejects.toThrow(/^OFFICIAL_TIMEOUT$/);
  });
});
