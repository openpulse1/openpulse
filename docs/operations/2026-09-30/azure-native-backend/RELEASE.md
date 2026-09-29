# Native backend release candidate — 30 September 2026

The frontend remains on Vercel. The candidate runs API routes in a standalone
Node 22 server on the paid Linux B2 App Service plan. Existing authentication,
tenant policy, database and embeddings remain in place. Workload execution and
proxy cutover are pending deployed-host acceptance.

## Verified preparation

- Backend infrastructure deployment succeeded; HTTPS, TLS 1.2 and Always On.
- Managed identity reads only the existing cron-secret object; reference resolved.
- Full suite: 98 files, 2,595 passing; typecheck exit 0.
- Scoped lint: zero errors, twelve warnings; production build exit 0.
- Production dependency audit: zero known vulnerabilities.
- Locked compatible updates: Next.js 16.3.7, Clerk 7.9.8, ws 8.22.0.
- Extracted archive: public corpus status 200; eleven machine routes 401;
  signed-out protected chat 404. Runtime header present, private secret absent.
- Native-only URL normalization preserves same-route middleware rewrites through
  TLS termination. The frontend keeps its existing URL handling.
- Five official publisher discovery/body probes succeeded locally. Native Azure
  egress acceptance remains required. TLS verification was never disabled.
- Six synthetic low-confidence classifier samples passed the paid Foundry model
  and unchanged JSON contract. The former free classifier provider is retired
  by this candidate. Weekly PDF summaries use the existing paid provider too.

The first dependency test run was interrupted under CPU contention; another
sandboxed run failed because localhost sockets and subprocess fixtures were
denied. The decisive full suite ran with those fixtures available and passed
without changing assertions or timeouts.

## Release boundary

Only reviewed hosting, scheduling, publisher transport, bounded workload,
provider and dependency changes are included. Document retrieval candidates,
source-register changes, ingestion reports, unrelated frontend display work,
worktrees and stashes are preserved. IEC remains paused. The day's unrelated
document notes remain local and are not included in this release.

Before cutover: deploy the committed archive, verify native jobs and completion
rows, publish the scheduler, activate verified timer/monitor pairs, verify the
frontend API proxy, then remove superseded Vercel schedules. Keep the previous
frontend deployment and archive for rollback. A 202 acknowledgement or held
lease never counts as completed-work acceptance.

Archive SHA-256: `1c0fe3bdfc86934080ec8d8cea2f1dcd2eb889b0f7430768ca5bf7877a8646a4`.
