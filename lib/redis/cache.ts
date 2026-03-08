import { Redis } from '@upstash/redis';
import type { SentimentResult } from '@/types';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const TTL_SECONDS = 86400; // 24 hours

function sentimentKey(urlHash: string): string {
  return `sentiment:${urlHash}`;
}

export async function getCachedSentiment(urlHash: string): Promise<SentimentResult | null> {
  const cached = await redis.get<SentimentResult>(sentimentKey(urlHash));
  return cached ?? null;
}

export async function setCachedSentiment(urlHash: string, result: SentimentResult): Promise<void> {
  await redis.set(sentimentKey(urlHash), result, { ex: TTL_SECONDS });
}
