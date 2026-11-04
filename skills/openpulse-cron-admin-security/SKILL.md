---
name: openpulse-cron-admin-security
description: Audit or repair authorization for OpenPulse cron, ingestion, backfill, classification, alerts, admin and privileged knowledge routes, and the Azure scheduler that calls them. Use for CRON_SECRET and job boundaries — not as permission to invoke jobs or change schedules.
---

# Privileged Job Boundaries

## How jobs are called today
- The Azure scheduler (`func-openpulse-scheduler-prod`, `azure/scheduler/src/lib/invoke-route.ts`)
  calls backend routes with the cron secret; a missing secret fails with
  `CONFIG_MISSING_CRON_SECRET`. The secret lives in Key Vault, referenced from app settings.
- Routes verify it with `verifyCronSecret(authorization, cronHeader)` in `lib/auth/cron.ts`
  (Bearer or `x-cron-secret`, constant-time comparison).
- `lib/auth/route-access.ts` classifies every route as `public`, `self-guarded` or `clerk`;
  unknown paths default to `clerk` (middleware runs `auth.protect()`). A `self-guarded`
  route must authenticate every exported method itself — tests assert this.

## Rules
- Never expose the cron secret, never create `NEXT_PUBLIC_CRON_SECRET`, never put it in a
  browser to make a button work. Cron credentials and interactive admin rights are different.
- Missing configuration, missing/malformed header and wrong token all fail closed before
  any database access, provider call or side effect.
- Confirm each handler calls the verifier before effects; the helper existing proves nothing.
- Interactive routes derive tenant, approved membership and role on the server; signed-in
  is not administrator.
- Keep credentials out of URLs, logs and error bodies. Preserve methods, idempotency,
  retry bounds and schedules unless they are in scope.

Test denials with zero-effect assertions and the valid path with mocks. Never invoke live
jobs to test auth. Pair with openpulse-p0-security for tenant boundaries. Secret rotation,
schedule and permission changes need applicable approval (openpulse-azure-ops).
