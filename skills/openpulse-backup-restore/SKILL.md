---
name: openpulse-backup-restore
description: Check, change or use OpenPulse's database backups — the nightly Azure-to-S3 backup, the monthly restore test, retention and locks, and a real incident restore. Use when a backup alert fires, before risky database work, when changing backup code, or when data must be recovered.
---

# Backup and Restore

## What runs (enabled 4 Nov 2026)
- `job-openpulse-backup-prod`: nightly 01:00 UTC (03:00 SAST). One exported snapshot
  gives the dump (`pg_dump -Fc`, excluding `rescue_*` schemas), every table's row count,
  the security catalog (role attributes and memberships without passwords, Entra mappings,
  owners, effective ACLs, RLS flags, policies, function owners, default ACLs) and extension
  versions. Uploads `openpulse.dump`, `manifest.json` (schema `openpulse_backup_manifest_v2`)
  and `SHA256SUMS` (last, as the completion marker) to
  `s3://openpulse-backups-927120871028-afs1/azure-nightly/YYYY/MM/DD/<stamp>/`.
- `job-openpulse-restore-test-prod`: 03:00 UTC on the 1st of each month. Restores the
  newest backup into a throwaway PostgreSQL 17 (vector 0.8.2, PostGIS 3.6.4), recreates
  roles as NOLOGIN (Azure platform roles normalised), restores with ownership, and passes
  only with: every table count equal, zero restore errors and invalid indexes, the
  database-object security catalog equal, and every captured extension present at its
  version. It does **not** prove Entra logins, LOGIN attributes, per-role settings,
  credentials or full `security.cluster` parity, and it does not reject extra extensions:
  it is not a complete cluster recovery test.
- Each run that starts its script prints one JSON line (`backup_run` / `restore_test`) to
  `ContainerAppConsoleLogs`; platform startup failures may print nothing, so also check job
  execution status. Alerts: `alert-backup-failure` (failure lines, hourly over 6 h) and
  `alert-backup-heartbeat` (no backup success in 24 h) → openpulse1@gmail.com. Neither
  proves the monthly restore ran: check its freshness explicitly.
- Code: `azure/backup/` (`backup.sh`, `restore-test.sh`, `images/`, `deploy.sh` with stages
  preflight, registry, aws, deploy, dbgrant, run-backup, run-restore, enable) and
  `azure/infrastructure/backup-jobs.json`.

## Lessons already paid for
- Test restores with real data: a schema-only test missed the vector index builds that
  ran out of the container's small `/dev/shm`; the restore server uses
  `dynamic_shared_memory_type=mmap`.
- Compare effective privileges (`acldefault` for unset ACLs): `pg_dump` omits ACLs equal to
  the default.
- A change to the captured schema, catalog query or its normalisation needs a new backup
  before a restore comparison means anything; each manifest stays bound to the query it
  recorded.
- Restore job disk: 21 GB available, peak 10.9 GB on 4 Nov; watch `peak_disk_bytes`.

## Retention
Lifecycle per prefix: `azure-nightly/` and `azure-manual/` → Glacier Instant Retrieval at
once, expire after 90 days; `supabase-rescue-20261031/` expires 5 Nov 2027 (locked until
4 Nov 2027). Bucket default Object Lock: governance, 30 days. Writer and reader IAM users
cannot delete or bypass locks.

## Incident restore
Every step needs explicit scope: downloads, compute, creating a target server or
database, role/IAM changes, the restore, credentials and the cutover. Follow
`azure/backup/README.md` "Restore procedure" on an approved separate target first: verify
`SHA256SUMS`, recreate roles and Entra principals from `security.cluster`, restore with
ownership, require `security.objects_query` to equal `security.objects`, compare counts,
then test Data API and auth behaviour before an approved repointing of the Data API and
backend. Keep the current serving database and a rollback point until accepted.
Credentials (Data API keys, authenticator password) and Blob objects are not in the
database backup. Loading this skill never authorises a restore, retry or schedule change.
