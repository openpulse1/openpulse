-- Harden public database privileges.
--
-- Closes unauthenticated RPC execution and latent public mutation privileges
-- while preserving intentional public read access and every service-role path
-- the application depends on.
--
-- Authored against live production state (PostgreSQL 17.6, project
-- ojmligvgxnliddutsxfu). Privileges captured before writing:
--
--   Functions (all SECURITY INVOKER, owner postgres, one overload each):
--     public.match_knowledge_base(vector, double precision, integer)
--     public.match_knowledge_chunks(vector, text, integer, integer)
--     public.match_pmg_content(text, integer)
--   ACL on all three:
--     {=X/postgres, postgres=X/postgres, anon=X/postgres,
--      authenticated=X/postgres, service_role=X/postgres}
--
--   Tables (RLS enabled, force-RLS off, owner postgres):
--     articles, entities, knowledge_chunks, narrative_shifts, rss_feeds,
--     sentiment_scores, social_posts, youtube_videos
--   ACL on all eight:
--     anon + authenticated = arwdDxtm (SELECT, INSERT, UPDATE, DELETE,
--     TRUNCATE, REFERENCES, TRIGGER, MAINTAIN). No PUBLIC grants exist on
--     any of these tables; the FROM public clauses below are defensive no-ops.
--
--   access_requests is already least-privileged (postgres + service_role only)
--   and is deliberately not touched by this migration.
--
-- Every statement is REVOKE or GRANT, both idempotent in PostgreSQL. No
-- policy, function body, function signature, or table definition changes.

-- ---------------------------------------------------------------------------
-- 1. Retrieval RPCs become service_role-only.
-- ---------------------------------------------------------------------------
-- Every call site in the application uses the service-role client
-- (lib/knowledge/search.ts, scripts/run-harness.ts), so removing PUBLIC, anon
-- and authenticated EXECUTE costs no application capability. It removes an
-- unauthenticated caller's ability to invoke vector and full-text scans
-- directly. These functions are SECURITY INVOKER, so service_role keeps its
-- existing effective access unchanged.

revoke execute on function public.match_knowledge_base(vector, double precision, integer)
  from public, anon, authenticated;
grant execute on function public.match_knowledge_base(vector, double precision, integer)
  to service_role;

revoke execute on function public.match_knowledge_chunks(vector, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.match_knowledge_chunks(vector, text, integer, integer)
  to service_role;

revoke execute on function public.match_pmg_content(text, integer)
  from public, anon, authenticated;
grant execute on function public.match_pmg_content(text, integer)
  to service_role;

-- ---------------------------------------------------------------------------
-- 2. knowledge_chunks: remove the public surface entirely.
-- ---------------------------------------------------------------------------
-- RLS is enabled with zero policies, so anon and authenticated already read
-- and write nothing through PostgREST. The table-level grants are latent
-- rather than harmless: TRUNCATE is not governed by row security, and any
-- policy added later would silently activate the remaining privileges.
-- The table is served exclusively via service_role (lib/knowledge/store.ts,
-- lib/knowledge/search.ts), so no SELECT grant is preserved here.

revoke all privileges on table public.knowledge_chunks
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Public-read tables: keep SELECT, drop every write privilege.
-- ---------------------------------------------------------------------------
-- These tables carry deliberate "public read" SELECT policies (see
-- 20260701141942_lock_down_client_tenant_rls_policies.sql, which kept
-- narrative_shifts readable as monitoring data). SELECT stays granted so those
-- policies keep functioning for unauthenticated readers. The write privileges
-- are removed: they are currently masked only by the absence of a permissive
-- write policy, and TRUNCATE is not masked by row security at all.

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.articles from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.entities from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.rss_feeds from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.sentiment_scores from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.social_posts from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.youtube_videos from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.narrative_shifts from public, anon, authenticated;
