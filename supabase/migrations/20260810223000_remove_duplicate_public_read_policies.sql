-- Remove redundant copies of the four intentional public-read policies.
-- Each target must have exactly two semantically identical permissive SELECT
-- policies before this migration; the snake_case migration-owned copy remains.

do $$
declare
  target text;
  duplicate record;
  expected_name text;
  matching_count integer;
begin
  foreach target in array array['articles', 'entities', 'rss_feeds', 'sentiment_scores'] loop
    expected_name := 'public_read_' || target;

    select count(*) into matching_count
    from pg_policies
    where schemaname = 'public'
      and tablename = target
      and permissive = 'PERMISSIVE'
      and cmd = 'SELECT'
      and roles = '{public}'::name[]
      and qual = 'true'
      and with_check is null;

    if matching_count <> 2 then
      raise exception 'Precondition failed: expected 2 equivalent public-read policies on %, found %', target, matching_count
        using errcode = '55000';
    end if;

    if not exists (
      select 1 from pg_policies
      where schemaname = 'public'
        and tablename = target
        and policyname = expected_name
        and permissive = 'PERMISSIVE'
        and cmd = 'SELECT'
        and roles = '{public}'::name[]
        and qual = 'true'
        and with_check is null
    ) then
      raise exception 'Precondition failed: canonical policy % is absent or drifted', expected_name
        using errcode = '55000';
    end if;

    for duplicate in
      select policyname
      from pg_policies
      where schemaname = 'public'
        and tablename = target
        and policyname <> expected_name
        and permissive = 'PERMISSIVE'
        and cmd = 'SELECT'
        and roles = '{public}'::name[]
        and qual = 'true'
        and with_check is null
    loop
      execute format('drop policy %I on public.%I', duplicate.policyname, target);
    end loop;
  end loop;
end;
$$;
