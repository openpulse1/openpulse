import { Redis } from '@upstash/redis';
import { NextRequest } from 'next/server';
import { getTrustedClientIp } from '@/lib/redis/public-abuse-guard';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
  retry: { retries: 0 },
  signal: () => AbortSignal.timeout(3000),
});

const WINDOW_SECONDS = 60;
const MAX_REQUESTS = 10;

export function getClientIp(request: NextRequest): string {
  return getTrustedClientIp(request.headers);
}

export async function checkRateLimit(
  identifier: string,
  endpoint: string,
  options: { failureMode: 'open' | 'closed' }
): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
  const windowKey = Math.floor(Date.now() / 1000 / WINDOW_SECONDS);
  const key = `ratelimit:${endpoint}:${identifier}:${windowKey}`;
  const resetAt = (windowKey + 1) * WINDOW_SECONDS;

  try {
    const count = await redis.incr(key);

    // Set expiry only on the first increment
    if (count === 1) {
      await redis.expire(key, WINDOW_SECONDS);
    }

    const remaining = Math.max(0, MAX_REQUESTS - count);

    return {
      allowed: count <= MAX_REQUESTS,
      remaining,
      resetAt,
    };
  } catch (err) {
    const allowed = options.failureMode === 'open';
    console.warn(
      `[rate-limit] Redis unavailable for ${endpoint}:${identifier}; failure mode=${options.failureMode}:`,
      err instanceof Error ? err.message : err
    );
    return {
      allowed,
      remaining: allowed ? MAX_REQUESTS : 0,
      resetAt,
    };
  }
}
