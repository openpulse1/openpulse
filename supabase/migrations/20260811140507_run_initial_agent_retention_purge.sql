-- Enforce the approved agent-data retention windows immediately.
--
-- The lifecycle function was installed separately so its schema and ACL could
-- be verified without deleting data. This migration is the independently
-- authorized destructive activation. It locks the six lifecycle tables,
-- captures eligible counts at one timestamp, invokes the reviewed function,
-- and aborts the transaction unless returned and post-delete counts agree.
--
-- This migration is intentionally irreversible. A rollback cannot recreate
-- expired client data and must never attempt to restore it from another source.

do $$
declare
  cutoff_time timestamptz := statement_timestamp();
  expected_query_log bigint;
  expected_queries bigint;
  expected_sessions bigint;
  expected_memory bigint;
  expected_preferences bigint;
  expected_feedback bigint;
  purge_result jsonb;
  remaining_eligible bigint;
begin
  if to_regprocedure('public.purge_expired_agent_data(timestamp with time zone)') is null then
    raise exception 'Precondition failed: public.purge_expired_agent_data(timestamptz) is missing'
      using errcode = '55000';
  end if;

  if not exists (
    select 1
    from pg_proc p
    where p.oid = 'public.purge_expired_agent_data(timestamptz)'::regprocedure
      and pg_get_userbyid(p.proowner) = 'postgres'
      and p.prosecdef = false
      and p.proconfig = array['search_path=""']::text[]
      and has_function_privilege('service_role', p.oid, 'EXECUTE')
      and not has_function_privilege('anon', p.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
  ) then
    raise exception 'Precondition failed: lifecycle function definition or ACL has drifted'
      using errcode = '55000';
  end if;

  lock table
    public.agent_query_log,
    public.agent_queries,
    public.agent_sessions,
    public.client_memory,
    public.client_preferences,
    public.agent_feedback
  in share row exclusive mode;

  select count(*) into expected_query_log
  from public.agent_query_log
  where created_at < cutoff_time - interval '30 days';

  select count(*) into expected_queries
  from public.agent_queries
  where created_at < cutoff_time - interval '90 days';

  select count(*) into expected_sessions
  from public.agent_sessions
  where updated_at < cutoff_time - interval '30 days';

  select count(*) into expected_memory
  from public.client_memory
  where updated_at < cutoff_time - interval '365 days';

  select count(*) into expected_preferences
  from public.client_preferences
  where updated_at < cutoff_time - interval '365 days';

  select count(*) into expected_feedback
  from public.agent_feedback
  where created_at < cutoff_time - interval '365 days';

  select public.purge_expired_agent_data(cutoff_time)
    into purge_result;

  if coalesce((purge_result ->> 'agent_query_log')::bigint, -1) <> expected_query_log
     or coalesce((purge_result ->> 'agent_queries')::bigint, -1) <> expected_queries
     or coalesce((purge_result ->> 'agent_sessions')::bigint, -1) <> expected_sessions
     or coalesce((purge_result ->> 'client_memory')::bigint, -1) <> expected_memory
     or coalesce((purge_result ->> 'client_preferences')::bigint, -1) <> expected_preferences
     or coalesce((purge_result ->> 'agent_feedback')::bigint, -1) <> expected_feedback then
    raise exception 'Retention result did not match captured eligible counts'
      using errcode = '55000';
  end if;

  select
    (select count(*) from public.agent_query_log where created_at < cutoff_time - interval '30 days') +
    (select count(*) from public.agent_queries where created_at < cutoff_time - interval '90 days') +
    (select count(*) from public.agent_sessions where updated_at < cutoff_time - interval '30 days') +
    (select count(*) from public.client_memory where updated_at < cutoff_time - interval '365 days') +
    (select count(*) from public.client_preferences where updated_at < cutoff_time - interval '365 days') +
    (select count(*) from public.agent_feedback where created_at < cutoff_time - interval '365 days')
    into remaining_eligible;

  if remaining_eligible <> 0 then
    raise exception 'Retention verification failed: % eligible rows remain', remaining_eligible
      using errcode = '55000';
  end if;

  raise notice
    'Agent retention deleted query_log=%, queries=%, sessions=%, memory=%, preferences=%, feedback=%',
    expected_query_log,
    expected_queries,
    expected_sessions,
    expected_memory,
    expected_preferences,
    expected_feedback;
end;
$$;
