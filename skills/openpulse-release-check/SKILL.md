---
name: openpulse-release-check
description: Verify an OpenPulse release candidate, isolate reviewed changes in a dirty worktree, prepare a gated commit, push or backend release, and inspect the deployment afterwards. Use before any commit/push/deploy decision. Preparation is not permission to commit, push or deploy.
---

# Release Verification

## Before
1. In `/home/lunga/openpulse` record HEAD, the real index, `git diff --cached | sha256sum`
   (must start `9b8160f5dade29f6`), the stash list hash (`b8b27dd13c136ff6`) and unrelated
   work. Record a candidate worktree's own index separately; it need not contain main's
   protected staged changes.
2. Define the exact candidate (file list or patch). Test it in an isolated worktree when
   main is dirty; whole-tree tests do not prove a smaller candidate. Compare the tested
   tree with the exact intended commit tree.
3. Validate by change type. Documentation-only: content, path and link checks. Production
   code: relevant tests **sequentially and alone** (never beside `tsc` or `eslint`; load
   caused false 5-second timeouts), then `npx tsc --noEmit`, scoped `eslint` and the
   production build; compare with baseline warnings.
4. Scan for secrets, tenant fallbacks, auth bypasses and the retired Supabase host
   (`ojmligvgxnliddutsxfu`) with scoped searches plus call-path reading.

## Commit and push
- Only on the founder's "commit it" / explicit push instruction.
- Commit with the temporary-index method (openpulse-commit-and-devlog); never `--no-verify`
  on main's real index, never stage whole directories, reset or clear stashes.
- Inspect the full outgoing range before pushing. Pushing `main` deploys Vercel
  production automatically.

## Releases
- Frontend (recorded 4 Nov): Vercel project `openpulse` (team `open-pulses-projects`),
  production from `main`; aliases openpulse.co.za, www, app; region iad1.
- Backend: Azure App Service `app-openpulse-backend-prod`, released separately from a
  built package; Vercel's `/api/*` rewrites to it.
- Rollback: keep a specific previous frontend deployment and backend package whose API,
  database, public build settings and auth contracts are still compatible — READY alone is
  not enough. Rolling back is itself a production change needing approval.
- `NEXT_PUBLIC_*` values are inlined at build time: rebuild each artifact that reads the
  changed value; runtime-only settings need no rebuild.

## After
Correlate the changed artifact (frontend SHA → deployment ID → aliases, or backend
package, scheduler or image digest) with its source, then run the checks authorized for
that target (openpulse-production-verify); record any check outside scope as pending.
Report prepared, committed, pushed, deployed and behaviourally verified separately. PULSE
requests cost money and persist history: they are not read-only checks.
