import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { error: null as Error | null, count: 1 };
  class FakeRedis {
    async incr() {
      if (state.error) throw state.error;
      return state.count;
    }
    async expire() {
      return 1;
    }
  }
  return { state, FakeRedis };
});

vi.mock('@upstash/redis', () => ({ Redis: h.FakeRedis }));

import { checkRateLimit } from '@/lib/redis/rate-limit';

beforeEach(() => {
  h.state.error = null;
  h.state.count = 1;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('legacy route limiter failure policy', () => {
  it('allows a healthy request under the limit', async () => {
    await expect(checkRateLimit('cron', 'ingest-test', { failureMode: 'closed' }))
      .resolves.toMatchObject({ allowed: true, remaining: 9 });
  });

  it('fails open only when the caller explicitly selects that mode', async () => {
    h.state.error = new Error('storage unavailable');
    await expect(checkRateLimit('cron', 'ingest-test', { failureMode: 'open' }))
      .resolves.toMatchObject({ allowed: true, remaining: 10 });
  });

  it('fails closed when the caller explicitly selects that mode', async () => {
    h.state.error = new Error('storage unavailable');
    await expect(checkRateLimit('public', 'public-test', { failureMode: 'closed' }))
      .resolves.toMatchObject({ allowed: false, remaining: 0 });
  });
});
