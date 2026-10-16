import { Redis as UpstashRedis } from '@upstash/redis';
import Redis from 'ioredis';

/** Disposable data caches only; admission limits keep their own backing store. */
export interface DataCache {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, options: { ex: number }): Promise<unknown>;
}

let native: { client: Redis; ready: Promise<void> } | undefined;

function nativeConnection() {
  if (native && native.client.status !== 'end') return native;
  const host = process.env.AZURE_REDIS_HOST ?? '';
  const password = process.env.AZURE_REDIS_PASSWORD;
  if (!/^[a-z0-9.-]+\.redis\.azure\.net$/.test(host) || !password) {
    throw new Error('AZURE_CACHE_CONFIGURATION_REQUIRED');
  }
  const client = new Redis({
    host, port: 10000, password, tls: { servername: host, minVersion: 'TLSv1.2' },
    lazyConnect: true, connectTimeout: 3000, commandTimeout: 3000,
    enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null,
  });
  // Callers receive an opaque error; endpoint credentials must never reach logs.
  client.on('error', () => {});
  native = { client, ready: client.connect() };
  return native;
}

async function bounded<T>(deadline: number, work: () => Promise<T>): Promise<T> {
  const remaining = Math.min(3000, deadline - Date.now());
  if (remaining <= 0) throw new Error('CACHE_DEADLINE');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('CACHE_DEADLINE')), remaining); }),
    ]);
  } catch {
    throw new Error('CACHE_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
}

/** The connection is supplied explicitly so the wire behavior can be tested locally. */
export function nativeDataCache(connection: () => { client: Redis; ready: Promise<void> }, deadline = Infinity): DataCache {
  async function command<T>(work: (client: Redis) => Promise<T>): Promise<T> {
    return bounded(deadline, async () => {
      const { client, ready } = connection();
      await ready;
      if (Date.now() >= deadline) throw new Error('CACHE_DEADLINE');
      return work(client);
    });
  }
  return {
    async get<T>(key: string): Promise<T | null> {
      const value = await command(client => client.get(key));
      if (value === null) return null;
      try { return JSON.parse(value) as T; } catch { throw new Error('CACHE_VALUE_INVALID'); }
    },
    async set(key, value, options) {
      if (!Number.isSafeInteger(options.ex) || options.ex <= 0) throw new Error('CACHE_TTL_INVALID');
      const encoded = JSON.stringify(value);
      if (encoded === undefined) throw new Error('CACHE_VALUE_INVALID');
      return command(client => client.set(key, encoded, 'EX', options.ex));
    },
  };
}

export function createDataCache(deadline = Infinity): DataCache {
  const provider = process.env.DATA_CACHE_PROVIDER ?? 'upstash';
  if (provider === 'azure') return nativeDataCache(nativeConnection, deadline);
  if (provider !== 'upstash') throw new Error('UNKNOWN_DATA_CACHE_PROVIDER');
  return new UpstashRedis({
    url: process.env.UPSTASH_REDIS_REST_URL!, token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(Math.max(0, Math.min(3000, deadline - Date.now()))),
  });
}
