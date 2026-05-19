# Security Sprint P0 — Before Demo Access

This sprint exists to make OpenPulse safe enough for reviewer or tester access.

## Goal

Establish a reliable tenant boundary.

## Required outcomes

1. Auth failures fail closed.
2. `client_id` is never trusted from the browser.
3. Current client context is derived server-side from the authenticated Clerk user.
4. Shared `TEST_CLIENT_ID` fallback is removed.
5. `CRON_SECRET` validation fails closed when unset.
6. `NEXT_PUBLIC_CRON_SECRET` is removed.
7. New users do not automatically get enterprise-level access.
8. Onboarding state is explicit.

## Correct onboarding model

Request access creates a pending record.

Lunga approves manually.

A Clerk invite is sent.

The user accepts.

The app resolves the approved client server-side.

Dashboard access is granted only after approval.

A new or unknown user should see an onboarding-required state. They should not inherit a shared test client and they should not receive enterprise defaults.

## Before tester onboarding

After P0, the next work is:

- rate limiting on agent and search routes,
- PostgREST injection fix,
- SSRF guard for alert webhooks,
- removal of diagnostic production endpoints,
- dashboard status route behind auth,
- ownership checks for briefs.

## Before paying customers

The next maturity layer is:

- RLS enforcement on user-facing routes,
- service-role restriction to admin/cron contexts,
- replacement of fragile PDF parsing,
- per-entity sentiment scoring,
- auth boundary tests,
- tenant isolation tests.

## Principle

Security is not a later feature. In OpenPulse, tenant isolation is part of the product.
