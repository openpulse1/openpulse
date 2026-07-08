# Supabase Migrations Skill

**Purpose:** How to create and apply schema changes safely against the production Supabase project (ojmligvgxnliddutsxfu).

## When to apply
- Any DDL change (tables, columns, indexes, functions, policies)
- One-off data fixes
- Reconciling repo migrations with production state

## Naming and location
Files live in `supabase/migrations/` named `YYYYMMDDHHMMSS_short_description.sql`
(e.g. `20260707000001_add_geo_tags_to_articles.sql`). One concern per migration.
After adding a migration: `npx supabase db push` (CLAUDE.md rule).

## apply_migration vs execute_sql (Supabase MCP)
- `apply_migration` — DDL and anything that must be recorded in migration history.
- `execute_sql` — one-off DML/queries (backfills, data cleanup, verification SELECTs).
  Not recorded; never use it for schema changes or the repo drifts from production.

## The timestamp drift issue
Some production objects were created directly (hotfixes, MCP sessions) and only later
captured as repo migrations under **new** timestamps — e.g.
`20260701000001_create_knowledge_chunks.sql` documents a table that already existed in
production. Consequences:
- `npx supabase migration list` may show remote-applied timestamps that differ from file
  order; do not "fix" history by renaming applied migrations.
- Drift-capture migrations MUST be idempotent so re-applying them to production is a
  no-op (that file is the reference example).

## Idempotency requirements
Every migration should survive being run twice:
```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS public.knowledge_chunks (...);
ALTER TABLE articles ADD COLUMN IF NOT EXISTS province_tags text[] DEFAULT '{}';
CREATE INDEX IF NOT EXISTS articles_province_tags_idx ON articles USING GIN (province_tags);
CREATE OR REPLACE FUNCTION public.match_knowledge_chunks(...) ...;
```

## RLS on every new table — no exceptions
Standard pattern (from `20260316110000_add_narrative_shifts.sql`):
```sql
ALTER TABLE narrative_shifts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on narrative_shifts"
  ON narrative_shifts FOR ALL
  USING (true) WITH CHECK (true);
```
The service-role key bypasses RLS anyway; this policy documents intent while leaving
anon/authenticated access closed by default. Add explicit read policies only when the
client genuinely needs them (see `20260308100000_add_rls_policies.sql` for the
`public_read_*` / `authenticated_read_*` patterns).

## Function grants
Functions callable by server code need an explicit grant (from
`20260515193417_mdb_boundary_import_function.sql`):
```sql
GRANT EXECUTE ON FUNCTION public.import_mdb_boundary_feature(...) TO service_role;
```
Also set `set search_path to 'public'` on SECURITY-sensitive or `stable` SQL functions,
as `match_knowledge_chunks` does.

## Ordering: DDL before DML
If a migration both creates structure and seeds/backfills data, the DDL statements come
first in the same file. Prefer splitting large backfills out entirely — run them through
a batched, cron-protected API route instead (see the backfill pattern in geo-tagging.md)
so a slow UPDATE doesn't hold a migration transaction open.

## Verification after applying
1. `npx supabase migration list` — confirm the new timestamp shows as applied remotely.
2. Probe the object: a cheap `select` against the new column/function via `execute_sql`.
3. `npm run lint && tsc --noEmit` if any TypeScript types were updated to match.

## Common mistakes
- Non-idempotent DDL (`CREATE TABLE` without `IF NOT EXISTS`) breaking replays on drift.
- New table without `ENABLE ROW LEVEL SECURITY` — the security agent flags this.
- Editing an already-applied migration file instead of writing a new one.
- Using `execute_sql` for DDL "just this once" — that is exactly how the timestamp
  drift started.
- Forgetting `npx supabase db push` after committing the file (schema exists only in git).
