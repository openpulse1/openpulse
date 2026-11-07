---
name: openpulse-security-audit
description: Run OpenPulse's recurring read-only security audit (monthly and before each production release) across application code, database permissions, Azure, Vercel, AWS and dependencies, using openpulse-p0-security and openpulse-cron-admin-security plus a fixed checklist. Produces a severity-rated report; never fixes, never changes live systems.
---

# Recurring security audit

Load `openpulse-p0-security` and `openpulse-cron-admin-security` first: their rules are
part of this audit. This skill adds the checklist, the read-only boundary and the report.

## Boundary (non-negotiable)
- Read-only. No fixes, no commits, no pushes, no deploys, no setting, permission, firewall,
  secret or schedule changes, no job invocations. Findings only.
- Work in a fresh clone or worktree, never in `/home/lunga/openpulse` (its staged diff and
  stashes are protected).
- Database: catalog only. Run `~/openpulse-evidence/ops-20261106/db-permissions-report.sh`
  (read-only session, no table rows). Never select from client tables (`clients`,
  `client_*`, `agent_*`, `access_requests`, `alerts`, `alert_events`), query logs or
  `pg_stat_statements` text. Never print secrets: compare by sha256, list names only.
- Live HTTP probes: unauthenticated `HEAD`/`GET` with `limit=0`/`limit=1` only, against
  OpenPulse's own hosts, at most 30 requests in total, each recorded. No load,
  fuzzing, brute force, or third-party targets.
- Paid calls (models, rerank, embeddings): none.

## Checklist
1. **Database permissions** (report sections 1-13): RLS on every table in exposed schemas;
   grants to `anon`/`authenticated`/PUBLIC and whether each is intended; `service_role`
   breadth (TRUNCATE/DELETE on client tables); SECURITY DEFINER functions and search_path;
   views running with owner rights; default privileges; login roles with BYPASSRLS or
   CREATEROLE (`openpulse_breakglass`, backup identity) and whether they should be NOLOGIN;
   duplicate or always-true policies.
2. **Network exposure**: Postgres public access and every firewall rule (name, address,
   age; stale workstation addresses); Data API and backend access restrictions; HTTPS-only,
   minimum TLS, FTP/basic-auth publishing off; storage public access; Key Vault network
   and RBAC.
3. **Keys reaching the browser**: every `NEXT_PUBLIC_*` (Vercel names only) and whether a
   browser key opens anything (e.g. an anon key accepted by the Data API proxy, and which
   tables it can then read).
4. **Application (OWASP Top 10)**: per route, auth → tenant → membership → role before any
   read, model call or write (`lib/auth/route-access.ts` classes); client_id/document/
   session spoofing; injection through Data API filters, RPC arguments, raw SQL and shell
   calls in scripts; SSRF in capture/fetch code (private address, redirect and scheme
   checks); error bodies and logs leaking internals or credentials.
5. **Jobs and admin**: cron secret verification before effects on every self-guarded
   route; scheduler auth; admin routes require role, not just sign-in.
6. **PULSE-specific**: instructions hidden in ingested articles/documents (prompt
   injection) reaching tools, other tenants' data or system prompts; answer citations
   limited to the tenant's allowed sources.
7. **Headers and limits**: CSP, HSTS, frame, referrer and content-type headers on Vercel
   and the backend; rate limiting on public and auth-adjacent routes.
8. **Secrets hygiene**: secret patterns in tracked files and git history (names and
   file:line only, never values); `.env*` tracked or not; secrets passed on command lines.
9. **Dependencies**: `npm audit --omit=dev` and full; outdated majors with known CVEs;
   lockfile integrity; container base images in `azure/`.
10. **Identity providers**: Clerk sign-up/invitation mode, session lifetime, MFA for the
    founder's Azure, AWS, GitHub, Vercel and Clerk accounts (ask; do not inspect accounts).
11. **POPIA**: personal data in public-readable tables (e.g. `social_posts`), retention,
    identity numbers anywhere in outputs or logs.
12. **Backups**: backup identity scope, S3 bucket policy and object lock, restore test
    recency.

## Report
`~/openpulse-evidence/security-audit-YYYYMMDD/REPORT.md` plus raw outputs and
`SHA256SUMS`. One entry per finding: ID, severity (Critical, High, Medium, Low, Info),
title, evidence (file:line or command and output excerpt without secrets), whether it is
**verified live** or **static only**, exploit precondition, impact, recommended fix,
and which approval the fix needs. End with what was not checked and why. Compare with the
previous audit's IDs: fixed, still open, new.
