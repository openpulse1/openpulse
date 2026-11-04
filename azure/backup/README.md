# Nightly backup to AWS and monthly restore test

Status: **draft for review, not deployed.** Template `azure/infrastructure/backup-jobs.json`,
scripts `azure/backup/backup.sh` and `azure/backup/restore-test.sh`.

## What it does

- **Nightly at 03:00 SAST** (`job-openpulse-backup-prod`): a Container Apps job inside
  `vnet-openpulse-dataapi-prod` (new subnet `backup-jobs`, 10.83.0.96/27) connects to
  `pg-openpulse-primary-prod` through its private endpoint with the user-assigned identity
  `id-openpulse-backup-prod`, takes one exported snapshot, dumps every schema except the
  temporary `rescue_*` staging schemas, records the row count of every table **in the same
  snapshot**, and uploads `openpulse.dump`, `manifest.json` and `SHA256SUMS` to
  `s3://openpulse-backups-927120871028-afs1/azure-nightly/YYYY/MM/DD/<timestamp>/`.
  The bucket's Object Lock (GOVERNANCE, 30 days) and lifecycle (Glacier IR, 90-day expiry)
  apply. The script never deletes.
- **Monthly on the 1st at 05:00 SAST** (`job-openpulse-restore-test-prod`): downloads the
  latest backup, checks its SHA256SUMS, restores it into a throwaway PostgreSQL 17 with
  pgvector and PostGIS inside the job container, creates the roles named in the manifest,
  and compares every table's count with the manifest. It also rebuilds the cluster roles
  (attributes and ADMIN/INHERIT/SET memberships, never passwords) from the manifest's
  security catalog, restores *with* ownership, and requires the restored owners, ACLs,
  RLS flags, policies, function owners/SECURITY DEFINER, default ACLs and extension
  versions to equal the catalog captured in the backup snapshot. Pass also requires a
  zero native restore exit status, a valid nonempty manifest and every expected table
  checked. Credentials, Blob objects and Azure platform roles remain outside this test.
- Each run prints one JSON line (`backup_run` / `restore_test`). `alert-backup-failure`
  fires on any failure line; `alert-backup-heartbeat` fires when no successful backup was
  logged in 24 hours. Both are created disabled (`jobsEnabled=false`) until the first
  manual run passes.

## Evidence from the first manual run (3–4 November 2026)

- Full dump from the workstation: 916 MB, SHA256 `f3f15e6b…`.
- Restored into an empty PostgreSQL 17 (pgvector 0.8.0, PostGIS 3): 54 of 54 tables; 50
  exact; the other 4 differed only by rows written live between the dump and the
  production count (the nightly job removes that gap with the exported snapshot). All
  51,705 knowledge chunks with embeddings, zero invalid indexes, exact and HNSW vector
  search agree, zero masked-ID matches.
- The Supabase image `public.ecr.aws/supabase/postgres:17.6.1.009` crashed loading
  `knowledge_chunks` (backend exit code 2); the plain pgvector image did not. The restore
  test therefore uses `pgvector/pgvector:0.8.0-pg17`.

## Decisions for review (must be settled before deployment)

1. **RLS-forced table.** PostgreSQL 17 supports non-admin BYPASSRLS. The current Entra
   admin is NOBYPASSRLS; do not assume its azure_pg_admin membership authorizes this
   attribute grant. Use an approved administrator that can grant BYPASSRLS (the existing
   break-glass role has it), and verify the resulting attributes before the first backup.
   Do not exclude RLS table data. The review inventory lists all 53 protected tables.
    `openpulse_ops.entity_alias_correction` has FORCE ROW LEVEL
   SECURITY, so pg_dump refuses it (correctly) unless the dumping role bypasses RLS. The
   first manual run excluded its data. Options: (a) give the backup role `BYPASSRLS` if
   Azure Database for PostgreSQL permits it for an Entra principal; (b) add a
   `FOR SELECT TO "id-openpulse-backup-prod" USING (true)` policy on each RLS table and run
   pg_dump with `--enable-row-security`. Option (a) is simpler; it must be verified on the
   server. Every public table with RLS needs the same treatment for a non-owner role.
2. **Postgres grants for the identity**: the Entra admin creates the mapped principal;
   an authorized administrator with BYPASSRLS grants that attribute. No password is created.
   `select * from pgaadauth_create_principal_with_oid('id-openpulse-backup-prod', '<UAMI principalId>', 'service', false, false);`
   `alter role "id-openpulse-backup-prod" bypassrls;`
   `grant pg_read_all_data to "id-openpulse-backup-prod";` plus the RLS decision above.
   `pg_read_all_data` does not bypass RLS.
3. **AWS credentials.** Create an access key for the upload-only IAM user (PutObject,
   AbortMultipartUpload, ListMultipartUploadParts, ListBucket) and store it in Key Vault as
   `openpulse-backup-aws-key-id` / `openpulse-backup-aws-secret`. Create a separate
   read-only user (GetObject, GetObjectVersion, ListBucket, ListBucketVersions) for the restore test, stored as
   `openpulse-backup-aws-ro-key-id` / `openpulse-backup-aws-ro-secret`. Secrets are never
   printed. Object Lock protects retained object versions; it does not prevent a writer
   from creating a new version at the same key. Do not grant delete or governance-bypass
   permissions. Record version IDs for incident recovery. Bucket/IAM settings require
   a separately authorized read-only check; they were not checked by this code review.
4. **Key Vault access model.** The template grants `Key Vault Secrets User` through Azure
   RBAC. If `kv-openpulse-scheduler` uses access policies instead, add an access policy for
   the identity.
5. **Egress.** The environment is internal. The jobs need outbound HTTPS to Docker Hub,
   Alpine/Debian package mirrors and S3 (af-south-1). With no UDR on the subnet, default
   outbound is provided by Container Apps. Internal ingress does not disable egress.
   DNS and HTTPS are configured to work, but must be tested from a future manual job;
   the environment does not exist yet. Runtime package installs are removed in favor
   of reviewed images; default Debian apt sources must not be assumed to use HTTPS.
6. **Cost.** Consumption profile, billed per second: roughly 30–60 minutes nightly at
   1 vCPU / 2 GiB and one monthly 1–3 hour run at 2 vCPU / 4 GiB. S3 storage at Glacier IR
   rates for about 90 nightly dumps of ~1 GB at 90-day retention, plus transfer, requests,
   logs, restore compute and any managed networking charges. Recalculate before approval.

## Restore procedure (real incident)

1. Pick the backup in S3; download `openpulse.dump`, `manifest.json`, `SHA256SUMS`;
   run `sha256sum -c SHA256SUMS`.
2. Target: a new Azure Database for PostgreSQL 17 (or the repaired server). Match the
   captured extension versions, schemas and application-required preload settings.
   Current installed extensions: vector 0.8.2, PostGIS 3.6.4, pg_stat_statements 1.11,
   pgcrypto 1.3, uuid-ossp 1.1 and plpgsql 1.0. The original vector 0.8.0 image differs.
   pg_trgm and unaccent are not currently installed. Recheck this inventory at backup time.
3. The Data API needs `anon`, `authenticated`, `service_role` and `authenticator`; all are
   in the security catalog (step 4).
4. Recreate roles from `manifest.json` `security.cluster`: attributes, memberships with
   ADMIN/INHERIT/SET options and per-role settings. Recreate Entra principals from
   `entra_labels` with `pgaadauth_create_principal_with_oid` (object IDs, no secrets);
   Azure platform roles already exist on a new server and must not be copied. Then
   `pg_restore -d openpulse --exit-on-error -j 2 openpulse.dump` *with* ownership, and run
   `security.objects_query` against the result: it must equal `security.objects`
   exactly (the monthly test proves this path). Do not rely on rerunning repository
   migrations to reconstruct production security. Credentials/JWTs (Data API keys,
   authenticator password) and Blob objects are outside this logical database backup.
5. Compare every table count with `manifest.json`; then point the Data API and backend
   settings at the restored server and run the B2b security checks.

## Deployment order (after review and founder approval)

1. Settle decisions 1–5; create the AWS keys and Key Vault secrets.
2. Build the images with `images/build.sh <registry>` (bases pinned by digest; the
   restore image refuses to build unless vector 0.8.2 and PostGIS 3.6.4 are installed),
   push them, and deploy the template with jobsEnabled=false and both image digests;
   both jobs must actually be Manual and alerts absent until validation completes.
   Give the backup and restore jobs separate managed identities with secret-scoped
   Key Vault Secrets User grants (two AWS secrets each); no vault-wide grant.
   Measure peak scratch usage: the backup has 4 GiB and the restore job 8 GiB of
   ephemeral storage; restored data, indexes, dump, WAL and build spill must all fit.
3. Run the Postgres grants.
4. Start one manual backup execution; confirm the S3 objects, manifest and SHA256SUMS.
5. Start one manual restore-test execution; it must pass.
6. After both manual jobs pass and current log records/alert queries are verified,
   redeploy with jobsEnabled=true to schedule jobs and enable both alerts. Also verify
   that a platform startup failure is observable and a missed monthly restore is detected;
   the nightly heartbeat alone does not prove either. A review is not deployment approval.
