# API Security Skill

**Purpose:** How every OpenPulse API route must be protected — the two auth models, key boundaries, and what must never leak.

## When to apply
- Creating or modifying any route under `app/api/`
- Changing `middleware.ts`
- Reviewing anything that touches `SUPABASE_SERVICE_ROLE_KEY` or `CRON_SECRET`

## The two auth models — pick exactly one per route

### 1. Pipeline/cron routes → `verifyCronSecret`
`lib/auth/cron.ts`. Accepts both header formats, compared with `timingSafeEqual`:
- Vercel cron: `Authorization: Bearer <CRON_SECRET>`
- Manual/curl: `x-cron-secret: <CRON_SECRET>`

```typescript
import { verifyCronSecret } from '@/lib/auth/cron';

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // ...
}
```
Used by ingestion, classify, sentiment, narrative, backfill, briefs, and admin routes.

### 2. Client-facing routes → `getCurrentClientOrThrow`
`lib/auth/get-client.ts`. Resolves the Clerk session (`auth()`), looks up `clients` by
`clerk_user_id`, and enforces approval state (`status` of `approved`/`active`; `pending`
→ 403 `PENDING_APPROVAL`; no row → 403 `ONBOARDING_REQUIRED`; falls back to `is_active`
when the `status` column is absent). Throws typed `AuthError`; pair with `handleAuthError`:

```typescript
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';

let client: CurrentClient;
try {
  client = await getCurrentClientOrThrow();
} catch (err) {
  return handleAuthError(err);
}
```
Used by `app/api/dashboard/*` and `app/api/agent/*`.

## middleware.ts — read this before adding any route
`clerkMiddleware` protects everything EXCEPT the `isPublicRoute` matchers, which include
broad prefixes: `/api/ingest(.*)`, `/api/classify(.*)`, `/api/sentiment(.*)`,
`/api/narrative(.*)`, `/api/backfill(.*)`, `/api/briefs(.*)`, `/api/admin(.*)`,
`/api/agent(.*)`, `/api/knowledge(.*)`, `/api/status(.*)`, `/api/access-requests(.*)`,
`/api/alerts/evaluate(.*)`, `/api/dashboard/status(.*)`.

**"Public" here means Clerk does not run — not that the route is open.** Every route
under those prefixes must self-protect with `verifyCronSecret` (or, for `/api/agent/*`,
`getCurrentClientOrThrow`, which calls Clerk itself). A new route under a public prefix
with neither check is an unauthenticated production endpoint.

## Service role vs anon key boundary
- `createServiceClient()` (`lib/supabase/server.ts`) uses `SUPABASE_SERVICE_ROLE_KEY`
  and **bypasses RLS**. Server routes and lib code only. Never import into a client
  component; never prefix the key with `NEXT_PUBLIC_`.
- The anon key (`lib/supabase/client.ts`) is for browser reads and is constrained by the
  RLS policies in `supabase/migrations/20260308100000_add_rls_policies.sql`
  (`public_read_*` on entities/articles/sentiment_scores etc.).
- Every new table ships with RLS enabled + service-role policy (see supabase-migrations.md).

## Response hygiene
- Never echo secrets, env var values, or full provider error objects. Return short codes
  (`'Unauthorized'`, `AuthError` messages like `PENDING_APPROVAL`); log details server-side.
- The agent has hard rules against exposing infrastructure state (pipeline, circuit
  breakers, feed status) — keep new agent-adjacent routes consistent with that.
- Pinned-article metadata is allowlisted (`getSafePinnedMetadata` in
  `lib/ai/agent-context.ts`) — copy that pattern when exposing `metadata` JSONB.

## Common mistakes
- New route under `/api/admin/...` without `verifyCronSecret` because "middleware handles
  it" — it explicitly does not.
- Comparing secrets with `===` (timing leak) — reuse `verifyCronSecret`.
- Using the service client in code that also runs client-side.
- Returning `err.message` from a caught Supabase/provider error straight to the caller.
- Forgetting `handleAuthError` and letting `AuthError` become a 500.
