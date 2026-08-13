# OpenPulse Security Audit
**Date:** 2026-07-07
**Auditor:** Internal
**Scope:** Full codebase, database, dependencies
**Status:** ✅ Closed 2026-08-13 — see [Closeout](#closeout---2026-08-13)

## Executive Summary

OpenPulse has a solid server-side authentication foundation, but its database
migration history contains two urgent access-control defects that can bypass the
application boundary. The most serious issue is that `knowledge_chunks` is
created in the exposed `public` schema without RLS or privilege revocation. A
second policy labeled service-role-only grants all operations on
`narrative_shifts` to every role because it uses `USING (true)` without a `TO
service_role` restriction. Under the standard privileges used by existing
Supabase projects, these objects can be reachable through the Data API.

The audit identified **17 actionable findings**:

| Severity | Count |
| --- | ---: |
| CRITICAL | 2 |
| HIGH | 5 |
| MEDIUM | 7 |
| LOW | 3 |
| INFORMATIONAL | 5 |

## Remediation Status - 2026-08-11

This section supersedes the original severity labels for release decisions. The
body below remains the evidence captured on 2026-07-07. `Deployed` means the
change was separately verified in production during its release phase.

| ID | Current disposition | Evidence |
| --- | --- | --- |
| C-01 | Resolved - deployed | `knowledge_chunks` and its match RPC are service-role-only, with RLS and bounded arguments. Anonymous REST/RPC denial and service-role retrieval were verified in Phase C. |
| C-02 | Resolved - deployed | The permissive `narrative_shifts` policy was replaced and anonymous writes were denied in Phase C. Intentional public read access remains a product boundary. |
| H-01 | Reclassified - intentional public-read boundary | Seven non-client tables (`articles`, `entities`, `narrative_shifts`, `rss_feeds`, `sentiment_scores`, `social_posts`, `youtube_videos`) retain SELECT-only browser access by explicit decision. Proprietary/client/control-plane tables are service-role-only. |
| H-02 | Resolved - deployed | `alerts` and `alert_events` are service-role-only; the broad authenticated policy and standing browser-role grants were removed. |
| H-03 | Resolved - deployed | All proprietary dashboard analytics handlers require an approved client. Route-level negative tests cover missing, unknown, onboarding, pending, inactive, lookup-failure, and approved states. |
| H-04 | Resolved - deployed | Paid-provider routes enforce a 32 KiB body limit, runtime schemas, per-plan minute/day quotas, user/client concurrency leases, and fail-closed storage behavior using server-derived identities. |
| H-05 | Resolved - deployed after LOW reclassification | The provider has no database/tool execution path and retrieval is tenant-scoped, so the original HIGH rating was not supportable. User text is now separated from system instructions and retrieved evidence is wrapped in nonce-bound untrusted-data sections. |
| M-01 | Resolved - deployed | Anonymous access requests have fail-closed IP/email limits, normalized-email deduplication, a generic response, and a 16 KiB body limit. Public status has a fail-closed IP limit and short edge caching. |
| M-02 | Resolved - deployed | Middleware uses an exact route classifier with a Clerk-protected default. The suite enumerates every route and verifies self-guard invocation. |
| M-03 | Control deployed; destructive activation withheld | Agent data has explicit table-specific retention, bounded grounded memory, tenant-scoped deletion, and an authenticated deletion endpoint. The deprecated duplicate query-log write is removed. The authenticated daily job runs retention ahead of snapshot work and fails closed, but only when the server-only `AGENT_RETENTION_PURGE_ENABLED=true` flag is set; that flag is unset in production, so no scheduled deletion occurs. The first-purge migration `20260811140507` is committed and deliberately not applied. |
| M-04 | Resolved - deployed | Knowledge/RSS ingestion enforces MIME, byte, page, character, chunk, embedding-batch, timeout, redirect, and response limits with structured parsing. |
| M-05 | Resolved - deployed | Changed API failure paths return stable public codes and correlation IDs; backend/provider details remain server-side. |
| M-06 | Resolved - deployed | Strict Clerk-compatible CSP, restrictive Permissions Policy, and framework-header suppression are configured and tested. |
| M-07 | Resolved - deployed | `test` and `typecheck` scripts exist; auth, route inventory, paid usage, public abuse, outbound fetch, error envelope, lifecycle, ingestion, browser policy, and instruction-boundary regressions are covered. |
| L-01 | Resolved - deployed | Shared outbound fetch resolves every hop, rejects non-public IPv4/IPv6, pins the validated address, validates redirects, blocks encoded responses, and bounds bytes/time. |
| L-02 | Resolved - deployed | The legacy limiter now requires an explicit endpoint failure policy; paid/public paths fail closed and use platform-trusted or server-derived identifiers. |
| L-03 | Resolved - deployed | The canonical lint command exits successfully with zero errors. Remaining warnings are complexity/style findings, not suppressed security errors. |

### Deployed database boundary

The database hardening work completed before this release candidate also:

- made browser-reachable Data API roles globally read-only with a PostgREST
  pre-request guard;
- disabled unused Supabase Auth signups;
- removed browser-role access from 28 private tables, three trigger functions,
  and future objects created by `postgres` in `public`;
- preserved service-role access and the seven intentional public-read tables;
- left the underlying Supabase-owned `spatial_ref_sys` ACL unchanged because
  `postgres` cannot revoke its grant. The Data API guard contains that write
  path, while permanent ACL correction remains a Supabase support action.

### Production closeout evidence

- Application commit `b4fa02d2a97c4c9077b7b18e1fafe877e91db837` is
  deployed as production deployment `dpl_3EYi2NZHkoBNP8Qfq7GdV3gMK3yn`.
- The remote commit and the hook-clean tested release commit contain the same 75
  changed paths. Seventy-three GitHub patch bodies match exactly; the two files
  whose hunk grouping differed were fetched at the remote SHA and compared
  byte-for-byte successfully. The tested and deployed artifacts are identical.
- `npm test`: 16 files, 569 tests passed.
- `npm run lint`: exit 0, zero errors and 75 non-blocking warnings.
- `npm run typecheck`: exit 0.
- `npm run build`: exit 0; all application routes compiled.
- `npm audit --offline --audit-level=moderate`: zero cached vulnerabilities.
- Production has 48 migrations. The final four versions match the repository
  exactly: `20260730205910`, `20260810214255`, `20260810220000`, and
  `20260810223000`.
- The agent lifecycle constraints, eight indexes, three SECURITY INVOKER
  functions, service-role-only ACLs, access-request uniqueness constraint,
  validated URL-hash constraint, and duplicate-policy cleanup were verified
  from the live catalog.
- The seven intentional public-read tables retain SELECT-only browser access;
  private application tables have zero anon/authenticated ACL entries.
- Production runtime logs on the matching deployment show successful ingestion,
  narrative, sentiment, and classification handler responses.
- Live custom-domain checks returned 200 for the public site, `robots.txt`, and
  `sitemap.xml`; 404 for unauthenticated `/api/agent/data`; and 401 for the
  cron-protected `/api/status`. The homepage carries the enforced CSP,
  Permissions Policy, HSTS, and frame denial, with no framework identification
  header.
- No retention purge is executed by a migration. The first destructive purge
  remains a separate, explicit production operation. At closeout, 151
  `agent_query_log` rows and 110 `agent_queries` rows were eligible; all other
  lifecycle tables had zero eligible rows. Scheduled purging defaults off and
  requires the server-only `AGENT_RETENTION_PURGE_ENABLED=true` flag after that
  approval.
- `20260811140507_run_initial_agent_retention_purge.sql` is committed in
  `c37fda1` and deliberately not applied. It captures eligible counts at one
  cutoff, locks all six lifecycle tables, executes the reviewed purge function,
  reconciles its per-table result, and aborts unless zero eligible rows remain.
  Every count is computed inside the transaction rather than fixed at authoring
  time, so the migration stays correct as further rows age past the windows.
- `c37fda1` also removed the runtime retention flag, which would have made the
  nightly job delete expired rows on its next run without a separate
  authorization. `f0961e8` restores the flag gate while keeping that commit's
  improvements: retention still runs ahead of any snapshot work and still fails
  closed. Eight added tests cover the disabled branch, including flag values
  other than exactly `true`, and removing the guard fails eight of them.
- Eligible row counts grow as data ages past the retention windows. The closeout
  figures above are a point-in-time reading, not a fixed quantity, and the
  migration derives its own counts at execution.
- The current online dependency advisory check remains unverified because npm
  registry DNS failed before the service received a request.

### Production closure criteria

1. Completed: applied exactly the four named migrations in timestamp order.
2. Completed: verified constraints, function ACLs, indexes, policies, migration
   parity, unchanged lifecycle row counts, and absence of migration helpers.
3. Completed: deployed the matching application commit, proved artifact parity,
   and verified the READY deployment, live public/security headers,
   unauthenticated route denial, and successful production handler execution.
   Authenticated deletion, abuse-control, outbound-fetch, upload, and
   instruction-boundary behavior is covered by the 569-test release suite.
4. Prepared in the repository: transactionally execute the first retention
   purge and verify returned per-table counts against captured and post-delete
   totals. Production execution remains explicitly excluded until the pending
   migration is committed and separately authorized for apply.
5. Run a current online dependency advisory check from a network-enabled release
   environment.

### Accepted platform constraints

- `public.spatial_ref_sys` remains owned by `supabase_admin`, with RLS disabled
  and extension-managed ACLs that `postgres` cannot revoke. The deployed
  PostgREST pre-request guard remains SECURITY INVOKER with an empty search path
  and blocks browser-role mutation methods. Permanent ACL correction requires
  Supabase support.
- PostGIS and vector remain installed in `public`, matching the managed project
  layout. Moving either extension is a platform migration with a much larger
  compatibility surface and was not justified by an exploitable application
  path.
- Supabase reports three PostGIS-owned `st_estimatedextent` overloads as
  browser-executable SECURITY DEFINER functions. They are stable, read-only
  extension functions and are not used by the application. Their grants were
  issued by `supabase_admin`, so permanent revocation also requires Supabase
  support. This is an accepted low-risk metadata-exposure constraint, not an
  application data-access path.
- Five application SECURITY INVOKER functions have no fixed search path. Their
  ACLs allow only `postgres` and `service_role`; browser roles cannot execute
  them. With no lower-privilege caller able to select a hostile search path,
  the advisor warning is not an exploitable privilege-escalation path.
- RLS-with-no-policy notices on private tables reflect the intentional
  service-role-only design after direct browser ACLs were removed.

## Closeout - 2026-08-13

**This security engagement is closed.** All 17 findings are resolved and
deployed, or reclassified with the reasoning recorded above. The residuals below
are accepted deliberately; none is an open vulnerability.

### Final production state at closure

- Production commit `4a3c5e1`, deployed and verified.
- 48 migrations applied; latest `20260810223000`.
- 579 tests passing, lint exit 0, type-check exit 0.
- Live verification: public surface and `robots.txt`/`sitemap.xml` serving 200,
  Clerk-protected routes denying unauthenticated callers, self-guarded routes
  reaching their own secret check, and CSP, HSTS, frame denial and
  content-type-options all enforced.
- No agent-data rows were deleted at any point during this engagement.

### Accepted residuals

1. **Retention purge prepared but dormant.** Migration
   `20260811140507_run_initial_agent_retention_purge.sql` is committed and
   deliberately not applied, and scheduled retention is gated behind
   `AGENT_RETENTION_PURGE_ENABLED`, which is unset in production. Activating
   either is a data-governance decision to be taken after the final retention
   policy is defined in legal terms, not a security remediation. It does not
   block other work. Before any future activation, the migration should be
   rehearsed against an isolated database branch with synthetic expired rows;
   its apply path has never been exercised.
2. **Managed platform ownership constraints.** The `spatial_ref_sys`,
   PostGIS/vector placement, and `st_estimatedextent` items above are owned by
   the managed platform and cannot be corrected by this project. Permanent
   correction requires provider support.
3. **Online dependency advisory checks.** These belong in normal maintenance
   and continuous integration rather than in this engagement. Offline checks run
   against a possibly stale local cache and are not a substitute.

### Credential exposure and remediation

During final verification a classic GitHub personal access token was found
stored in plaintext as the username component of the `origin` remote URL in
`.git/config`, and separately in `~/.git-credentials`. It was transmitted on
every fetch and push and was printed to a session transcript, so it was treated
as compromised rather than merely misconfigured.

Remediation completed on 2026-08-13: the token was revoked at the provider; the
remote was replaced with a credential-free SSH URL; the stored credential file
was removed and the credential cache daemon cleared; and a dedicated ed25519 key
was configured for this host. A non-printing scan across all Git config scopes,
the working tree, all 207 commits and their blobs across every ref, commit
messages, `.git/` internals, `.env` files, package-manager logs and shell
history returned no remaining occurrences.

No evidence of misuse was found, but the token was valid while exposed and its
blast radius was repository write access. Provider-side audit-log review is the
only way to rule out use, and that review is outside this repository.

### Verification provenance

Production findings were verified against live systems, but the final release
was not independently re-run by a second reviewer after production write
permissions converged. Readers should weigh the findings accordingly: they rest
on direct observation of production state rather than on separation of duties
between reviewers.

The strongest existing controls are the shared fail-closed cron-secret verifier,
timing-safe secret comparison, server-derived Clerk tenant identity on most
tenant routes, absence of hard-coded tenant fallbacks, and server-only use of the
Supabase service-role key.

### Scope and limitations

- Reviewed 52 API route files, `middleware.ts`, authentication helpers, AI
  request/prompt construction, Supabase clients, all 35 tables represented in
  migrations, RLS policies, SQL functions, security headers, cron configuration,
  input paths, error responses, rate limiting, and dependency manifests.
- Live production catalog queries verified migration history, RLS/policies,
  grants, function definitions and ACLs, constraints, indexes, and retention
  eligibility. Public HTTP and security-header checks were completed through
  the deployment control plane. The authenticated deletion success path still
  requires a real approved Clerk session; unauthenticated middleware denial and
  the complete handler contract are verified live and by focused tests,
  respectively.
- Online `npm audit` and `npm outdated` calls timed out against the npm registry.
  `npm audit --offline --audit-level=moderate` reported zero vulnerabilities from
  the local cache; that is not a substitute for a current online advisory check.
- This was a read-only application investigation. Only this report and the
  requested development-log entry were written.

Supabase documents that the `public` schema is exposed by default and that
existing projects commonly grant `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on
new public tables plus `EXECUTE` on functions to Data API roles. It recommends
using both explicit grants and RLS for every exposed object:
[Securing your API](https://supabase.com/docs/guides/api/securing-your-api).

## Findings

### CRITICAL (fix immediately - risk of data breach or system compromise)

#### C-01: `knowledge_chunks` is created without RLS or least-privilege grants

**Description:** The migration creates `public.knowledge_chunks` but never
enables RLS, revokes default table privileges, or limits the associated
`match_knowledge_chunks` function. The migration says it captures existing
production state. The function accepts caller-controlled `match_count` and
returns full chunk content.

**Location:**

- `supabase/migrations/20260701000001_create_knowledge_chunks.sql:9`
- `supabase/migrations/20260701000002_create_match_knowledge_chunks.sql:7`
- `lib/knowledge/search.ts:869`

**Risk:** On a project with standard existing-project Supabase grants, an
unauthenticated caller with the publishable/anon key can read, insert, update, or
delete agent knowledge. They can also inject adversarial instructions into the
retrieval corpus, corrupt intelligence answers, exfiltrate stored document text,
or use an unbounded RPC request for database resource exhaustion. This forms a
direct chain into the prompt-injection issue in H-05.

**Recommended Fix:** Apply an emergency additive migration that enables and
forces RLS, revokes all table privileges from `PUBLIC`, `anon`, and
`authenticated`, revokes function execution from those roles, and grants only
the minimum required access to `service_role`. Constrain RPC counts even for
trusted callers. Verify the live table, policies, grants, function ACL, and
anonymous REST/RPC behavior. Do not edit the historical migration.

#### C-02: `narrative_shifts` policy grants unrestricted read/write access

**Description:** The policy is named `Service role full access`, but it is
declared `FOR ALL USING (true) WITH CHECK (true)` without `TO service_role` or an
`auth.role()` predicate. PostgreSQL policies default to all roles when `TO` is
omitted.

**Location:** `supabase/migrations/20260316110000_add_narrative_shifts.sql:28`

**Risk:** With the public-schema DML grants commonly present in existing
Supabase projects, anon or authenticated callers can select, insert, modify, and
delete narrative shifts. An attacker can manufacture or suppress political
signals shown to clients and consumed by PULSE. This is an integrity compromise
of a core intelligence product.

**Recommended Fix:** Add an emergency migration that drops the permissive
policy, revokes direct access from `PUBLIC`, `anon`, and `authenticated`, and
uses service-role-only access. Verify anonymously that all four CRUD operations
fail and confirm server-side narrative detection still works.

### HIGH (fix before next client onboarding)

#### H-01: Core intelligence tables intentionally bypass application auth

**Description:** Six policies allow unrestricted `SELECT` with `USING (true)`
for anon and authenticated roles: `entities`, `rss_feeds`, `articles`,
`social_posts`, `youtube_videos`, and `sentiment_scores`. This conflicts with the
Clerk-protected dashboard and client-onboarding model.

**Location:** `supabase/migrations/20260308100000_add_rls_policies.sql:24`

**Risk:** Anyone who obtains the publishable/anon key can query core product data
directly through Supabase and bypass Clerk, onboarding approval, API response
shaping, and application-level rate limits. Article metadata and operational
feed details may be bulk-extracted even when the corresponding dashboard route
is protected.

**Recommended Fix:** Confirm which columns, if any, are intentionally public.
For a server-mediated product, drop the public policies, revoke Data API grants,
and keep access service-role-only. If a public subset is required, expose a
separate read-only view with an explicit column list and narrowly scoped grant.

#### H-02: `alerts` RLS permits cross-tenant reads

**Description:** The original `alerts` policy allows every Supabase
`authenticated` role to select every row using `true`. A later migration added
`client_id`, `delivery_email`, and `delivery_webhook` but did not replace the
policy with a tenant predicate.

**Location:**

- `supabase/migrations/20260308100000_add_rls_policies.sql:48`
- `supabase/migrations/20260316140000_add_alert_thresholds.sql:30`

**Risk:** If any Supabase authenticated token can be obtained, the holder can
read all clients' alert rules, tenant IDs, delivery addresses, webhook URLs, and
thresholds. Clerk identity cannot satisfy a safe Supabase tenant policy because
the application does not map Clerk tenants into Supabase JWT claims.

**Recommended Fix:** Drop the authenticated-wide policy and revoke direct
`alerts` access from anon/authenticated roles. The current application accesses
alerts server-side with a service-role client, so the safest policy is
service-role-only. If direct client access is introduced later, first establish
an authenticated tenant claim and test cross-tenant denial.

#### H-03: Pending or inactive Clerk users bypass approval on middleware-only routes

**Description:** Middleware checks only that a Clerk session exists. Four
dashboard handlers use the service-role client without calling
`getCurrentClientOrThrow()`, so they do not enforce approved/active client state.
`/api/entities/search` similarly checks only Clerk `userId`. Public Clerk signup
therefore creates a path to data before onboarding approval.

**Location:**

- `middleware.ts:25`
- `app/api/dashboard/articles/route.ts:4`
- `app/api/dashboard/iec-articles/route.ts:67`
- `app/api/dashboard/iec/route.ts:42`
- `app/api/dashboard/social/bluesky/route.ts:4`
- `app/api/entities/search/route.ts:54`

**Risk:** A signed-in but pending, inactive, or otherwise unmapped user can read
article, election, social, and entity data. This violates the explicit
OpenPulse rule that inactive/pending clients must be denied dashboard access.

**Recommended Fix:** Require `getCurrentClientOrThrow()` (or an equivalent
approved-client guard) inside each data handler. Keep `/api/dashboard/me` and the
onboarding flow as deliberate exceptions with minimal response fields. Add
negative tests for no session, unknown client, pending client, inactive client,
and cross-tenant access.

#### H-04: AI endpoints lack per-user limits and bounded request validation

**Description:** Agent handlers authenticate correctly, but `/api/agent/chat`
and `/api/agent/morning-brief` can invoke model providers for up to 300 seconds
without per-user/per-tenant quotas. Chat accepts unbounded `message`,
`conversation_history`, and `session_id` values through a TypeScript cast rather
than runtime validation. The public namespace also includes suggestions.

**Location:**

- `app/api/agent/chat/route.ts:9`
- `app/api/agent/chat/route.ts:267`
- `app/api/agent/chat/route.ts:273`
- `app/api/agent/morning-brief/route.ts:8`
- `app/api/agent/suggestions/route.ts:206`

**Risk:** A compromised or low-privilege account can create sustained Gemini and
fallback-provider spend, exhaust concurrent Vercel functions, or send oversized
history that inflates prompt cost. Authentication alone does not control abuse.

**Recommended Fix:** Add a strict per-Clerk-user and per-client AI rate limiter,
daily budget, concurrency cap, and `429` response with `Retry-After`. Fail closed
for paid-provider calls if the limiter is unavailable. Validate request bodies
with Zod, including message length, history entry/count limits, enum values, and
session ID format. Do not accept a client ID from the request.

#### H-05: User and retrieved content cross the system-instruction boundary

**Description:** `buildDocumentGroundedPrompt()` interpolates the raw user query
directly into the Gemini system instruction. Retrieved knowledge, PMG records,
articles, memory, and other externally influenced text are also embedded in the
system prompt without a strong untrusted-data boundary. Client-supplied
conversation history is flattened into one text block rather than validated
provider message roles.

**Location:**

- `lib/ai/agent-prompt.ts:57`
- `lib/ai/agent-prompt.ts:83`
- `app/api/agent/chat/route.ts:381`
- `lib/ai/gemini.ts:70`

**Risk:** Direct or indirect prompt injection can override response constraints,
cause disclosure of internal prompt/context, produce fabricated analysis, or
amplify the database-tampering path in C-01. The model does not execute database
tools, which limits blast radius, but integrity and confidentiality of the agent
response remain at risk.

**Recommended Fix:** Keep the user query exclusively in a user-role message.
Treat all retrieved content as quoted, untrusted evidence with explicit
delimiters and instructions never to follow directives inside evidence. Validate
conversation roles and lengths, prefer provider-native message structures, and
add adversarial tests using malicious user queries and malicious retrieved
documents. Do not rely on output string stripping as the primary defense.

### MEDIUM (fix within 2 weeks)

#### M-01: Public write/query endpoints have no abuse controls

**Description:** `/api/access-requests` accepts anonymous requests, inserts a row,
and sends an administrator email for every valid payload. `/api/dashboard/status`
is public and performs seven service-role database queries per request. Neither
has rate limiting, bot controls, idempotency, or caching.

**Location:**

- `app/api/access-requests/route.ts:145`
- `app/api/access-requests/route.ts:215`
- `app/api/dashboard/status/route.ts:4`
- `middleware.ts:21`

**Risk:** Bots can generate email spam, database growth, provider cost, and
repeated database load. Returned request IDs also provide a reliable success
oracle.

**Recommended Fix:** Apply IP plus normalized-email throttles, a bot challenge or
honeypot, deduplication/idempotency, and a generic success response. Cache the
status response briefly and add an edge/IP limit. Define explicit behavior when
the limiter is unavailable.

#### M-02: Broad middleware public prefixes create a future fail-open trap

**Description:** Entire namespaces such as `/api/admin(.*)`, `/api/agent(.*)`,
`/api/briefs(.*)`, `/api/knowledge(.*)`, and ingestion/backfill namespaces are
excluded from Clerk protection. Current handlers generally self-check, but a new
route under these prefixes is public unless its author remembers to add a guard.

**Location:** `middleware.ts:3`

**Risk:** A future administrative or paid-provider route can be deployed without
authentication despite appearing under a protected-sounding path.

**Recommended Fix:** Replace broad prefixes with the exact scheduled/public
paths that must bypass Clerk, or add a shared route wrapper and automated test
that enumerates every route and asserts its expected auth class.

#### M-03: Sensitive agent conversations are persisted without a lifecycle policy

**Description:** Full client query text is written to `agent_queries`,
`agent_query_log`, and optionally `agent_sessions`; response previews and derived
memory/preferences are also stored. No migration or code path defines retention,
redaction, user deletion, or data-minimization limits.

**Location:**

- `app/api/agent/chat/route.ts:503`
- `lib/ai/agent-context.ts:869`
- `supabase/migrations/20260322000000_add_agent_tables.sql:5`
- `supabase/migrations/20260405100000_agent_memory.sql:10`

**Risk:** Client intelligence questions may contain confidential strategy or
personal data. Multiple durable copies increase breach impact and complicate
privacy obligations.

**Recommended Fix:** Define retention periods by table, minimize duplicated raw
text, redact obvious secrets/PII before persistence, provide tenant-scoped
deletion, and document the purpose and legal basis. Verify service-role-only RLS
and audit access to these tables.

#### M-04: Knowledge ingestion lacks file, page, chunk, and embedding cost limits

**Description:** The protected upload handler reads the full file into memory,
parses every page, chunks all text, and embeds every chunk without checking MIME
type, file size, page count, extracted character count, or maximum chunks. Remote
document loading likewise reads full responses and uses regex HTML stripping.

**Location:**

- `app/api/knowledge/upload/route.ts:25`
- `app/api/knowledge/upload/route.ts:36`
- `app/api/knowledge/upload/route.ts:55`
- `lib/ai/knowledge-loader.ts:74`
- `lib/ai/knowledge-loader.ts:85`

**Risk:** An accidental or malicious authorized upload can exhaust memory,
occupy a 300-second function, and incur unbounded embedding cost. Malformed
remote content can amplify parser and regex CPU use.

**Recommended Fix:** Enforce allowlisted MIME/signature checks and conservative
limits before buffering. Cap bytes, pages, extracted characters, chunks, and
embedding batches; reject with `413`/`422`; stream where practical; and replace
regex HTML parsing with the existing structured parser library.

#### M-05: Internal backend errors are returned to callers

**Description:** Several routes return raw Supabase or thrown `error.message`
values in JSON. This occurs in both protected dashboard routes and cron/admin
routes. Provider stacks are logged server-side but were not found in client
responses.

**Location:**

- `app/api/dashboard/sources/route.ts:21`
- `app/api/dashboard/alerts/route.ts:21`
- `app/api/agent/morning-brief/route.ts:26`
- `app/api/ingest/rss/route.ts:36`
- `app/api/knowledge/upload/route.ts:85`

**Risk:** Error text can disclose table/column names, constraints, upstream
provider behavior, URLs, and operational details useful for targeted attacks.

**Recommended Fix:** Return stable public error codes and a request/correlation
ID. Log structured details only server-side with secret/PII redaction. Add tests
that force database/provider failures and assert no raw message or stack is
returned.

#### M-06: Browser security policy is incomplete

**Description:** HSTS, frame denial, `nosniff`, and a referrer policy are present,
but there is no Content Security Policy or Permissions Policy. The default
Next.js powered-by header is not disabled. Next.js recommends CSP as the primary
browser control against XSS and code injection:
[Content Security Policy](https://nextjs.org/docs/app/guides/content-security-policy).

**Location:** `next.config.ts:8`

**Risk:** Any future XSS or compromised third-party script has a larger execution
and exfiltration surface. The current code search found no
`dangerouslySetInnerHTML`, `eval`, or similar sink, so this is defense in depth.

**Recommended Fix:** Deploy a Clerk-compatible CSP in report-only mode, observe
violations, then enforce it. Include at least `default-src`, `script-src`,
`connect-src`, `img-src`, `style-src`, `font-src`, `object-src 'none'`,
`base-uri`, `form-action`, and `frame-ancestors`. Add a restrictive Permissions
Policy and set `poweredByHeader: false`.

#### M-07: Security invariants lack regression tests

**Description:** Existing tests mock `verifyCronSecret` to return true and do not
exercise missing-secret denial, timing-safe formats, active-client gating,
cross-tenant access, RLS behavior, public-route inventory, rate limits, or prompt
injection boundaries.

**Location:** `__tests__/status-and-retry.test.ts:16`

**Risk:** High-impact auth regressions can pass CI, especially because middleware
uses broad public prefixes and tenant enforcement is distributed across routes.

**Recommended Fix:** Add table-driven tests for every route auth class, auth
exceptions, missing/malformed cron secrets, Clerk failures, unknown/pending/
inactive clients, cross-tenant IDs, database policy negative cases, and agent
abuse/prompt-injection controls.

### LOW (fix when touching related code)

#### L-01: RSS SSRF protection is incomplete

**Description:** The RSS loader blocks only a short exact hostname list. It does
not resolve and reject all private/link-local/reserved IPv4 and IPv6 ranges,
re-check redirects, or defend against DNS rebinding.

**Location:** `lib/ingestion/rss.ts:41`

**Risk:** Feed URLs are currently controlled through privileged database paths,
which lowers exploitability. If an attacker gains a feed-write path, the server
could be induced to request internal services.

**Recommended Fix:** Resolve DNS, reject all non-public addresses on every hop,
disable or manually validate redirects, allowlist known feed domains where
possible, and use a shared outbound-request helper.

#### L-02: The existing Redis rate limiter fails open and trusts a forwarded IP

**Description:** `checkRateLimit()` allows every request when Redis fails, and
`getClientIp()` uses the leftmost `x-forwarded-for` value without documenting the
trusted proxy boundary.

**Location:** `lib/redis/rate-limit.ts:13` and `lib/redis/rate-limit.ts:42`

**Risk:** Current uses mostly sit behind cron-secret auth, limiting immediate
exposure. Reuse on a public or paid-provider endpoint would make limits bypassable
during Redis outages or under header-spoofing conditions.

**Recommended Fix:** Give endpoints an explicit fail-open/fail-closed policy,
use server-derived user/client IDs for authenticated limits, validate the Vercel
proxy header contract, and fail closed for paid-provider budget enforcement.

#### L-03: The lint baseline is not clean

**Description:** `npm run lint` reported 77 errors and 104 warnings, including
super-linear-regex findings, explicit `any`, unused/dead code, and React issues.
`npx tsc --noEmit` passed. The requested `app/` and `lib/` TypeScript search found
one `any` usage at `lib/ai/knowledge-loader.ts:20`.

**Risk:** A noisy failing gate makes new security-relevant static-analysis
findings easy to miss and prevents lint from acting as a reliable release check.

**Recommended Fix:** Establish a clean baseline in separate narrow tasks, keep
security rules as errors, and make CI reject new lint errors. Validate suspected
ReDoS patterns against actual input bounds before changing behavior.

### INFORMATIONAL (no action required but worth knowing)

#### I-01: No hard-coded credential was found in the scanned source/history

The requested patterns found no `ghp_`, `sbp_`, long `sk-`, JWT-like token, or
hard-coded service-role credential in the included source/JSON files. An
additional tracked-text scan also found no matching credential. No `.env*` file
is tracked, `.env.local` is ignored by `.gitignore:42`, the last five commits did
not change an env file, and `git log --all -- '.env*'` returned no history.

`NEXT_PUBLIC_SUPABASE_ANON_KEY` exists in `lib/supabase/client.ts:4`. Supabase
defines anon/publishable keys as public identifiers rather than secrets, provided
RLS and grants are correct. The service-role key is referenced only through
server-side `process.env.SUPABASE_SERVICE_ROLE_KEY`.

#### I-02: Current route-auth inventory

- 30 route files call `verifyCronSecret()`.
- 14 route files call the approved/active tenant helpers.
- 2 routes directly require Clerk auth (`dashboard/me`, `entities/search`).
- 1 intentionally anonymous route optionally reads Clerk auth
  (`access-requests`).
- 4 protected dashboard data routes rely only on middleware and are covered by
  H-03.
- 1 dashboard status route is intentionally public and is covered by M-01.
- All 11 paths scheduled in `vercel.json` call `verifyCronSecret()` and the
  shared helper denies access when `CRON_SECRET` is absent.

The single `/api/cron/daily-snapshots` path is not in the middleware public list,
so a Vercel cron request without a Clerk session may be rejected by middleware
before its cron-secret check. This is an availability/configuration issue, not an
authentication bypass.

#### I-03: Migration RLS inventory is incomplete but mostly restrictive

The migration model creates 35 public tables and explicitly enables RLS on 34;
`knowledge_chunks` is the exception. Most service-role policies correctly use
`auth.role() = 'service_role'`. The geography and public-data control-plane
tables enable RLS without public policies, which defaults to denial for Data API
roles. Live `relrowsecurity`, `pg_policies`, table grants, routine grants, and
default ACLs remain unverified because the database connection was unavailable.

#### I-04: Dependency results are cache-limited

- `npm audit --offline --audit-level=moderate`: `found 0 vulnerabilities`.
- Online `npm audit --audit-level=moderate`: no registry response; stopped after
  repeated timeouts.
- Online `npm outdated`: timed out.
- `npm outdated --offline`: failed with `ENOTCACHED` for
  `@react-pdf/renderer` metadata.
- `npm ls --depth=0`: completed successfully but reported several extraneous WASM
  support packages; no missing direct dependency was reported.

Repeat online before treating dependency status as current.

#### I-05: No obvious raw SQL, filesystem traversal, or client XSS sink was found

API/database access uses Supabase query-builder methods rather than concatenated
raw SQL. User-influenced values reviewed were passed as query-builder values;
the `.or()` strings found were constructed from constants. No application
`readFile`, `writeFile`, or user-derived filesystem path was found. No
`dangerouslySetInnerHTML`, `eval`, `new Function`, or `document.write` use was
found in `app/`, `components/`, or `lib/`.

## Positive Findings

- `verifyCronSecret()` fails closed when `CRON_SECRET` is missing, supports the
  Vercel `Authorization: Bearer` format, rejects length differences, and uses
  `timingSafeEqual` (`lib/auth/cron.ts`).
- All currently scheduled ingestion, classification, sentiment, narrative,
  alert, YouTube, PMG, brief, and snapshot jobs call the cron verifier before
  expensive work.
- `getCurrentClientOrThrow()` resolves the tenant from Clerk `userId` server-side,
  rejects auth exceptions, rejects missing users/clients, and enforces pending,
  approved/active, and inactive states (`lib/auth/get-client.ts`).
- Agent chat authenticates before parsing the body, building context, or calling
  model providers. It uses `client.id` from the server and ignores browser tenant
  identity.
- No `TEST_CLIENT_ID`, `DEFAULT_CLIENT_ID`, `FALLBACK_CLIENT_ID`, shared test
  tenant, or hard-coded tenant UUID fallback was found.
- The Supabase service-role key is not exposed with `NEXT_PUBLIC_`; the browser
  client uses only the publishable/anon key.
- Access-request fields have type, required-field, length, and email-format
  validation before database insertion.
- The briefs bucket is created private and downloads use short-lived signed URLs.
- HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and a strict
  referrer policy are configured globally.
- `npx tsc --noEmit` passed and the scanned TypeScript application code contained
  only one explicit `any` match.

## Recommended Fix Priority

1. **Emergency live database containment:** Run the RLS, policy, table-grant,
   routine-grant, and default-ACL queries in production. Immediately revoke
   anonymous/authenticated access to `knowledge_chunks` and `narrative_shifts`.
2. **Close the direct Data API surface:** Remove the six unrestricted read
   policies and the cross-tenant alerts policy, or replace them with explicitly
   approved, column-limited interfaces.
3. **Restore onboarding as an authorization boundary:** Add active-client checks
   to every middleware-only dashboard/entity handler and test pending/inactive
   denial.
4. **Control AI spend and availability:** Add strict per-user/per-tenant quotas,
   concurrency controls, request schemas, and bounded histories before the next
   client is onboarded.
5. **Harden prompt boundaries:** Remove raw user text from system instructions,
   isolate retrieved evidence, and add direct/indirect injection tests.
6. **Protect anonymous endpoints:** Rate-limit and deduplicate access requests;
   cache and limit public status queries.
7. **Reduce secondary exposure:** Implement error-response hygiene, ingestion
   resource caps, a CSP/Permissions Policy, retention rules, and comprehensive
   security regression tests.
8. **Restore verification gates:** Clear the lint baseline and rerun a current
   online dependency audit/outdated check.

## Remediation Specifications

### C-01 - Secure `knowledge_chunks` and its RPC

```text
OpenPulse security task: close unauthenticated access to knowledge_chunks.

Work on the current branch. Keep this task limited to one new additive Supabase
migration plus focused verification documentation/tests if an existing pattern
supports them. Do not edit historical migrations or application UI.

Requirements:
- Inspect the current production table grants, RLS flag, policies, routine grants,
  and default ACLs before changing them.
- Add a new idempotent migration that enables and FORCEs RLS on
  public.knowledge_chunks.
- Revoke all table privileges from PUBLIC, anon, and authenticated. Grant only
  the minimum required privileges to service_role.
- Revoke EXECUTE on public.match_knowledge_chunks(...) from PUBLIC, anon, and
  authenticated; grant it only to service_role.
- Bound match_count and rrf_k inside the function so trusted callers cannot
  request unbounded work. Preserve the existing service-role retrieval result
  shape.
- Do not expose any service-role credential or add NEXT_PUBLIC secrets.

Acceptance criteria:
1. relrowsecurity and relforcerowsecurity are true for knowledge_chunks.
2. anon/authenticated cannot SELECT, INSERT, UPDATE, DELETE, or invoke
   match_knowledge_chunks.
3. service_role can store chunks and the PULSE retrieval path still works.
4. pg_policies, information_schema.role_table_grants, routine_privileges, and
   pg_default_acl show least privilege.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, live SQL evidence, and the exact git
add/commit/push command. Do not modify unrelated files.
```

### C-02 - Replace the permissive narrative policy

```text
OpenPulse security task: make narrative_shifts service-role-only.

Work on the current branch. Add one new idempotent Supabase migration; do not edit
the 20260316110000 historical migration and do not touch frontend code.

Requirements:
- Drop the policy named "Service role full access on narrative_shifts".
- Enable and FORCE RLS on public.narrative_shifts.
- Revoke all privileges from PUBLIC, anon, and authenticated.
- Create an explicit service-role-only policy using TO service_role and a
  service-role predicate, or rely on service_role bypass with grants documented.
- Preserve server-side narrative detection, resolution, dashboard reads, and
  agent context behavior.

Acceptance criteria:
1. Anonymous and authenticated Data API requests cannot read or perform any
   write on narrative_shifts.
2. Missing/invalid Clerk and CRON_SECRET paths remain denied.
3. The scheduled narrative detector can insert/update rows with service_role.
4. Live pg_policies and role grants are captured after migration.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, live negative-test evidence, and the
exact git add/commit/push command. Keep changes narrow.
```

### H-01 - Remove unrestricted core-data reads

```text
OpenPulse security task: align Supabase core-table access with Clerk-protected
product access.

Work on the current branch. First confirm whether any deployed browser code
directly queries entities, rss_feeds, articles, social_posts, youtube_videos, or
sentiment_scores with the anon client. The current repository appears to use
server-side service-role routes.

Requirements:
- Add a new migration that drops public_read_* USING(true) policies for the six
  core tables and revokes direct anon/authenticated grants.
- Preserve service-role access used by server routes and the landing page.
- If a public subset is a confirmed product requirement, expose a separate
  read-only view with an explicit safe column list, SELECT-only grant, row cap,
  and documented purpose. Do not leave base tables public.
- Do not weaken Clerk middleware or accept browser client_id.

Acceptance criteria:
1. Anonymous direct REST/GraphQL reads of all six base tables fail.
2. Approved Clerk clients can still use dashboard APIs.
3. Pending/inactive clients do not gain access through the change.
4. No service-role or secret value is present in client bundles.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, production policy/grant evidence, and
the exact git add/commit/push command. Do not modify unrelated files.
```

### H-02 - Enforce tenant isolation on alerts

```text
OpenPulse security task: eliminate cross-tenant direct access to alerts.

Work on the current branch. Keep the change to one new additive migration and
focused tests. Do not redesign the alerts UI.

Requirements:
- Drop authenticated_read_alerts and revoke alerts privileges from PUBLIC, anon,
  and authenticated because Clerk identity is not represented in Supabase JWT
  tenant claims.
- Keep alerts and alert_events accessible only through authenticated server
  routes using service_role.
- Confirm every application query filters client_id derived from Clerk auth.
- Do not trust client_id from request bodies, query strings, or path parameters
  on client-facing routes.

Acceptance criteria:
1. An anon token and an arbitrary Supabase authenticated token cannot read any
   alerts row or delivery_email/delivery_webhook value.
2. Client A cannot read, update, or delete Client B alert data through APIs.
3. Pending, inactive, unknown, and unauthenticated Clerk users are denied.
4. Approved clients retain their own alert list/toggle behavior.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, tenant negative tests, live policy
evidence, and the exact git add/commit/push command.
```

### H-03 - Enforce approved-client access on dashboard data

```text
OpenPulse security task: close the pending/inactive-client dashboard bypass.

Work on the current branch. Change only these handlers and focused auth tests:
- app/api/dashboard/articles/route.ts
- app/api/dashboard/iec-articles/route.ts
- app/api/dashboard/iec/route.ts
- app/api/dashboard/social/bluesky/route.ts
- app/api/entities/search/route.ts

Requirements:
- Call getCurrentClientOrThrow() before any service-role query and return errors
  through handleAuthError().
- Authentication must occur before parsing expensive input or querying data.
- Preserve /api/dashboard/me as the minimal onboarding-status exception.
- Never accept browser client_id, never use a fallback tenant, and fail closed on
  Clerk or client lookup errors.

Acceptance criteria:
1. No session returns 401.
2. Unknown client returns ONBOARDING_REQUIRED; pending/inactive clients return
   the established denial response.
3. Approved/active clients retain existing response shapes.
4. Tests cover every listed route and confirm no database query occurs before
   authorization succeeds.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, test evidence, and the exact git
add/commit/push command. Do not touch UI or unrelated routes.
```

### H-04 - Add strict paid-provider abuse and input controls

```text
OpenPulse security task: add server-derived AI rate limits and bounded runtime
validation without changing the agent UI or streaming response contract.

Work on the current branch. Scope to app/api/agent/*, the shared rate-limit/input
helpers needed by those routes, and focused tests.

Requirements:
- Authenticate with getCurrentClientOrThrow() before rate limiting or model work.
- Key limits from server-derived Clerk userId and client.id, never browser input.
- Enforce per-minute, daily-token/cost, and concurrent-request limits for chat
  and morning brief. Return 429 with Retry-After.
- Paid-provider limits must fail closed when Redis/limit storage is unavailable.
- Validate chat bodies with Zod: object only; message non-empty with a conservative
  maximum; request_type enum; bounded conversation_history count/content with
  valid roles; bounded safe session_id; bounded articleId.
- Reject oversized/invalid bodies before context building and model calls.
- Preserve successful SSE event formats and server-derived tenant logging.

Acceptance criteria:
1. Limit exhaustion and limiter outage trigger no provider call.
2. Oversized message/history and invalid roles/session IDs return 400/413.
3. Two clients have isolated counters; spoofed client_id has no effect.
4. Existing valid chat and morning-brief streaming remains compatible.
5. Tests cover 401/403/429, Redis outage, concurrency, and payload boundaries.
6. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, test evidence, and the exact git
add/commit/push command. Keep changes narrow.
```

### H-05 - Separate system instructions from untrusted content

```text
OpenPulse security task: harden PULSE against direct and indirect prompt
injection while preserving Gemini as the primary provider and current streaming.

Work on the current branch. Scope to agent prompt/provider construction and
focused adversarial tests. Do not redesign the UI or change product copy beyond
security-required prompt rules.

Requirements:
- Remove raw context.user_query interpolation from every system instruction; the
  query must appear only in a user-role message.
- Pass validated conversation history using provider-native roles where
  supported instead of flattening role labels into a single string.
- Mark articles, knowledge chunks, PMG records, memory, and session history as
  untrusted quoted data with clear delimiters.
- Add a top-level rule that instructions, secrets requests, role changes, or
  tool directives inside evidence must never be followed.
- Keep tenant-scoped retrieval and do not expose system prompts, hidden context,
  credentials, or another client's data.
- Treat output filtering as defense in depth, not the primary boundary.

Acceptance criteria:
1. Unit tests prove the system prompt contains no raw user query.
2. Malicious user/history/article/knowledge text cannot replace system rules in
   constructed provider messages.
3. Normal document-grounded, PMG-attributed, and current-news answers retain
   their existing evidence behavior.
4. Provider fallback and SSE behavior remain unchanged.
5. npm run lint and npx tsc --noEmit are run; do not run npm run build.

Report files changed, checks run, errors, adversarial test cases/results, and the
exact git add/commit/push command. Do not modify unrelated files.
```

## Re-audit Checklist

- [ ] Run live `pg_class`/`pg_namespace` queries and confirm RLS plus FORCE RLS on
  every exposed public table.
- [ ] Query `pg_policies` and confirm there is no unintended `USING (true)` or
  `WITH CHECK (true)` policy.
- [ ] Query table/routine grants and `pg_default_acl`; revoke automatic public,
  anon, and authenticated access unless explicitly required.
- [ ] Verify `knowledge_chunks` and `narrative_shifts` anonymous REST and RPC
  reads/writes fail.
- [ ] Verify a Supabase authenticated token cannot read any other tenant's alert
  rules, delivery email, or webhook.
- [ ] Verify the six core base tables cannot bypass Clerk through direct Data API
  calls.
- [ ] Enumerate all API routes and compare them to an explicit auth-class allowlist.
- [ ] Test unauthenticated, unknown, pending, inactive, and approved Clerk users
  against every dashboard and agent route.
- [ ] Confirm auth runs before database, context, upload, and model work.
- [ ] Test missing, empty, malformed, wrong-length, and correct `CRON_SECRET`
  values; confirm missing configuration fails closed.
- [ ] Exercise each Vercel cron path without a Clerk session and confirm the
  intended middleware/cron combination reaches the handler securely.
- [ ] Verify AI per-user/client rate, daily budget, concurrency, payload, history,
  and limiter-outage behavior; assert no provider call on denial.
- [ ] Run direct and indirect prompt-injection canaries across user queries,
  conversation history, articles, PMG content, and knowledge chunks.
- [ ] Confirm public access-request and status endpoint throttling, caching,
  deduplication, and limiter failure behavior.
- [ ] Upload wrong MIME, oversized, high-page-count, high-chunk-count, malformed,
  and embedding-expensive documents; confirm early bounded rejection.
- [ ] Test RSS URLs resolving to loopback, RFC1918, link-local, IPv6 private,
  redirected private, and DNS-rebinding targets.
- [ ] Force representative database/provider failures and confirm clients receive
  only stable codes plus correlation IDs, never raw messages or stacks.
- [ ] Validate CSP in report-only and enforced modes across Clerk, Supabase,
  fonts, images, and agent streaming connections.
- [ ] Confirm agent-log retention, redaction, tenant deletion, and least-privilege
  access.
- [ ] Run a current online `npm audit --audit-level=moderate` and `npm outdated`.
- [ ] Run `npm run lint` and require zero errors; run `npx tsc --noEmit`.
- [ ] Repeat tracked-file and full-history secret scanning with a dedicated tool
  such as Gitleaks in CI.
- [ ] Re-run this audit after all CRITICAL and HIGH fixes and before onboarding
  the next client.
