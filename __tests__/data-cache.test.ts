import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createDataCache, nativeDataCache } from '@/lib/redis/data-cache';
import * as cacheModule from '@/lib/redis/data-cache';
import { resolveHandle } from '@/lib/youtube/client';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('refuses an unknown provider and refuses Azure configuration without credentials', async () => {
  vi.stubEnv('DATA_CACHE_PROVIDER', 'typo');
  expect(() => createDataCache()).toThrow('UNKNOWN_DATA_CACHE_PROVIDER');
  vi.stubEnv('DATA_CACHE_PROVIDER', 'azure');
  vi.stubEnv('AZURE_REDIS_HOST', '');
  vi.stubEnv('AZURE_REDIS_PASSWORD', '');
  await expect(createDataCache().get('test')).rejects.toThrow('CACHE_UNAVAILABLE');
});

it('does not open a connection after the caller deadline', async () => {
  const connect = vi.fn();
  await expect(nativeDataCache(connect, Date.now() - 1).get('test')).rejects.toThrow('CACHE_DEADLINE');
  expect(connect).not.toHaveBeenCalled();
});

it('bounds a stalled connection and does not send a command after its deadline', async () => {
  const get = vi.fn();
  let release: () => void = () => {};
  const ready = new Promise<void>(resolve => { release = resolve; });
  const cache = nativeDataCache(() => ({ client: { get } as unknown as Redis, ready }), Date.now() + 25);
  await expect(cache.get('test')).rejects.toThrow('CACHE_UNAVAILABLE');
  release();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(get).not.toHaveBeenCalled();
});

const localUrl = process.env.LOCAL_DATA_CACHE_REDIS;
if (localUrl && new URL(localUrl).hostname !== '127.0.0.1') throw new Error('Local cache tests require loopback');
describe.runIf(!!localUrl)('native Redis data cache over a real local socket', () => {
  let client: Redis;
  const prefix = `data-cache-test:${randomUUID()}:`;
  const handle = `local-cache-test-${randomUUID()}`;
  beforeAll(async () => {
    client = new Redis(localUrl!, { lazyConnect: true, connectTimeout: 1000,
      commandTimeout: 1000, retryStrategy: () => null, enableOfflineQueue: false });
    client.on('error', () => {});
    await client.connect();
  });
  afterAll(async () => {
    if (client?.status === 'ready') {
      await client.del(...['string', 'object', 'corrupt', 'expiry', 'handle'].map(key => prefix + key));
      await client.del(`youtube:handle:${handle}`);
    }
    client?.disconnect();
  });
  const cache = () => nativeDataCache(() => ({ client, ready: Promise.resolve() }));

  it('round-trips strings and structured values with TTL and returns null for a miss', async () => {
    expect(await cache().get(prefix + 'missing')).toBeNull();
    await cache().set(prefix + 'string', '1', { ex: 60 });
    expect(await cache().get(prefix + 'string')).toBe('1');
    await cache().set(prefix + 'object', { score: 0, label: 'neutral' }, { ex: 60 });
    expect(await cache().get(prefix + 'object')).toEqual({ score: 0, label: 'neutral' });
    expect(await client.ttl(prefix + 'object')).toBeGreaterThan(0);
    expect(await client.ttl(prefix + 'object')).toBeLessThanOrEqual(60);
  });

  it('expires data and refuses malformed values and invalid TTLs', async () => {
    await cache().set(prefix + 'expiry', 'expired', { ex: 1 });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(await cache().get(prefix + 'expiry')).toBeNull();
    await client.set(prefix + 'corrupt', 'not-json');
    await expect(cache().get(prefix + 'corrupt')).rejects.toThrow('CACHE_VALUE_INVALID');
    await expect(cache().set(prefix + 'string', 'bad', { ex: 0 })).rejects.toThrow('CACHE_TTL_INVALID');
    expect(await cache().get(prefix + 'string')).toBe('1');
  });

  it('returns an opaque error when the socket is unavailable', async () => {
    const disconnected = new Redis(localUrl!, { lazyConnect: true, enableOfflineQueue: false });
    disconnected.disconnect();
    const unavailable = nativeDataCache(() => ({ client: disconnected, ready: Promise.resolve() }));
    await expect(unavailable.get('test')).rejects.toThrow('CACHE_UNAVAILABLE');
  });

  it('serves a repeated YouTube handle lookup from Redis without a second external request', async () => {
    vi.spyOn(cacheModule, 'createDataCache').mockImplementation(() => cache());
    vi.stubEnv('YOUTUBE_API_KEY', 'local-test-placeholder');
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: 'channel-local-test' }] }),
      { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    expect(await resolveHandle('@' + handle)).toBe('channel-local-test');
    expect(await resolveHandle('@' + handle)).toBe('channel-local-test');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await client.ttl(`youtube:handle:${handle}`)).toBeGreaterThan(604790);
    expect(await client.ttl(`youtube:handle:${handle}`)).toBeLessThanOrEqual(604800);
  });
});
