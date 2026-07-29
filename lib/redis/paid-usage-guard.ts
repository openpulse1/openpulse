import { Redis } from '@upstash/redis';
import { randomUUID } from 'node:crypto';

/**
 * Fail-closed usage guard for paid-provider (LLM) requests.
 *
 * This is deliberately NOT the ingestion limiter in lib/redis/rate-limit.ts.
 * That one fails OPEN because a Redis outage must not stop ingestion. This one
 * fails CLOSED: every request it admits costs real money at Gemini/Groq/
 * OpenRouter, so "we cannot tell how much you have spent" must mean "no".
 *
 * All limits are keyed on server-derived identity only — the Clerk user id and
 * the database client id resolved by getCurrentClientOrThrow. Never an IP
 * address and never anything supplied in the request body or headers.
 */

/** Lease lifetime. Must exceed the routes' maxDuration (300s) so a request that
 *  runs to the platform timeout still holds its slot for its whole life. */
export const PAID_USAGE_LEASE_TTL_SECONDS = 330;

const MINUTE_KEY_TTL_SECONDS = 120;
const MAX_RETRY_AFTER_SECONDS = 86_400;

export type PaidUsagePlanLimits = {
  userPerMinute: number;
  clientPerMinute: number;
  userPerDay: number;
  clientPerDay: number;
  userConcurrency: number;
  clientConcurrency: number;
};

export const DEFAULT_PLAN_LIMITS: PaidUsagePlanLimits = {
  userPerMinute: 6,
  clientPerMinute: 12,
  userPerDay: 100,
  clientPerDay: 500,
  userConcurrency: 1,
  clientConcurrency: 2,
};

const TIER1_LIMITS: PaidUsagePlanLimits = {
  userPerMinute: 12,
  clientPerMinute: 30,
  userPerDay: 500,
  clientPerDay: 2_500,
  userConcurrency: 2,
  clientConcurrency: 5,
};

const TIER2_LIMITS: PaidUsagePlanLimits = {
  userPerMinute: 20,
  clientPerMinute: 60,
  userPerDay: 2_000,
  clientPerDay: 10_000,
  userConcurrency: 5,
  clientConcurrency: 15,
};

const TIER3_LIMITS: PaidUsagePlanLimits = {
  userPerMinute: 60,
  clientPerMinute: 180,
  userPerDay: 25_000,
  clientPerDay: 100_000,
  userConcurrency: 10,
  clientConcurrency: 30,
};

/** Deliberately high so internal testers and Enterprise "Unlimited" positioning
 *  are unaffected in practice, while a runaway loop is still bounded. */
const INTERNAL_LIMITS: PaidUsagePlanLimits = {
  userPerMinute: 120,
  clientPerMinute: 300,
  userPerDay: 100_000,
  clientPerDay: 500_000,
  userConcurrency: 20,
  clientConcurrency: 50,
};

const PLAN_LIMITS: Readonly<Record<string, PaidUsagePlanLimits>> = {
  tier1: TIER1_LIMITS,
  monitor: TIER1_LIMITS,
  starter: TIER1_LIMITS,

  tier2: TIER2_LIMITS,
  pro: TIER2_LIMITS,
  professional: TIER2_LIMITS,

  tier3: TIER3_LIMITS,
  enterprise: TIER3_LIMITS,

  trial: INTERNAL_LIMITS,
  internal: INTERNAL_LIMITS,
  tester: INTERNAL_LIMITS,
  test: INTERNAL_LIMITS,
  demo: INTERNAL_LIMITS,
};

/** Unknown, null and empty plans fall back to the most restrictive tier. */
export function limitsForPlan(plan: string | null | undefined): PaidUsagePlanLimits {
  if (typeof plan !== 'string') return DEFAULT_PLAN_LIMITS;
  return PLAN_LIMITS[plan.trim().toLowerCase()] ?? DEFAULT_PLAN_LIMITS;
}

export type PaidUsageScope =
  | 'user_minute'
  | 'client_minute'
  | 'user_day'
  | 'client_day'
  | 'user_concurrency'
  | 'client_concurrency';

export type PaidUsageAcquireResult =
  | { ok: true; token: string }
  | { ok: false; status: 429; error: 'RATE_LIMITED'; retryAfterSeconds: number; scope: PaidUsageScope }
  | { ok: false; status: 503; error: 'USAGE_GUARD_UNAVAILABLE' };

/**
 * Single atomic admission decision.
 *
 * Every limit is checked BEFORE any counter moves, so a request rejected on its
 * daily cap does not silently burn a minute slot. Expired concurrency leases are
 * purged first, so a crashed or timed-out request cannot hold a slot forever.
 */
const ACQUIRE_SCRIPT = `
local now_ms          = tonumber(ARGV[1])
local token           = ARGV[2]
local lease_ttl_ms    = tonumber(ARGV[3])
local minute_ttl      = tonumber(ARGV[4])
local day_ttl         = tonumber(ARGV[5])
local user_min_limit  = tonumber(ARGV[6])
local cli_min_limit   = tonumber(ARGV[7])
local user_day_limit  = tonumber(ARGV[8])
local cli_day_limit   = tonumber(ARGV[9])
local user_con_limit  = tonumber(ARGV[10])
local cli_con_limit   = tonumber(ARGV[11])
local minute_reset    = tonumber(ARGV[12])
local day_reset       = tonumber(ARGV[13])

redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now_ms)
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now_ms)

local user_min = tonumber(redis.call('GET', KEYS[1]) or '0')
local cli_min  = tonumber(redis.call('GET', KEYS[2]) or '0')
local user_day = tonumber(redis.call('GET', KEYS[3]) or '0')
local cli_day  = tonumber(redis.call('GET', KEYS[4]) or '0')

if user_min + 1 > user_min_limit then return {0, 'user_minute', minute_reset} end
if cli_min  + 1 > cli_min_limit  then return {0, 'client_minute', minute_reset} end
if user_day + 1 > user_day_limit then return {0, 'user_day', day_reset} end
if cli_day  + 1 > cli_day_limit  then return {0, 'client_day', day_reset} end

local function soonest_release(key)
  local entry = redis.call('ZRANGEBYSCORE', key, '-inf', '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
  if entry[2] == nil then return 1 end
  local remaining_ms = tonumber(entry[2]) - now_ms
  if remaining_ms < 1000 then return 1 end
  return math.ceil(remaining_ms / 1000)
end

if redis.call('ZCARD', KEYS[5]) + 1 > user_con_limit then
  return {0, 'user_concurrency', soonest_release(KEYS[5])}
end
if redis.call('ZCARD', KEYS[6]) + 1 > cli_con_limit then
  return {0, 'client_concurrency', soonest_release(KEYS[6])}
end

if redis.call('INCR', KEYS[1]) == 1 then redis.call('EXPIRE', KEYS[1], minute_ttl) end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], minute_ttl) end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], day_ttl) end
if redis.call('INCR', KEYS[4]) == 1 then redis.call('EXPIRE', KEYS[4], day_ttl) end

local expires_at = now_ms + lease_ttl_ms
redis.call('ZADD', KEYS[5], expires_at, token)
redis.call('ZADD', KEYS[6], expires_at, token)
redis.call('PEXPIRE', KEYS[5], lease_ttl_ms + 60000)
redis.call('PEXPIRE', KEYS[6], lease_ttl_ms + 60000)

return {1, 'ok', 0}
`;

/** ZREM removes only this exact member, so a caller can never release another
 *  request's lease even if it replays a stale token. */
const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1
`;

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function secondsToNextMinute(nowMs: number): number {
  const boundary = (Math.floor(nowMs / 60_000) + 1) * 60_000;
  return Math.max(1, Math.ceil((boundary - nowMs) / 1000));
}

function secondsToNextUtcDay(nowMs: number): number {
  const now = new Date(nowMs);
  const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((boundary - nowMs) / 1000));
}

function clampRetryAfter(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(Math.ceil(value), MAX_RETRY_AFTER_SECONDS);
}

function buildKeys(userId: string, clientId: string, nowMs: number): string[] {
  const minuteWindow = Math.floor(nowMs / 60_000);
  const dayWindow = utcDayKey(nowMs);
  return [
    `paidusage:m:u:${userId}:${minuteWindow}`,
    `paidusage:m:c:${clientId}:${minuteWindow}`,
    `paidusage:d:u:${userId}:${dayWindow}`,
    `paidusage:d:c:${clientId}:${dayWindow}`,
    `paidusage:cc:u:${userId}`,
    `paidusage:cc:c:${clientId}`,
  ];
}

/**
 * A misconfigured guard is a security failure, not a degraded feature, so a
 * missing URL/token is treated exactly like an outage.
 */
function createRedis(): Redis {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error('UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not configured');
  }
  return new Redis({ url, token });
}

function describeError(err: unknown): string | undefined {
  if (err === undefined) return undefined;
  if (err instanceof Error) return err.message;
  return String(err);
}

function unavailable(reason: string, err?: unknown): PaidUsageAcquireResult {
  console.error('[paid-usage-guard] failing closed', { reason, message: describeError(err) });
  return { ok: false, status: 503, error: 'USAGE_GUARD_UNAVAILABLE' };
}

const VALID_SCOPES = new Set<string>([
  'user_minute',
  'client_minute',
  'user_day',
  'client_day',
  'user_concurrency',
  'client_concurrency',
]);

export async function acquirePaidUsage(params: {
  userId: string;
  clientId: string;
  plan: string | null | undefined;
  now?: number;
}): Promise<PaidUsageAcquireResult> {
  const { userId, clientId, plan } = params;

  if (!userId || !clientId) {
    return unavailable('missing server-derived identity');
  }

  const nowMs = params.now ?? Date.now();
  const limits = limitsForPlan(plan);
  const token = randomUUID();

  let redis: Redis;
  try {
    redis = createRedis();
  } catch (err) {
    return unavailable('redis not configured', err);
  }

  let raw: unknown;
  try {
    raw = await redis.eval(
      ACQUIRE_SCRIPT,
      buildKeys(userId, clientId, nowMs),
      [
        String(nowMs),
        token,
        String(PAID_USAGE_LEASE_TTL_SECONDS * 1000),
        String(MINUTE_KEY_TTL_SECONDS),
        String(secondsToNextUtcDay(nowMs) + 60),
        String(limits.userPerMinute),
        String(limits.clientPerMinute),
        String(limits.userPerDay),
        String(limits.clientPerDay),
        String(limits.userConcurrency),
        String(limits.clientConcurrency),
        String(secondsToNextMinute(nowMs)),
        String(secondsToNextUtcDay(nowMs)),
      ]
    );
  } catch (err) {
    return unavailable('redis eval failed', err);
  }

  // The script's contract is a three-element tuple and nothing else. Anything
  // wider, narrower, or differently typed means we are not talking to the
  // script we think we are, which is not a situation in which to authorise
  // spend. Note the strict `typeof` tests: without them `true`, `"1"` and
  // similar values would coerce into an allow decision.
  if (!Array.isArray(raw) || raw.length !== 3) {
    return unavailable(`unexpected script result: ${JSON.stringify(raw)}`);
  }

  const [flag, scope, retryAfter] = raw as unknown[];

  if (typeof flag === 'number' && flag === 1) {
    // A success is valid only as exactly [1, 'ok', 0].
    if (scope === 'ok' && typeof retryAfter === 'number' && retryAfter === 0) {
      return { ok: true, token };
    }
    return unavailable(`malformed success result: ${JSON.stringify(raw)}`);
  }

  if (
    typeof flag === 'number' &&
    flag === 0 &&
    typeof scope === 'string' &&
    VALID_SCOPES.has(scope)
  ) {
    return {
      ok: false,
      status: 429,
      error: 'RATE_LIMITED',
      retryAfterSeconds: clampRetryAfter(Number(retryAfter)),
      scope: scope as PaidUsageScope,
    };
  }

  return unavailable(`unexpected script result: ${JSON.stringify(raw)}`);
}

/**
 * Best-effort release. A failure here is not fatal: the lease carries its own
 * expiry, so the worst case is one slot held for PAID_USAGE_LEASE_TTL_SECONDS
 * instead of being freed immediately. Never throws, so it is safe in `finally`.
 */
export async function releasePaidUsage(params: {
  userId: string;
  clientId: string;
  token: string;
  now?: number;
}): Promise<void> {
  const { userId, clientId, token } = params;
  if (!userId || !clientId || !token) return;

  const nowMs = params.now ?? Date.now();
  const keys = buildKeys(userId, clientId, nowMs);

  try {
    const redis = createRedis();
    await redis.eval(RELEASE_SCRIPT, [keys[4], keys[5]], [token]);
  } catch (err) {
    console.error('[paid-usage-guard] lease release failed; relying on lease expiry', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
