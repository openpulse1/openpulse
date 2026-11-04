---
name: openpulse-production-verify
description: Verify an authorized OpenPulse production release, configuration change or incident within its approved read scope — the changed Vercel or Azure artifact, routing, auth and scheduled-job evidence. Keeps paid answers, retries and production writes separate.
---

# Production Verification (read-only)

1. **The changed artifact**: for a frontend release, the Vercel production deployment for
   the pushed SHA is READY and holds openpulse.co.za, www and app (recorded 4 Nov). For a
   backend, scheduler, image or setting change, check that exact package, digest or
   setting instead. A previous READY deployment is a rollback candidate only once it is
   compatible with the current API, database and settings.
2. **Pages**: `https://www.openpulse.co.za/` and `https://app.openpulse.co.za/` return 200
   (`openpulse.co.za` 308-redirects to www first). Public pages: `/sign-in`, `/privacy`.
3. **Retired host**: download the pages and every `/_next/static/**.js` they reference;
   `ojmligvgxnliddutsxfu` must occur 0 times in those bytes. Record exactly what was
   scanned; this does not cover lazy or signed-in route bundles — say so.
4. **API routing**: `https://www.openpulse.co.za/api/status` answers from Azure
   (`x-openpulse-runtime: azure`) and refuses anonymous callers (401).
5. **Auth**: protected pages such as `/dashboard` redirect a browser-like request
   (`Accept: text/html`, `Sec-Fetch-Dest: document`) to Clerk sign-in. On 4 Nov a plain curl
   got 404 from `auth.protect()` (expected concealment); any other unexpected status, host
   or redirect is investigated, not explained away.
6. **Backend health**: App Service running the intended package; recent backend logs free
   of new 5xx bursts.
7. **Jobs**: compare the expected enabled, paused (entity discovery) and retired job set with
   recent executions; never enable a paused job to make a check pass. The latest
   `backup_run` success must be recent and match a job execution and an S3 manifest;
   check the monthly restore's freshness separately (openpulse-backup-restore).
8. **Record** results with numbers where the task allows (devlog for completed work).

Signed-in PULSE answers are a separate, paid acceptance step: they cost money and persist
history, so they need an approved question budget and the test account.
