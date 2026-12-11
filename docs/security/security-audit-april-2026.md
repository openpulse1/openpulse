# Security Audit — April 2026

This file records the consolidated security findings from the April 2026 review.

The important conclusion is simple: OpenPulse needs a reliable tenant boundary before demos, testers, or paying customers.

## Root problem

The application had multiple paths where tenant identity could be confused or bypassed:

- auth failures could fail open,
- `client_id` could be supplied from the browser,
- missing client rows could fall back to a shared test tenant,
- powerful API routes depended too much on per-route checks,
- service-role Supabase usage bypassed RLS in user-facing paths.

These are not cosmetic issues. They affect whether one user can access another user's intelligence state.

## Critical findings

### C1 — Auth fail-open in agent chat

If auth failed, the route could continue as authorized.

Required direction: auth failures must deny access. No exceptions.

### C2 — Cross-tenant access through body-supplied `client_id`

The browser must never choose the tenant. The server must resolve tenant identity from Clerk user identity.

Required direction: derive the current client server-side.

### C3 — Shared test-client fallback

Any user without a valid client row could be mapped to the same test UUID.

Required direction: remove fallback completely. Missing client state should produce onboarding-required or an explicit error.

### C4 — Knowledge upload fail-open when `CRON_SECRET` is unset

Secret validation must fail closed when the environment variable is missing.

Required direction: unset secret is a configuration error, not an empty valid secret.

## High findings

- Next.js version required upgrade.
- Middleware exposed too many powerful API routes.
- PostgREST filter interpolation needed sanitisation.
- Alert webhook delivery needed SSRF protections.
- `NEXT_PUBLIC_CRON_SECRET` pattern had to be removed.
- New users must not auto-receive enterprise-level access.

## Medium findings

- Service-role Supabase usage bypasses RLS.
- Agent and search routes need rate limiting.
- Dashboard status route should not expose operational telemetry publicly.
- Brief download routes need Clerk ownership checks.

## Low findings

- Diagnostic test endpoints must not exist in production.
- Outdated or ambiguous variable naming should be cleaned up.
- `pdf-parse` should eventually be replaced.
- RSS SSRF guard should resolve DNS and block private ranges.

## Security rule going forward

OpenPulse must fail closed.

No route should assume access when auth, tenant resolution, configuration, or ownership checks are uncertain.
