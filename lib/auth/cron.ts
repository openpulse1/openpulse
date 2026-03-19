import { timingSafeEqual } from 'crypto';

/**
 * Timing-safe comparison of the cron secret against the env var.
 * Accepts both:
 *   - Vercel cron: Authorization: Bearer <CRON_SECRET>
 *   - Manual/curl:  x-cron-secret: <CRON_SECRET>
 */
export function verifyCronSecret(authorization: string | null, cronHeader: string | null): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;

  // Prefer Authorization: Bearer <token> (Vercel cron format)
  let token = cronHeader;
  if (authorization?.startsWith('Bearer ')) {
    token = authorization.slice(7);
  }

  if (!token) return false;
  if (token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}
