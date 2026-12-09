---
name: openpulse-azure-ops
description: Operate OpenPulse's Azure production (backend App Service, Data API, scheduler Function App, Postgres, Blob, Key Vault, Container Apps backup jobs, Foundry models) safely. Use for any Azure read, change, incident or ops script, and when writing scripts that Lunga, the chief engineer or the reviewer will run.
---

# Azure operations

## Resource map (recorded 4 Nov 2026 from `az resource list`; verify IDs before acting)
Resource group `rg-openpulse-scheduler-prod`, South Africa North.

| Resource | Role |
|---|---|
| `app-openpulse-backend-prod` (plan `plan-openpulse-backend-prod`, B2) | Next.js backend; Vercel rewrites `/api/*` here; responses carry `x-openpulse-runtime: azure` |
| `app-openpulse-dataapi-prod` | PostgREST Data API (nginx sidecar: 32k headers, 8 MB bodies) |
| `func-openpulse-scheduler-prod` (Flex Consumption) | scheduled jobs calling backend routes with the cron secret |
| `pg-openpulse-primary-prod` | PostgreSQL 17 via private endpoint `pe-openpulse-postgres-prod` |
| `stopenpulseschedprod` | Blob containers `briefs`, `official-source-archive` (backend managed identity) |
| `kv-openpulse-scheduler` | runtime secrets (RBAC model); every backend credential is a Key Vault reference (`backend-<setting>` secrets, per-secret read for the backend identity) except the public Clerk publishable key; never print values |
| `redis-openpulse-cache-san` (Redis Enterprise, South Africa North) | data cache used by the backend; `azure/backend/README.md` still names an older France Central cache — the live list is authoritative |
| `cae-openpulse-backup-prod`, jobs `job-openpulse-backup-prod` / `job-openpulse-restore-test-prod`, registry `acropenpulsebackupprod` | nightly backup and monthly restore test |
| `log-openpulse-scheduler-prod`, `appi-openpulse-scheduler-prod`, action group `ag-openpulse-cost-alerts` (openpulse1@gmail.com) | logs and alerts |
| `di-openpulse-documents-prod` | Document Intelligence |
| Models: `rg-openpulse1-api` (see openpulse-cloud-spend-and-models) | |

Practice VM `rg-practice-hermes` is a side project: leave it.

## Reading
- Logs: Log Analytics (`az monitor log-analytics query -w <customerId>`); container job
  output in `ContainerAppConsoleLogs`, platform events in `ContainerAppSystemLogs`.
  For App Service, check its diagnostic settings first; on 4 Nov its sidecar container logs
  were not reaching Log Analytics, so use the log stream/Kudu for those.
- App settings: list names only (`--query "[].name"`); values via Key Vault references.
- Costs: Cost Management query API per resource (see openpulse-cloud-spend-and-models).

## Changing
- Every change needs Lunga's explicit approval for that change; incidents included.
- Scheduler: check a function's registration and trigger state first. When a newly
  enabled or redeployed function is not registered, restart the app and run
  `syncfunctiontriggers`, then confirm it is listed and that a scheduled run succeeds.
  A disabled timer does not disable the route it calls. The four entity discovery jobs
  stay paused until Phase 3.7 milestone 3.
- ARM changes: run `az deployment group what-if` with the exact template, parameters and
  group intended for apply, and read the changes, not just the symbols: unexpected
  modifications, unknown impacts or deletions mean stop. Applying is a separate approval.
- Registering a resource provider (`az provider register -n <namespace> --wait`) is a
  subscription-level write: include it in the approved scope.
- This workstation's Docker uses Docker Desktop's Windows credential helper, which WSL
  cannot run; for registry logins use a temporary `DOCKER_CONFIG` containing `{}`, removed
  on exit.

## Ops scripts (runnable by any operator)
- Location: `~/openpulse-evidence/ops-YYYYMMDD/<name>.sh` (private) or in the repo when
  reusable.
- New scripts: `plan` mode does authorized reads only; `apply` re-checks preconditions and
  asks `type yes` before each destructive step. `set -euo pipefail`, `set +x`, `umask 077`,
  absolute paths, idempotent re-runs (detect what already exists).
- Existing exception: `azure/backup/deploy.sh` is a staged runner (preflight, registry, aws,
  deploy, dbgrant, run-backup, run-restore, enable), not plan/apply. Each stage needs its
  own authorization; preflight does cloud reads and writes the local state file; only
  deploy and enable ask for `yes`.
- Credentials come from the operator's `az`/`aws` session or Key Vault at run time, into
  variables or owner-only temp files removed by an exit trap; never echo them, never pass
  them as command-line arguments.
- A guard that stops before any change is a refusal, not a success: report it as such.
  If something partly applied, record exactly what changed before retrying.
- When telling Lunga to run one: one command at a time, no `!` prefix in his terminal,
  the read-only mode first where the script has one, and he types `yes` himself (pasted blocks answer prompts
  with empty lines).
- Record the outcome in the devlog and the evidence folder (`SHA256SUMS`).
