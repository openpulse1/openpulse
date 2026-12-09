---
name: openpulse-db-change
description: Review, prepare or execute an approved change to OpenPulse's Azure Postgres — schema migrations, data repairs, rehearsal restores, bulk loads, staging-schema removal. Use for database-change code and plans as well as execution; offline review, rehearsal and production apply stay separate, and nothing connects to a database just because a migration file is in scope.
---

# Database changes on Azure

## Targets (recorded 4 Nov 2026; verify before acting)
- Server `pg-openpulse-primary-prod` (PostgreSQL 17), production database `openpulse`
  (3,780 MB on 4 Nov). Private endpoint plus one workstation firewall rule.
- `openpulse_rehearsal`: planned separate database on the same server (3.7 milestone 1
  creates it from the latest backup). Creating, restoring or replacing it is a server write
  needing approval; never overwrite existing rehearsal work.
- The retired Supabase project is never a write target.

## Connecting (only for an approved operation)
Pick the database for the operation: `openpulse_rehearsal` for rehearsals, `openpulse`
only for an approved production change, `postgres` only for Entra principal
administration (`pg_catalog.pgaadauth_create_principal_with_oid`).
```bash
set +x; : "${DB:?set DB to openpulse_rehearsal, openpulse or postgres}"
docker image inspect postgres:17-alpine >/dev/null   # no implicit pull
tok=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv) || exit 1
[ -n "$tok" ] || { echo "no token"; exit 1; }; export PGPASSWORD=$tok; unset tok
trap 'unset PGPASSWORD' EXIT
docker run --rm -i -e PGPASSWORD postgres:17-alpine psql \
  "host=pg-openpulse-primary-prod.postgres.database.azure.com dbname=$DB user=openpulse1@gmail.com sslmode=require connect_timeout=15 options='-c statement_timeout=600000'" \
  -X -v ON_ERROR_STOP=1
```
Read-only probes run inside `begin read only` with a statement timeout.

## Data API (application path)
PostgREST behind nginx, request bodies up to 8 MB (staging embeddings make rows large);
URL-hash lookups were measured safe at 200 per request — other key shapes need their own
size check. Roles `anon`, `authenticated`, `service_role`; keys in Key Vault
(`openpulse-api-anon-key`, `openpulse-api-service-role-key`), resolved at run time.

## Rules
1. Each migration and production write needs Lunga's approval for that change. Rehearsal
   first, production second.
2. Choose the method by operation:
   - Transactional schema/data changes: the same guarded SQL on rehearsal, then one
     production transaction that asserts the expected state before and after
     (`do $$ … raise exception … $$`) and rolls back on any failed assertion; a rolled-back
     dry run on production is allowed for exact restores like the Madlanga one.
   - Not covered by rollback: database creation, `concurrently` indexes, sequence use,
     external effects. Restores and large loads need a staged plan, a verified backup,
     bounded commits and a resumable journal.
3. Before rehearsal, prove the migration in a throwaway local Postgres: a
   `__tests__/*-db.test.ts` that is skipped unless its `*_DB_TEST=isolated-local` variable is
   set, starts `postgres:17-alpine` with `--network none` and tmpfs, applies the real
   migration file and checks the old and new behaviour, the grants and the runner's probe.
   Where application code writes the rows, feed it that code's real output (see
   `__tests__/tabular-chunk-provenance-db.test.ts`). Break the migration once by hand and
   confirm the test fails, then restore it and re-check the pinned hash.
4. Measure before and after (counts, digests); record both in the devlog.
5. Never evade a guard by relabelling rows or disabling triggers.
   - `knowledge_chunks` release-format rows need bound enrichment (`ENRICHMENT_REQUIRED`);
     use openpulse-document-release.
   - A legacy-row restore is its own approved operation: prove the source dump, reviewed
     manifests, original IDs, content and provenance hashes, embeddings, promoted run
     bindings and absence of conflicts; insert runs before chunks and compare every row
     afterwards. The 98 Madlanga chunks are the precedent, not blanket permission.
   - `entity_authority_bindings` need proof (`CANONICAL_AUTHORITY_PROOF_REQUIRED`).
6. Migrations in `supabase/migrations/YYYYMMDDHHMMSS_name.sql` (historical folder name):
   additive and idempotent where possible; ownership, RLS, policies and SECURITY DEFINER
   search paths explicit; grant each Data API role only what its interface needs
   (publication and cleanup functions stay service-only); `notify pgrst, 'reload schema'`
   after DDL the Data API must see.
7. Bound every write loop and watch CPU and storage (an unbounded scanner once wrote
   2.5 million rows).
8. Before a destructive step: confirm backup coverage for the actual target (the nightly
   backup excludes `rescue_*`), keep a verified dump in S3 (`azure-manual/`), list the
   exact targets and any outside dependencies (ignoring the target's own `pg_toast`),
   then a typed `yes`.
9. Scripts follow the plan/apply pattern (openpulse-azure-ops).

## After a change (within the approved scope)
Verify changed schema, rows and grants directly against the expected state; check the
affected Data API paths allow and refuse what they should (anonymous reads of
`knowledge_chunks` are refused with 42501). A live PULSE answer is a paid call needing its
own approval. The next backup's restore test confirms recoverability, not correctness.
