import { Redis } from '@upstash/redis';
import { NextRequest } from 'next/server';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const WINDOW_SECONDS = 60;
const MAX_REQUESTS = 10;

export function getClientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();

  const realIp = request.headers.get('x-real-ip');
  if (realIp) return realIp;

  return 'unknown';
}

export async function checkRateLimit(
  identifier: string,
  endpoint: string = 'default'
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
    // Fail open: rate limiting is a protection mechanism, not a correctness
    // requirement. A Redis outage must not take down every route that calls
    // this (see 2026-07-02 pipeline outage: WRONGPASS after token rotation
    // 500'd rss/classify/sentiment/bluesky for 9 days).
    console.warn(
      `[rate-limit] Redis unavailable for ${endpoint}:${identifier} — failing open:`,
      err instanceof Error ? err.message : err
    );
    return {
      allowed: true,
      remaining: MAX_REQUESTS,
      resetAt,
    };
  }
}
