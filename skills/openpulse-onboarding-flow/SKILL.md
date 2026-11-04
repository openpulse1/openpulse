---
name: openpulse-onboarding-flow
description: Implement or audit OpenPulse access requests, approval, Clerk invitations, tenant membership, preferences, skip-and-return setup and first-use flows. Pair with openpulse-ui-refresh only for explicitly requested visual changes.
---

# Onboarding and Access

Read docs/roadmap-reference.md's onboarding section, then current routes, membership
schema, guards and UI. Separate planned experience from implemented behavior.
Personalization never grants authorization.

- Trace request -> pending -> approval -> invitation/account -> approved membership
  -> dashboard. Unknown, pending and inactive users must not gain approved access.
- Resolve identity/tenant server-side; never use a shared fallback client. A role
  or organization selected in a form is not authority.
- Distinguish personal Analyst, Professional/Enterprise organization and API-only
  onboarding without silently changing registration policy.
- Enforce Owner, Administrator, Analyst and Viewer permissions server-side where
  implemented. Invitations need expiry, revocation, reissue, seat checks and audit.
- Allow skip-and-return and editable defaults. Collect role, use, parties, people,
  institutions, geography, policy and election interests progressively.
- Connect preferences to real watchlists, alert urgency, channels and entitled
  notifications. Do not present unavailable capabilities as working examples.
- Completion means a useful first result, not form submission. Record skipped
  steps separately; collect only necessary analytics.
- Retain keyboard access, mobile fit, loading/error/empty states and resumed setup.

Test signed-out, pending, approved, inactive, wrong-tenant, insufficient-role and
expired/revoked/duplicate invitation paths. Verify refresh/resume and preference
updates separately from access grants. Mock external writes for offline tests.
Use AGENTS.md checks/build for production changes. Live invitations, identity
settings and production writes need applicable authorization.
