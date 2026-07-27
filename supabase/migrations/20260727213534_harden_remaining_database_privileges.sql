-- Harden the remaining database privileges.
--
-- Completes the work started in 20260727021800 (three retrieval RPCs and the
-- first eight tables) and 20260727190849 (read-only Data API roles). This
-- migration removes the standing grants that the Data API guard currently
-- masks, so the database is least-privileged on its own rather than only
-- behind PostgREST.
--
-- WHY THIS IS NOT REDUNDANT WITH THE D.2A GUARD
--
-- The guard blocks Data API *writes*. It does not restrict reads, and it is a
-- PostgREST-layer control rather than a database one. Two exposures survive it:
--
--   1. Reads. The Supabase Auth signup endpoint is open on this project
--      (GET /auth/v1/settings reports "disable_signup": false), so anyone can
--      register and obtain a genuine `authenticated` JWT even though the
--      application authenticates with Clerk and never issues one. Any policy
--      granting SELECT to `authenticated` or to `public` is therefore reachable
--      by an outsider today. temporal_baselines is the clearest case: its
--      authenticated_read policy returns nothing to `anon`, which made it look
--      inert, but it returns the whole table to a self-registered account.
--
--   2. Defence in depth. Table grants are the database's own control. Relying
--      on a request-layer hook as the only barrier means any change to that
--      hook, or any access path that does not traverse it, re-opens everything.
--
-- SCOPE
--
-- Touches:     28 application tables, 3 application trigger functions, and the
--              default privileges for objects created by `postgres` in public.
-- Does not touch: spatial_ref_sys, PostGIS/vector functions, any other
--              extension-owned object, supabase_admin default privileges, the
--              seven intentionally public-read tables, access_requests,
--              knowledge_chunks, the D.2A guard, any service-role policy, or
--              any application code.
--
-- APPLICATION IMPACT: none expected. Every caller of every table below uses a
-- server-side service_role client (verified in Phase D.1: lib/supabase/client.ts
-- is the only anon-key client and has zero importers; all other createClient
-- sites use the service-role key). service_role is unaffected throughout.
--
-- Captured state, verified against production immediately before authoring:
--   * All 28 tables: owner postgres, RLS enabled, anon and authenticated each
--     hold arwdDxtm (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES,
--     TRIGGER, MAINTAIN). No PUBLIC grant exists on any of them, so the
--     FROM public clause below is a defensive no-op.
--   * The three trigger functions: owner postgres, SECURITY INVOKER, ACL
--     {=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X}.
--   * postgres default privileges in public grant anon and authenticated
--     arwdDxtm on tables, SELECT/UPDATE/USAGE on sequences, and EXECUTE on
--     functions.

-- ---------------------------------------------------------------------------
-- 0. Preconditions. Fail before changing anything if state has drifted.
-- ---------------------------------------------------------------------------
-- These checks verify the exact captured state, not merely that the objects
-- exist. The reason is rollback fidelity rather than apply safety: REVOKE and
-- DROP POLICY are idempotent, so applying against drifted state would be
-- harmless, but the rollback restores a specific privilege set to a specific
-- list of objects. If the real pre-change state differed from what was
-- captured, rolling back would grant more (or less) than existed before. So
-- every assumption the rollback depends on is asserted here.
--
-- Privilege checks read pg_class.relacl / pg_proc.proacl through aclexplode
-- rather than has_table_privilege / has_function_privilege. Those functions
-- return true when a privilege is reachable through PUBLIC or role
-- inheritance, which cannot distinguish a direct grant from an inherited one --
-- exactly the distinction the rollback depends on.
--
-- Every assertion below was executed standalone against production before
-- being embedded, and returned the expected value.

do $$
declare
  n_tables integer;
  n_anon   integer;
  n_auth   integer;
  n_sr     integer;
  n_pub    integer;
  n        integer;
  expected_table_privs constant text :=
    'DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE';
begin
  -- 0.1 The D.2A guard must be present and unmodified: exact zero-argument
  -- signature, owned by postgres, SECURITY INVOKER, empty search_path, and
  -- executable by exactly postgres/anon/authenticated/service_role with no
  -- PUBLIC grant.
  select count(*) into n
  from pg_proc p
  where p.oid = 'public.openpulse_data_api_guard()'::regprocedure
    and pg_get_userbyid(p.proowner) = 'postgres'
    and p.prosecdef = false
    and p.proconfig = array['search_path=""']::text[]
    and (
      select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end),
                        ',' order by (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end))
      from aclexplode(p.proacl) a
      where a.privilege_type = 'EXECUTE'
    ) = 'anon,authenticated,postgres,service_role';
  if n <> 1 then
    raise exception 'Precondition failed: public.openpulse_data_api_guard() is absent or does not match its captured definition'
      using errcode = '55000';
  end if;

  -- 0.2 Exactly one role-wide (setdatabase = 0) pre-request hook, set to the
  -- D.2A guard. A database-scoped or differing entry means drift.
  select count(*) into n
  from pg_db_role_setting s
  cross join lateral unnest(s.setconfig) as cfg
  where s.setrole = 'authenticator'::regrole
    and s.setdatabase = 0
    and cfg = 'pgrst.db_pre_request=public.openpulse_data_api_guard';
  if n <> 1 then
    raise exception 'Precondition failed: expected exactly 1 role-wide authenticator pgrst.db_pre_request set to the D.2A guard, found %', n
      using errcode = '55000';
  end if;

  -- 0.3 All 28 tables: owned by postgres, RLS enabled, anon and authenticated
  -- each holding exactly the eight captured privileges, service_role holding
  -- the same eight, and PUBLIC holding none.
  with targets(t) as (values
    ('agent_feedback'),('agent_queries'),('agent_query_log'),('agent_sessions'),
    ('alert_events'),('alerts'),('client_memory'),('client_preferences'),
    ('client_watchlist'),('clients'),('entity_cooccurrences'),
    ('entity_relationship_summary'),('knowledge_base'),('pmg_content'),
    ('geo_boundaries'),('geo_districts'),('geo_municipalities'),('geo_provinces'),
    ('geo_voting_districts'),('geo_voting_stations'),('geo_wards'),
    ('public_data_import_logs'),('retrieval_test_queries'),
    ('source_authority_profiles'),('source_files'),('entity_daily_snapshots'),
    ('narrative_history'),('temporal_baselines')
  ),
  x as (
    select
      (select string_agg(a.privilege_type, ',' order by a.privilege_type)
         from aclexplode(c.relacl) a where a.grantee = 'anon'::regrole) as anon_set,
      (select string_agg(a.privilege_type, ',' order by a.privilege_type)
         from aclexplode(c.relacl) a where a.grantee = 'authenticated'::regrole) as auth_set,
      (select string_agg(a.privilege_type, ',' order by a.privilege_type)
         from aclexplode(c.relacl) a where a.grantee = 'service_role'::regrole) as sr_set,
      (select count(*) from aclexplode(c.relacl) a where a.grantee = 0) as public_privs
    from targets
    join pg_class c on c.relname = targets.t and c.relkind = 'r'
    join pg_namespace ns on ns.oid = c.relnamespace and ns.nspname = 'public'
    where pg_get_userbyid(c.relowner) = 'postgres'
      and c.relrowsecurity
  )
  select count(*),
         count(*) filter (where anon_set = expected_table_privs),
         count(*) filter (where auth_set = expected_table_privs),
         count(*) filter (where sr_set   = expected_table_privs),
         count(*) filter (where public_privs = 0)
    into n_tables, n_anon, n_auth, n_sr, n_pub
  from x;

  if n_tables <> 28 then
    raise exception 'Precondition failed: expected 28 postgres-owned RLS-enabled target tables, found %', n_tables
      using errcode = '55000';
  end if;
  if n_anon <> 28 then
    raise exception 'Precondition failed: expected all 28 tables to grant anon exactly (%), matched %', expected_table_privs, n_anon
      using errcode = '55000';
  end if;
  if n_auth <> 28 then
    raise exception 'Precondition failed: expected all 28 tables to grant authenticated exactly (%), matched %', expected_table_privs, n_auth
      using errcode = '55000';
  end if;
  if n_sr <> 28 then
    raise exception 'Precondition failed: expected all 28 tables to grant service_role exactly (%), matched %', expected_table_privs, n_sr
      using errcode = '55000';
  end if;
  if n_pub <> 28 then
    raise exception 'Precondition failed: expected 0 PUBLIC table privileges on all 28 tables, matched only %', n_pub
      using errcode = '55000';
  end if;

  -- 0.4 The three policies being removed must match exactly on permissiveness,
  -- command, roles, qual and with_check, so this migration cannot drop a
  -- policy that has been redefined since capture.
  select count(*) into n
  from pg_policies
  where schemaname = 'public'
    and (
      (tablename = 'entity_daily_snapshots'
        and policyname = 'Public read entity_daily_snapshots'
        and roles = '{public}'::name[])
      or (tablename = 'narrative_history'
        and policyname = 'Public read narrative_history'
        and roles = '{public}'::name[])
      or (tablename = 'temporal_baselines'
        and policyname = 'authenticated_read_temporal_baselines'
        and roles = '{authenticated}'::name[])
    )
    and permissive = 'PERMISSIVE'
    and cmd = 'SELECT'
    and qual = 'true'
    and with_check is null;
  if n <> 3 then
    raise exception 'Precondition failed: expected the 3 captured read policies (PERMISSIVE/SELECT/qual true/no with_check), found %', n
      using errcode = '55000';
  end if;

  -- 0.5 The three trigger functions, by exact zero-argument signature: owned by
  -- postgres, SECURITY INVOKER, and granting EXECUTE to exactly PUBLIC,
  -- postgres, anon, authenticated and service_role.
  select count(*) into n
  from pg_proc p
  where p.oid in (
      'public.knowledge_chunks_fts_update()'::regprocedure,
      'public.set_access_requests_updated_at()'::regprocedure,
      'public.update_updated_at()'::regprocedure
    )
    and pg_get_userbyid(p.proowner) = 'postgres'
    and p.prosecdef = false
    and (
      select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end),
                        ',' order by (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end))
      from aclexplode(p.proacl) a
      where a.privilege_type = 'EXECUTE'
    ) = 'PUBLIC,anon,authenticated,postgres,service_role';
  if n <> 3 then
    raise exception 'Precondition failed: expected 3 trigger functions with the captured EXECUTE ACL, found %', n
      using errcode = '55000';
  end if;

  -- 0.6 postgres default privileges in public must match capture exactly:
  -- the eight table privileges, SELECT/UPDATE/USAGE on sequences and EXECUTE on
  -- functions for both anon and authenticated (2 rows each); service_role
  -- defaults present for all three object types; and no explicit PUBLIC entry.
  with da as (
    select d.defaclobjtype as t,
           case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
           string_agg(a.privilege_type, ',' order by a.privilege_type) as privs
    from pg_default_acl d
    cross join lateral aclexplode(d.defaclacl) a
    where d.defaclrole = 'postgres'::regrole
      and d.defaclnamespace = 'public'::regnamespace
    group by 1, 2
  )
  select
    (select count(*) from da where t = 'r' and grantee in ('anon','authenticated') and privs = expected_table_privs),
    (select count(*) from da where t = 'S' and grantee in ('anon','authenticated') and privs = 'SELECT,UPDATE,USAGE'),
    (select count(*) from da where t = 'f' and grantee in ('anon','authenticated') and privs = 'EXECUTE'),
    (select count(*) from da where grantee = 'service_role'),
    (select count(*) from da where grantee = 'PUBLIC')
    into n_tables, n_anon, n_auth, n_sr, n_pub;

  -- Asserted separately rather than summed: a single total could be satisfied
  -- by compensating errors, such as a missing function default offset by an
  -- unexpected PUBLIC entry.
  if n_tables <> 2 then
    raise exception 'Precondition failed: expected postgres default TABLE privileges (%) for anon and authenticated, matched %', expected_table_privs, n_tables
      using errcode = '55000';
  end if;
  if n_anon <> 2 then
    raise exception 'Precondition failed: expected postgres default SEQUENCE privileges (SELECT,UPDATE,USAGE) for anon and authenticated, matched %', n_anon
      using errcode = '55000';
  end if;
  if n_auth <> 2 then
    raise exception 'Precondition failed: expected postgres default FUNCTION EXECUTE for anon and authenticated, matched %', n_auth
      using errcode = '55000';
  end if;
  if n_sr <> 3 then
    raise exception 'Precondition failed: expected postgres default privileges for service_role on tables, sequences and functions, matched %', n_sr
      using errcode = '55000';
  end if;
  if n_pub <> 0 then
    raise exception 'Precondition failed: expected no explicit PUBLIC entry in postgres default privileges, found %', n_pub
      using errcode = '55000';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. Twenty-eight tables become service-role-only.
-- ---------------------------------------------------------------------------
-- Fourteen are already policy-restricted to service_role, eleven have RLS
-- enabled with zero policies, and three (entity_daily_snapshots,
-- narrative_history, temporal_baselines) carry read policies removed in
-- section 2. In every case the grants are latent rather than harmless:
-- TRUNCATE is not governed by row security, and any policy added later would
-- silently activate whatever privileges remain.
--
-- No PUBLIC grant exists on any of these tables; FROM public is defensive.

revoke all privileges on table
  public.agent_feedback,
  public.agent_queries,
  public.agent_query_log,
  public.agent_sessions,
  public.alert_events,
  public.alerts,
  public.client_memory,
  public.client_preferences,
  public.client_watchlist,
  public.clients,
  public.entity_cooccurrences,
  public.entity_relationship_summary,
  public.knowledge_base,
  public.pmg_content,
  public.geo_boundaries,
  public.geo_districts,
  public.geo_municipalities,
  public.geo_provinces,
  public.geo_voting_districts,
  public.geo_voting_stations,
  public.geo_wards,
  public.public_data_import_logs,
  public.retrieval_test_queries,
  public.source_authority_profiles,
  public.source_files,
  public.entity_daily_snapshots,
  public.narrative_history,
  public.temporal_baselines
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Remove anonymous and self-registered read access to derived analytics.
-- ---------------------------------------------------------------------------
-- These three tables hold proprietary output rather than public reference data:
-- entity_daily_snapshots is the derived sentiment time series, narrative_history
-- is narrative intelligence, and temporal_baselines is internal detection state.
-- No repository caller reads any of them as anon or authenticated; every access
-- is service_role.
--
-- Only these three policies are dropped. Every service-role policy, and every
-- public-read policy on the seven intentionally public tables, is left intact.

drop policy "Public read entity_daily_snapshots" on public.entity_daily_snapshots;
drop policy "Public read narrative_history"      on public.narrative_history;
drop policy "authenticated_read_temporal_baselines" on public.temporal_baselines;

-- ---------------------------------------------------------------------------
-- 3. Trigger functions lose their PUBLIC execution grant.
-- ---------------------------------------------------------------------------
-- PostgREST does not expose functions returning `trigger`, and calling one
-- outside trigger context errors, so this is hygiene rather than a live path.
-- It costs nothing: postgres owns them, and PostgreSQL checks EXECUTE on a
-- trigger function when the trigger is created, not when it fires. service_role
-- retains EXECUTE explicitly regardless, and every write that fires these
-- triggers happens as service_role.

revoke execute on function public.knowledge_chunks_fts_update()
  from public, anon, authenticated;
grant execute on function public.knowledge_chunks_fts_update() to service_role;

revoke execute on function public.set_access_requests_updated_at()
  from public, anon, authenticated;
grant execute on function public.set_access_requests_updated_at() to service_role;

revoke execute on function public.update_updated_at()
  from public, anon, authenticated;
grant execute on function public.update_updated_at() to service_role;

-- ---------------------------------------------------------------------------
-- 4. Future objects created by postgres are no longer anon-accessible.
-- ---------------------------------------------------------------------------
-- This is the systemic fix. Without it, the next table or RPC created in public
-- is reachable by anon the moment it exists, which is exactly how the three
-- match_* functions became anonymously executable in the first place.
--
-- Only the postgres grantor is addressed. postgres is not a member of
-- supabase_admin (pg_has_role -> false), so supabase_admin's defaults cannot be
-- altered here; they govern only objects supabase_admin creates, never
-- application migrations, which run as postgres.
--
-- Functions are revoked from PUBLIC as well as anon and authenticated. PUBLIC
-- does not appear in pg_default_acl for this grantor, but PostgreSQL's built-in
-- default still grants EXECUTE on new functions to PUBLIC, and the stored entry
-- is additive to it rather than a replacement. The evidence is in this database:
-- every function created by earlier migrations carries "=X/postgres" in its ACL.
--
-- service_role defaults are deliberately preserved.
--
-- CONSEQUENCE: after this lands, a migration that intends a table to be
-- publicly readable must issue an explicit GRANT SELECT. Forgetting produces an
-- inaccessible table rather than an over-exposed one, which is the safer
-- failure, but it must be documented in the migration conventions.

alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon, authenticated;
