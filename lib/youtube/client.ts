import { Redis } from '@upstash/redis';

const BASE_URL = 'https://www.googleapis.com/youtube/v3';
const HANDLE_CACHE_TTL = 7 * 24 * 60 * 60; // 7 days

export async function youtubeGet(
  endpoint: string,
  params: Record<string, string>,
  deadline = Date.now() + 15_000
): Promise<unknown> {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new Error('YOUTUBE_API_KEY not set');

  const url = new URL(`${BASE_URL}/${endpoint}`);
  url.searchParams.set('key', apiKey);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(Math.max(0, Math.min(15000, deadline - Date.now()))),
  });

  if (!response.ok) {
    const body = await response.text();
    let parsed: { error?: { code?: number; errors?: Array<{ reason?: string }> } } = {};
    try { parsed = JSON.parse(body); } catch { /* not JSON */ }

    if (
      parsed.error?.code === 403 &&
      parsed.error?.errors?.[0]?.reason === 'quotaExceeded'
    ) {
      throw new Error('QUOTA_EXCEEDED');
    }

    throw new Error(`YOUTUBE_HTTP_${response.status}`);
  }

  return response.json();
}

export async function resolveHandle(handle: string, deadline = Date.now() + 20_000): Promise<string | null> {
  const cleanHandle = handle.replace(/^@/, '');

  // Check Redis cache
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
      retry: { retries: 0 },
      signal: () => AbortSignal.timeout(Math.max(0, Math.min(3000, deadline - Date.now()))),
    });
    const cached = await redis.get<string>(`youtube:handle:${cleanHandle}`);
    if (cached) return cached;
  } catch {
    // Cache miss or unavailable
  }

  try {
    const data = await youtubeGet('channels', {
      part: 'id',
      forHandle: cleanHandle,
    }, deadline) as { items?: Array<{ id: string }> };

    const channelId = data.items?.[0]?.id ?? null;

    if (channelId) {
      try {
        const redis = new Redis({
          url: process.env.UPSTASH_REDIS_REST_URL!,
          token: process.env.UPSTASH_REDIS_REST_TOKEN!,
      retry: { retries: 0 },
      signal: () => AbortSignal.timeout(Math.max(0, Math.min(3000, deadline - Date.now()))),
        });
        await redis.set(`youtube:handle:${cleanHandle}`, channelId, { ex: HANDLE_CACHE_TTL });
      } catch {
        // Non-fatal
      }
    }

    return channelId;
  } catch (err) {
    if (err instanceof Error && err.message === 'QUOTA_EXCEEDED') {
      throw err;
    }
    console.error(`[youtube] Failed to resolve handle ${handle}:`, err instanceof Error ? err.message : err);
    return null;
  }
}
