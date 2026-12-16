# Knowledge index rollout

This is a write-only mirror for B2. PULSE continues reading Postgres. The source scope matches the R0 load, with a non-null embedding and classification_status <> 'rejected'. The index stores source_provenance as a JSON string. Parse it when adapting Search results to citation metadata. Existing embeddings are copied without a model call.

## Approval sequence

Each numbered step needs a separate founder yes. Use the reviewed commit and the production subscription. Stop on any unexpected resource, source discrepancy, authorization failure or partial result.

1. **Yes — preflight and rehearsal.** Check the target subscription, Search service srch-openpulse-prod, backend identity and available capacity. Verify backup and restore coverage. Apply supabase/migrations/20261216090000_knowledge_index.sql in a transaction on rehearsal with ON_ERROR_STOP. Verify insert, update, hard delete, rollback, RLS and role access. Verify the service Data API exposes the two RPCs. Ordinary caller roles must be denied.
2. **Yes — production migration.** Verify database openpulse on pg-openpulse-primary-prod. Use the same checked file in a single transaction with ON_ERROR_STOP. Verify the trigger, policies, service-only RPCs and empty initial cursor state. Leave the automatic production list alone. Capture must precede the first rebuild.
3. **Yes — index and alias.** Run `azure/search/index.sh plan` using a signed-in operator with schema permissions. Inspect both resources, then run `azure/search/index.sh apply`. Type yes separately for kc-v1 and knowledge. Run plan again. A conflicting schema or alias stops the script. It never moves an existing alias.
4. **Yes — founder grant.** Run `azure/search/grant.sh plan kc-v1`, then `azure/search/grant.sh apply kc-v1` and type yes. Repeat plan after propagation. Confirm the backend system identity has Search Index Data Contributor only at the intended index scope. No Search key is required.
5. **Yes — backend deployment.** Follow [the native backend release procedure](../backend/README.md#build-and-deploy) for app-openpulse-backend-prod. Confirm an unauthenticated POST returns 401. Use the existing cron secret through a private client for all following POSTs. Never place it in the URL, arguments or logs. The physical target defaults to kc-v1. Keep the scheduler setting KNOWLEDGE_INDEX_ENABLED absent or false.
6. **Yes — bootstrap.** POST `/api/cron/knowledge-index?mode=rebuild&index=kc-v1` to the native backend. While next_after is a UUID, append `&after=<next_after>` to the original URL and repeat. Record successful page counts. On error, retry the last request. Upload replaces each document completely. Only a healthy response with null next_after completes the scan. A lease skip requires a later retry.
7. **Yes — catch up and verify.** POST `/api/cron/knowledge-index?mode=sync` until healthy. POST `/api/cron/knowledge-index?mode=reconcile` and check missing, orphans and residual diff_count. Reconciliation can delete orphan documents. Allow for Search visibility delays and repeat until a fresh comparison reports all three zero. Check database eligibility counts, citation round trips and a sample of content updates independently. ID parity alone cannot detect wrong content.
8. **Yes — scheduler deployment.** Follow [the scheduler ZIP procedure](../scheduler/README.md) for func-openpulse-scheduler-prod. Keep KNOWLEDGE_INDEX_ENABLED false. Verify both new timers are absent. Verify APP_BASE_URL points to the native backend and cron credentials agree without exposing them.
9. **Yes — monitoring template.** Run `az deployment group what-if` on azure/infrastructure/job-monitoring.json in rg-openpulse-scheduler-prod with all existing production parameters preserved and knowledgeIndexEnabled=false. Inspect every change. With approval apply the identical incremental deployment. Confirm alert-knowledge-index-health is disabled.
10. **Yes — timers.** Set KNOWLEDGE_INDEX_ENABLED=true on the scheduler. Restart it and POST syncfunctiontriggers on the Function App ARM resource with api-version=2023-12-01. List functions and confirm knowledgeIndexSync every 15 minutes and knowledgeIndexReconcile at 00:40 UTC (02:40 SAST). Verify actual scheduler_run successes, lag_seconds, batches and reconciliation counts in AppTraces. The sync timer reports the last known difference and its age.
11. **Yes — alert activation.** Repeat the reviewed what-if and incremental apply with knowledgeIndexEnabled=true and other parameters unchanged. Check the action group. The rule evaluates every 15 minutes for two hours without a successful sync or a recorded unresolved gap aged at least 24 hours.

To pause, disable the scheduler flag, restart and sync triggers. The authenticated manual route remains available. Keep capture running. Until the separately approved retention rollout below, the log is append-only. Monitor its growth.

For B6, provision the separately reviewed next schema, scope the grant to that index, and pass the same explicit index to rebuild, sync and reconcile. A cursor is independent per physical index. Coordinate a final catch-up, KNOWLEDGE_INDEX_NAME on the backend and the separately approved alias move. Neither B2 script performs that cutover.

## Bounds

A five-minute database lease covers each run. The backend limits work to 200 seconds. Rebuild uses UUID keyset pages of 200 documents. The ID scan uses 1,000 per database page. Search reads only sorted IDs with bounded skip paging for the current corpus. It fails closed above the 100,000 skip limit. Review paging before reaching that size. Document writes are bounded by 1,000 actions and 15 MB, with smaller lookup groups for the Data API. A partial batch never advances the change cursor.

Run the offline database test with `KNOWLEDGE_INDEX_DB_TEST=isolated-local node_modules/.bin/vitest run __tests__/knowledge-index-db.test.ts` and the local postgres:17-alpine image already available.

## B5 offline shadow report

After a separately approved release of the single-line JSON loggers, export
the following query as a JSON array of objects. Set the Logs time picker to
cover the entire interval. Use complete SAST days within the shadow window.
Check export limits and row counts before analysis. A truncated export can
bias both gates. Old multiline object logs cannot be paired reliably.

```kusto
let endUtc = startofday(now() + 2h) - 2h;
AppServiceConsoleLogs
| where TimeGenerated >= endUtc - 14d and TimeGenerated < endUtc
| where _ResourceId endswith "/sites/app-openpulse-backend-prod"
| where ResultDescription contains_cs "[knowledge/search] shadow"
    or ResultDescription contains_cs "[knowledge/rerank]"
| project TimeGenerated, ResultDescription
| order by TimeGenerated asc
```

Run locally with Node 22.16.0 and a fresh private destination.

```sh
node_modules/.bin/tsx scripts/retrieval/shadow-report.ts export.json results
(cd results && sha256sum -c SHA256SUMS)
```

The report counts search events, not unique conversations. Each reason rate
uses all attempts on that path. Only shadow reranks count. Timings include
failed attempts. Percentiles use nearest rank. On successful nonempty pairs,
top-1 compares the first IDs and top-5 divides the intersection by the larger
returned set size (up to five). Probability spread is max minus min within
each scored rerank. IDs and raw messages stay out of the report.

Proposed gates per observed day and overall are search fallback below 1%
and projected added p95 at most 250 ms (one sixth of the 1,500 ms index
timeout). On success charge positive index minus Postgres time, with no
credit for speedups. On fallback charge the entire index attempt before
Postgres. Shadow runs concurrently. This estimate excludes reranking, keyword
savings and end-to-end effects. The two streams lack a common request key.
Missing searches fail both gates. Days without events are absent. Independently
verify 14 complete days of real traffic, weekly differences and the keyword
experiment before any cutover. No gate authorizes a flag change.

## Change-log retention rollout

Each step requires its own founder yes. Stop on drift or failed verification.

1. After B2, verify backups, restore coverage, the cursor inventory and the
   migration hash. Apply `supabase/migrations/20261216180000_knowledge_index_retention.sql`
   on `openpulse_rehearsal` with `psql -X -v ON_ERROR_STOP=1 -1 -f` followed by
   that path. Check role access and test two cursors with rollback-only fixtures.
2. Apply the identical file once on verified production database `openpulse`
   with the same transaction options. Verify function definition, owner,
   empty search path, role grants and schema cache without invoking cleanup.
3. Approve the backend release and obtain explicit approval for recurring
   pruning before deploying with any active reconcile caller. Every healthy
   reconciliation with time left can remove up to 1,000 entries older than
   168 hours strictly below the slowest physical cursor. No cursors means
   zero removals. Verify the first approved run's `pruned` count, retained
   boundary and lag. Monitor growth if ingress exceeds cleanup capacity.

For local isolation use `KNOWLEDGE_RETENTION_DB_TEST=isolated-local node_modules/.bin/vitest run __tests__/knowledge-retention-db.test.ts`.
The separate read-only `scripts/retrieval/rejected-parity.sql` inventories
eligibility. A null returnable count requires reviewing the installed RPC
against the July migration before drawing a conclusion.
