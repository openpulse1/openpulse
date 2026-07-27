-- Make the browser-reachable Data API roles read-only.
--
-- anon and authenticated may read through PostgREST; they may not write
-- through it at all. This is enforced by a PostgREST pre-request hook rather
-- than by table grants.
--
-- WHY A HOOK AND NOT A REVOKE
--
-- Phase D.1 identified public.spatial_ref_sys as the one currently exploitable
-- write path in this database:
--
--   owner            supabase_admin (PostGIS 3.3.7, extension-managed)
--   RLS              disabled (relrowsecurity = false), zero policies
--   anon ACL         arwdDxtm  -> INSERT, UPDATE, DELETE and TRUNCATE granted
--   authenticated    arwdDxtm  -> same
--   PUBLIC           r         -> SELECT
--
-- Table grants are the only control there, and they are open. We cannot close
-- them directly: the grants were issued by supabase_admin, and
--
--   has_table_privilege('postgres','public.spatial_ref_sys','INSERT WITH GRANT OPTION') = false
--   pg_has_role('postgres','supabase_admin','MEMBER')                                   = false
--
-- so a REVOKE issued by postgres would silently no-op. Correcting that ACL
-- requires Supabase support. postgres does hold admin authority over the
-- authenticator role (pg_auth_members: admin_option, inherit_option and
-- set_option all true), which lets us register a pre-request hook. PostgREST
-- runs that function at the start of every Data API request, after switching
-- into the request's role, so it can reject the request before any statement
-- is planned against any table.
--
-- WHY THE RULE IS GLOBAL RATHER THAN PER-TABLE
--
-- OpenPulse authenticates with Clerk and reaches the database exclusively
-- through server-side service_role clients. Verified in Phase D.1:
--
--   * lib/supabase/client.ts is the only anon-key client and has zero
--     importers anywhere in app/, lib/, components/ or scripts/.
--   * @supabase/ssr is a dependency but is never imported, and no
--     supabase.auth.* call site exists, so no Supabase `authenticated` JWT
--     is ever minted.
--   * All eight remaining createClient sites use the service-role key.
--
-- No in-repository consumer therefore performs a Data API mutation as anon or
-- authenticated. Enforcing that invariant globally is both truer to the
-- architecture and stronger than naming one table: it needs no request-path
-- parsing, and it covers extension-owned tables and views we cannot revoke on,
-- anonymous RPC POSTs, and any future migration that accidentally grants a
-- write privilege to a browser role.
--
-- SCOPE
--
-- Contains:   spatial_ref_sys mutations; mutations against any other
--             extension-owned table or view; anon/authenticated POST RPC
--             calls; future accidental Data API mutation grants.
-- Unaffected: public reads; Clerk authentication; Next.js API routes;
--             service_role table operations; service_role RPC calls;
--             ingestion and cron jobs.
--
-- This is containment, not a fix. The underlying spatial_ref_sys grants
-- remain, and a direct database session as anon would still be authorised.
-- anon and authenticated are NOLOGIN, so PostgREST is the only reachable path
-- today, which is what makes the containment meaningful.
--
-- OPERATIONAL RISK
--
-- The hook executes on every Data API request, so an unexpected error in it
-- fails the entire Data API closed. The implementation reduces that risk
-- rather than eliminating it: SECURITY INVOKER, an empty search_path, no
-- table access, no dependence on any application object, and
-- current_setting(..., true) which returns NULL instead of raising when the
-- GUC is absent. It cannot be reduced to zero, so the apply phase must smoke
-- test public reads and service-role paths, not just the denials. Rollback is
-- a single ALTER ROLE ... RESET plus a config reload; see the runbook held
-- outside the repository.

-- ---------------------------------------------------------------------------
-- 0. Precondition: refuse to clobber an existing pre-request hook.
-- ---------------------------------------------------------------------------
-- Step 3 below sets pgrst.db_pre_request unconditionally, which would silently
-- discard any hook configured after this migration was written. Verified unset
-- at authoring time, but that check must be executable rather than manual.
-- Both role-wide (setdatabase = 0) and database-specific scopes are examined.

do $$
declare
  existing_hook text;
begin
  select cfg
    into existing_hook
  from pg_db_role_setting s
  cross join lateral unnest(s.setconfig) as cfg
  where s.setrole = 'authenticator'::regrole
    and cfg like 'pgrst.db_pre_request=%'
  limit 1;

  if existing_hook is not null then
    raise exception
      'Refusing to overwrite an existing PostgREST pre-request hook on authenticator (found: %)',
      existing_hook
      using errcode = '55000';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. The guard.
-- ---------------------------------------------------------------------------
-- CREATE, not CREATE OR REPLACE: if a function of this name already exists,
-- something unexpected is true about the database and this migration should
-- fail loudly rather than silently replace a security-relevant object.
--
-- SECURITY INVOKER is deliberate. The function inspects one request GUC and
-- the current role, and needs no privileged access whatsoever. Running it as
-- the caller keeps it from becoming an escalation path.
--
-- search_path is empty so no schema-resolution trick can redirect any name
-- used below. Every function called here lives in pg_catalog, which
-- PostgreSQL always searches implicitly, so an empty search_path is safe.

create function public.openpulse_data_api_guard()
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  req_method text := upper(coalesce(current_setting('request.method', true), ''));
begin
  -- Not a Data API request. Only PostgREST populates request.method, so
  -- migrations, cron jobs, psql and every other direct connection fall
  -- through here untouched.
  if req_method = '' then
    return;
  end if;

  -- Only the two browser-reachable API roles are constrained. service_role
  -- (the key every application path uses) and postgres are unaffected.
  if current_user not in ('anon', 'authenticated') then
    return;
  end if;

  -- Reject every write method. Anything else -- GET, HEAD, OPTIONS -- falls
  -- through and is allowed, so reads are untouched.
  if req_method in ('POST', 'PUT', 'PATCH', 'DELETE') then
    -- 42501 is insufficient_privilege. PostgREST surfaces it as HTTP 401 for
    -- an anonymous request and HTTP 403 when a valid JWT is present, so the
    -- apply-phase smoke tests should accept either. The message carries no
    -- schema, role, table or other internal detail.
    raise exception 'Operation not permitted'
      using errcode = '42501';
  end if;

  return;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Function privileges.
-- ---------------------------------------------------------------------------
-- PostgREST executes the pre-request hook as the impersonated request role,
-- so each API role needs EXECUTE or every request through that role fails.
-- PUBLIC does not need it.
--
-- These grants are stated explicitly rather than inherited from the schema's
-- default privileges, because Phase D.2B is expected to revoke those defaults
-- for anon and authenticated. Naming them here keeps this hook working across
-- that change.

revoke execute on function public.openpulse_data_api_guard() from public;
grant execute on function public.openpulse_data_api_guard()
  to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Register the hook and reload PostgREST.
-- ---------------------------------------------------------------------------
-- postgres holds admin_option on authenticator, so this ALTER is permitted.
-- Step 0 has established that the setting is currently absent, so a later
-- RESET restores the original state exactly.

alter role authenticator set pgrst.db_pre_request = 'public.openpulse_data_api_guard';

-- PostgREST caches role settings; without this it keeps serving requests with
-- no pre-request hook until the next reload.
notify pgrst, 'reload config';
