-- Security audit 6 Nov 2026, findings F1, F2, F3 and F5: least privilege for the API roles.
--
-- F1  anon and authenticated lose SELECT on the seven tables the July hardening kept
--     publicly readable (articles, entities, narrative_shifts, rss_feeds,
--     sentiment_scores, social_posts, youtube_videos), and their always-true public
--     SELECT policies are dropped. Every application, scheduler and backup path reads
--     these tables as service_role; the only anon-key client (lib/supabase/client.ts)
--     had no importer and is removed in the same change.
-- F2  anon and authenticated lose USAGE on the extensions schema, which closes the
--     pg_stat_statements views (platform-owned, not individually revocable).
-- F3  service_role loses TRUNCATE, TRIGGER and REFERENCES on every public table and in
--     openpulse_owner's default privileges. SELECT, INSERT, UPDATE and DELETE stay:
--     erasure, retention and watchlist removal need DELETE.
-- F5  Where a table already has migration_service_role_access (TO service_role, true),
--     the older duplicate policy that tests auth.role() = 'service_role' is dropped.
--
-- Only REVOKE and DROP POLICY. No table, column, function or data changes.
begin;

-- Runs as the migrating administrator, a member of openpulse_owner (the owner of the
-- public tables on Azure), so each revoke applies to the owner's grants.

-- F1
do $$
declare t text; p record;
begin
  foreach t in array array['articles','entities','narrative_shifts','rss_feeds','sentiment_scores','social_posts','youtube_videos'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    execute format('revoke all privileges on table public.%I from public, anon, authenticated', t);
    for p in select policyname from pg_policies
      where schemaname = 'public' and tablename = t and cmd = 'SELECT' and qual = 'true'
        and roles && array['public','anon','authenticated']::name[] loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
  end loop;
end $$;

-- F3
do $$
declare t record;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
      and pg_has_role(current_user, c.relowner, 'MEMBER') loop
    execute format('revoke truncate, trigger, references on table public.%I from service_role', t.relname);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'openpulse_owner') then
    execute 'alter default privileges for role openpulse_owner in schema public revoke truncate, trigger, references on tables from service_role';
  end if;
end $$;

-- F5
do $$
declare p record;
begin
  for p in select pol.tablename, pol.policyname from pg_policies pol
    where pol.schemaname = 'public'
      and pol.qual = '(auth.role() = ''service_role''::text)'
      and exists (select 1 from pg_policies keep where keep.schemaname = 'public' and keep.tablename = pol.tablename
        and keep.policyname = 'migration_service_role_access' and keep.roles = array['service_role']::name[]
        and keep.cmd = 'ALL' and keep.qual = 'true' and keep.with_check = 'true') loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- F2: the statistics views belong to the platform superuser and cannot be revoked
-- individually, so the API roles lose USAGE on the extensions schema instead. They hold
-- no grants that need it after F1; service_role and openpulse_owner keep theirs.
revoke usage on schema extensions from anon, authenticated;

commit;
