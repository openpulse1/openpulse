import { createHmac, timingSafeEqual } from 'node:crypto';
import { Redis } from '@upstash/redis';

type HeaderReader = {
  get(name: string): string | null;
};

export type PublicLimitScope = 'ip_hour' | 'email_day' | 'ip_minute';

export type PublicLimitResult =
  | { ok: true }
  | {
      ok: false;
      status: 429;
      error: 'RATE_LIMITED';
      scope: PublicLimitScope;
      retryAfterSeconds: number;
    }
  | { ok: false; status: 503; error: 'ABUSE_GUARD_UNAVAILABLE' };

const ACCESS_IP_PER_HOUR = 5;
const ACCESS_EMAIL_PER_DAY = 2;
const STATUS_IP_PER_MINUTE = 60;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const LIMIT_SCRIPT = `
local rule_count = #KEYS

for i = 1, rule_count do
  local limit = tonumber(ARGV[(i - 1) * 3 + 1])
  local retry_after = tonumber(ARGV[(i - 1) * 3 + 3])
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  if count + 1 > limit then
    return {0, ARGV[rule_count * 3 + i], retry_after}
  end
end

for i = 1, rule_count do
  local ttl = tonumber(ARGV[(i - 1) * 3 + 2])
  if redis.call('INCR', KEYS[i]) == 1 then
    redis.call('EXPIRE', KEYS[i], ttl)
  end
end

return {1, 'ok', 0}
`;

function firstHeaderAddress(value: string | null): string | null {
  const first = value?.split(',')[0]?.trim();
  if (!first || first.length > 128) return null;
  return first;
}

/**
 * Vercel overwrites these headers before invoking a production function. In
 * local development there is no trusted platform hop, so fallback headers are
 * accepted only outside Vercel and are never used as an authorization signal.
 */
export function getTrustedClientIp(headers: HeaderReader): string {
  if (process.env.OPENPULSE_AZURE_BACKEND === 'true') {
    const expected = process.env.OPENPULSE_PROXY_SECRET;
    const received = headers.get('x-openpulse-proxy-secret');
    if (!expected || !received || received.length > 256 || received.length !== expected.length) return 'unknown';
    const actualBytes = Buffer.from(received);
    const expectedBytes = Buffer.from(expected);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) return 'unknown';
    return firstHeaderAddress(headers.get('x-openpulse-client-ip')) ?? 'unknown';
  }
  const vercelIp = firstHeaderAddress(headers.get('x-vercel-forwarded-for'));
  if (vercelIp) return vercelIp;

  if (process.env.VERCEL === '1') return 'unknown';

  return (
    firstHeaderAddress(headers.get('x-forwarded-for')) ??
    firstHeaderAddress(headers.get('x-real-ip')) ??
    'unknown'
  );
}

function requireGuardSecret(): string {
  const secret = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!secret) throw new Error('Public abuse guard secret is not configured');
  return secret;
}

function hashIdentifier(kind: 'ip' | 'email', value: string): string {
  return createHmac('sha256', requireGuardSecret())
    .update(`${kind}\0${value}`)
    .digest('hex');
}

function createRedis(): Redis {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Public abuse guard storage is not configured');
  return new Redis({ url, token, retry: { retries: 0 }, signal: () => AbortSignal.timeout(3000) });
}

function secondsToBoundary(nowMs: number, windowMs: number): number {
  const boundary = (Math.floor(nowMs / windowMs) + 1) * windowMs;
  return Math.max(1, Math.ceil((boundary - nowMs) / 1000));
}

function clampRetryAfter(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) return 1;
  return Math.min(Math.ceil(numeric), MAX_RETRY_AFTER_SECONDS);
}

function unavailable(reason: string, cause?: unknown): PublicLimitResult {
  console.error('[public-abuse-guard] failing closed', {
    reason,
    error_name: cause instanceof Error ? cause.name : typeof cause,
  });
  return { ok: false, status: 503, error: 'ABUSE_GUARD_UNAVAILABLE' };
}

type Rule = {
  key: string;
  limit: number;
  ttlSeconds: number;
  retryAfterSeconds: number;
  scope: PublicLimitScope;
};

async function evaluate(rules: Rule[]): Promise<PublicLimitResult> {
  let redis: Redis;
  try {
    redis = createRedis();
  } catch (cause) {
    return unavailable('storage not configured', cause);
  }

  const args = [
    ...rules.flatMap((rule) => [
      String(rule.limit),
      String(rule.ttlSeconds),
      String(rule.retryAfterSeconds),
    ]),
    ...rules.map((rule) => rule.scope),
  ];

  let raw: unknown;
  try {
    raw = await redis.eval(LIMIT_SCRIPT, rules.map((rule) => rule.key), args);
  } catch (cause) {
    return unavailable('storage evaluation failed', cause);
  }

  if (!Array.isArray(raw) || raw.length !== 3) {
    return unavailable('unexpected storage response');
  }

  const [flag, scope, retryAfter] = raw;
  if (flag === 1 && scope === 'ok' && retryAfter === 0) return { ok: true };

  const validScopes = new Set(rules.map((rule) => rule.scope));
  if (flag === 0 && typeof scope === 'string' && validScopes.has(scope as PublicLimitScope)) {
    return {
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      scope: scope as PublicLimitScope,
      retryAfterSeconds: clampRetryAfter(retryAfter),
    };
  }

  return unavailable('malformed storage response');
}

export async function checkAccessRequestAbuse(params: {
  ip: string;
  normalizedEmail: string;
  now?: number;
}): Promise<PublicLimitResult> {
  const now = params.now ?? Date.now();
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  const hourWindow = Math.floor(now / hourMs);
  const dayWindow = new Date(now).toISOString().slice(0, 10);
  const hourRetry = secondsToBoundary(now, hourMs);
  const dayRetry = secondsToBoundary(now, dayMs);

  try {
    const ipHash = hashIdentifier('ip', params.ip);
    const emailHash = hashIdentifier('email', params.normalizedEmail);
    return evaluate([
      {
        key: `publiclimit:access:ip:${ipHash}:${hourWindow}`,
        limit: ACCESS_IP_PER_HOUR,
        ttlSeconds: hourRetry + 60,
        retryAfterSeconds: hourRetry,
        scope: 'ip_hour',
      },
      {
        key: `publiclimit:access:email:${emailHash}:${dayWindow}`,
        limit: ACCESS_EMAIL_PER_DAY,
        ttlSeconds: dayRetry + 60,
        retryAfterSeconds: dayRetry,
        scope: 'email_day',
      },
    ]);
  } catch (cause) {
    return unavailable('identifier hashing failed', cause);
  }
}

export async function checkStatusAbuse(params: {
  ip: string;
  now?: number;
}): Promise<PublicLimitResult> {
  const now = params.now ?? Date.now();
  const minuteMs = 60 * 1000;
  const minuteWindow = Math.floor(now / minuteMs);
  const retryAfter = secondsToBoundary(now, minuteMs);

  try {
    const ipHash = hashIdentifier('ip', params.ip);
    return evaluate([
      {
        key: `publiclimit:status:ip:${ipHash}:${minuteWindow}`,
        limit: STATUS_IP_PER_MINUTE,
        ttlSeconds: retryAfter + 60,
        retryAfterSeconds: retryAfter,
        scope: 'ip_minute',
      },
    ]);
  } catch (cause) {
    return unavailable('identifier hashing failed', cause);
  }
}
