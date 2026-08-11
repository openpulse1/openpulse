-- Enforce bounded, tenant-owned lifecycle management for stored agent data.
--
-- This migration creates the mechanisms used by the application and daily
-- maintenance job. It deliberately does not invoke the purge function: the
-- first destructive retention run is a separate production operation.

-- ---------------------------------------------------------------------------
-- 0. Preconditions. Fail before changing anything if the captured state has
--    drifted in a way that would make the migration or rollback unsafe.
-- ---------------------------------------------------------------------------

do $$
declare
  n integer;
  n_tables integer;
  n_postgres integer;
  n_service integer;
  n_public integer;
  n_anon integer;
  n_authenticated integer;
  expected_table_privs constant text :=
    'DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE';
begin
  -- All six lifecycle tables must still be postgres-owned, RLS-enabled and
  -- directly accessible only to postgres and service_role.
  with targets(name) as (values
    ('agent_feedback'),
    ('agent_queries'),
    ('agent_query_log'),
    ('agent_sessions'),
    ('client_memory'),
    ('client_preferences')
  ), state as (
    select
      c.relname,
      (select string_agg(a.privilege_type, ',' order by a.privilege_type)
         from aclexplode(c.relacl) a where a.grantee = 'postgres'::regrole) as postgres_set,
      (select string_agg(a.privilege_type, ',' order by a.privilege_type)
         from aclexplode(c.relacl) a where a.grantee = 'service_role'::regrole) as service_set,
      (select count(*) from aclexplode(c.relacl) a where a.grantee = 0) as public_count,
      (select count(*) from aclexplode(c.relacl) a where a.grantee = 'anon'::regrole) as anon_count,
      (select count(*) from aclexplode(c.relacl) a where a.grantee = 'authenticated'::regrole) as authenticated_count
    from targets
    join pg_class c on c.relname = targets.name and c.relkind = 'r'
    join pg_namespace ns on ns.oid = c.relnamespace and ns.nspname = 'public'
    where pg_get_userbyid(c.relowner) = 'postgres'
      and c.relrowsecurity
  )
  select
    count(*),
    count(*) filter (where postgres_set = expected_table_privs),
    count(*) filter (where service_set = expected_table_privs),
    count(*) filter (where public_count = 0),
    count(*) filter (where anon_count = 0),
    count(*) filter (where authenticated_count = 0)
  into n_tables, n_postgres, n_service, n_public, n_anon, n_authenticated
  from state;

  if n_tables <> 6
     or n_postgres <> 6
     or n_service <> 6
     or n_public <> 6
     or n_anon <> 6
     or n_authenticated <> 6 then
    raise exception
      'Precondition failed: lifecycle table ownership, RLS, or direct ACL state has drifted'
      using errcode = '55000';
  end if;

  -- Each table must retain its captured service-role policy. This migration
  -- changes table structure and function ACLs, never row-security policies.
  select count(*) into n
  from pg_policies
  where schemaname = 'public'
    and cmd = 'ALL'
    and qual like '%service_role%'
    and with_check like '%service_role%'
    and (tablename, policyname) in (
      ('agent_feedback', 'Service role full access on agent_feedback'),
      ('agent_queries', 'Service role access agent_queries'),
      ('agent_query_log', 'Service role full access on agent_query_log'),
      ('agent_sessions', 'Service role full access on agent_sessions'),
      ('client_memory', 'Service role access client_memory'),
      ('client_preferences', 'Service role full access on client_preferences')
    );
  if n <> 6 then
    raise exception 'Precondition failed: expected 6 captured service-role policies, found %', n
      using errcode = '55000';
  end if;

  -- agent_feedback is empty and still has the five-column live structure that
  -- lacks tenant ownership. Empty state makes the structural repair exact: no
  -- row needs an inferred client assignment.
  select count(*) into n
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'agent_feedback'
    and (column_name, data_type, is_nullable) in (
      ('id', 'uuid', 'NO'),
      ('query_id', 'uuid', 'YES'),
      ('rating', 'integer', 'YES'),
      ('correction', 'text', 'YES'),
      ('created_at', 'timestamp with time zone', 'YES')
    );
  if n <> 5 or (
    select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'agent_feedback'
  ) <> 5 then
    raise exception 'Precondition failed: public.agent_feedback columns have drifted'
      using errcode = '55000';
  end if;

  if (select count(*) from public.agent_feedback) <> 0 then
    raise exception 'Precondition failed: public.agent_feedback must be empty before tenant ownership is added'
      using errcode = '55000';
  end if;

  select count(*) into n
  from pg_constraint c
  where c.conrelid = 'public.agent_feedback'::regclass
    and c.conname = 'agent_feedback_query_id_fkey'
    and c.contype = 'f'
    and c.confrelid = 'public.agent_query_log'::regclass
    and c.confdeltype = 'c'
    and pg_get_constraintdef(c.oid) =
      'FOREIGN KEY (query_id) REFERENCES agent_query_log(id) ON DELETE CASCADE';
  if n <> 1 then
    raise exception 'Precondition failed: agent_feedback query foreign key has drifted'
      using errcode = '55000';
  end if;

  -- The new composite relationship depends on the exact query identity and
  -- tenant columns, neither of which may be nullable.
  select count(*) into n
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'agent_queries'
    and (column_name, data_type, is_nullable) in (
      ('id', 'uuid', 'NO'),
      ('client_id', 'uuid', 'NO')
    );
  if n <> 2 then
    raise exception 'Precondition failed: agent_queries identity columns have drifted'
      using errcode = '55000';
  end if;

  -- Retention cannot be enforced on rows with no age or no tenant. The live
  -- preflight found none; assert that remains true immediately before apply.
  select
    (select count(*) from public.agent_queries where created_at is null) +
    (select count(*) from public.agent_query_log where created_at is null or client_id is null) +
    (select count(*) from public.agent_sessions where updated_at is null or client_id is null) +
    (select count(*) from public.client_memory where updated_at is null) +
    (select count(*) from public.client_preferences where updated_at is null or client_id is null) +
    (select count(*) from public.agent_feedback where created_at is null)
  into n;
  if n <> 0 then
    raise exception 'Precondition failed: lifecycle rows with missing tenant or retention timestamp found: %', n
      using errcode = '55000';
  end if;

  if to_regprocedure('public.purge_expired_agent_data(timestamp with time zone)') is not null
     or to_regprocedure('public.delete_client_agent_data(uuid)') is not null
     or to_regprocedure('public.upsert_bounded_client_memories(uuid,jsonb)') is not null then
    raise exception 'Precondition failed: an agent-data lifecycle function already exists'
      using errcode = '55000';
  end if;

  if to_regclass('public.agent_queries_id_client_id_key') is not null
     or to_regclass('public.idx_agent_query_log_created_at') is not null
     or to_regclass('public.idx_agent_sessions_updated_at') is not null
     or to_regclass('public.idx_client_memory_updated_at') is not null
     or to_regclass('public.idx_client_preferences_updated_at') is not null
     or to_regclass('public.idx_agent_feedback_created_at') is not null
     or to_regclass('public.idx_agent_feedback_client_id') is not null
     or to_regclass('public.idx_agent_feedback_query_client') is not null then
    raise exception 'Precondition failed: an agent-data lifecycle index already exists'
      using errcode = '55000';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. Make tenant ownership and retention timestamps structural invariants.
-- ---------------------------------------------------------------------------

alter table public.agent_queries
  alter column created_at set not null;

alter table public.agent_query_log
  alter column client_id set not null,
  alter column created_at set not null;

alter table public.agent_sessions
  alter column client_id set not null,
  alter column updated_at set not null;

alter table public.client_memory
  alter column updated_at set not null,
  add constraint client_memory_key_bounds
    check (
      char_length(btrim(memory_key)) between 1 and 64
      and memory_key !~ '[[:cntrl:]]'
    ),
  add constraint client_memory_value_bounds
    check (
      char_length(btrim(memory_value)) between 1 and 500
      and memory_value !~ '[[:cntrl:]]'
    );

alter table public.client_preferences
  alter column client_id set not null,
  alter column updated_at set not null;

alter table public.agent_feedback
  alter column created_at set not null,
  add column client_id uuid not null;

alter table public.agent_feedback
  drop constraint agent_feedback_query_id_fkey;

alter table public.agent_queries
  add constraint agent_queries_id_client_id_key unique (id, client_id);

alter table public.agent_feedback
  add constraint agent_feedback_client_id_fkey
    foreign key (client_id)
    references public.clients(id)
    on delete cascade,
  add constraint agent_feedback_query_client_fkey
    foreign key (query_id, client_id)
    references public.agent_queries(id, client_id)
    on delete set null (query_id);

-- ---------------------------------------------------------------------------
-- 2. Add indexes for global retention scans and feedback ownership lookups.
-- ---------------------------------------------------------------------------

create index idx_agent_query_log_created_at
  on public.agent_query_log(created_at);

create index idx_agent_sessions_updated_at
  on public.agent_sessions(updated_at);

create index idx_client_memory_updated_at
  on public.client_memory(updated_at);

create index idx_client_preferences_updated_at
  on public.client_preferences(updated_at);

create index idx_agent_feedback_created_at
  on public.agent_feedback(created_at);

create index idx_agent_feedback_client_id
  on public.agent_feedback(client_id);

create index idx_agent_feedback_query_client
  on public.agent_feedback(query_id, client_id)
  where query_id is not null;

-- ---------------------------------------------------------------------------
-- 3. Delete rows that exceed the approved retention periods.
-- ---------------------------------------------------------------------------

create function public.purge_expired_agent_data(
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  deleted_query_log integer;
  deleted_queries integer;
  deleted_sessions integer;
  deleted_memory integer;
  deleted_preferences integer;
  deleted_feedback integer;
begin
  if p_now is null then
    raise exception 'p_now must not be null' using errcode = '22004';
  end if;

  delete from public.agent_query_log
  where created_at < p_now - interval '30 days';
  get diagnostics deleted_query_log = row_count;

  delete from public.agent_queries
  where created_at < p_now - interval '90 days';
  get diagnostics deleted_queries = row_count;

  delete from public.agent_sessions
  where updated_at < p_now - interval '30 days';
  get diagnostics deleted_sessions = row_count;

  delete from public.client_memory
  where updated_at < p_now - interval '365 days';
  get diagnostics deleted_memory = row_count;

  delete from public.client_preferences
  where updated_at < p_now - interval '365 days';
  get diagnostics deleted_preferences = row_count;

  delete from public.agent_feedback
  where created_at < p_now - interval '365 days';
  get diagnostics deleted_feedback = row_count;

  return pg_catalog.jsonb_build_object(
    'agent_query_log', deleted_query_log,
    'agent_queries', deleted_queries,
    'agent_sessions', deleted_sessions,
    'client_memory', deleted_memory,
    'client_preferences', deleted_preferences,
    'agent_feedback', deleted_feedback
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Delete one approved client's stored agent data transactionally.
-- ---------------------------------------------------------------------------

create function public.delete_client_agent_data(p_client_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  deleted_query_log integer;
  deleted_queries integer;
  deleted_sessions integer;
  deleted_memory integer;
  deleted_preferences integer;
  deleted_feedback integer;
begin
  if p_client_id is null then
    raise exception 'p_client_id must not be null' using errcode = '22004';
  end if;

  delete from public.agent_feedback where client_id = p_client_id;
  get diagnostics deleted_feedback = row_count;

  delete from public.agent_query_log where client_id = p_client_id;
  get diagnostics deleted_query_log = row_count;

  delete from public.agent_queries where client_id = p_client_id;
  get diagnostics deleted_queries = row_count;

  delete from public.agent_sessions where client_id = p_client_id;
  get diagnostics deleted_sessions = row_count;

  delete from public.client_memory where client_id = p_client_id;
  get diagnostics deleted_memory = row_count;

  delete from public.client_preferences where client_id = p_client_id;
  get diagnostics deleted_preferences = row_count;

  return pg_catalog.jsonb_build_object(
    'agent_query_log', deleted_query_log,
    'agent_queries', deleted_queries,
    'agent_sessions', deleted_sessions,
    'client_memory', deleted_memory,
    'client_preferences', deleted_preferences,
    'agent_feedback', deleted_feedback
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Store at most three validated memories and retain the newest fifty rows.
-- ---------------------------------------------------------------------------

create function public.upsert_bounded_client_memories(
  p_client_id uuid,
  p_memories jsonb
)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  input_count integer;
  changed_count integer;
begin
  if p_client_id is null then
    raise exception 'p_client_id must not be null' using errcode = '22004';
  end if;

  if p_memories is null or pg_catalog.jsonb_typeof(p_memories) <> 'array' then
    raise exception 'p_memories must be a JSON array' using errcode = '22023';
  end if;

  input_count := pg_catalog.jsonb_array_length(p_memories);
  if input_count > 3 then
    raise exception 'p_memories may contain at most 3 entries' using errcode = '22023';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_memories) as entry(value)
    where case
      when pg_catalog.jsonb_typeof(entry.value) <> 'object' then true
      when pg_catalog.jsonb_typeof(entry.value -> 'key') <> 'string' then true
      when pg_catalog.jsonb_typeof(entry.value -> 'value') <> 'string' then true
      when exists (
        select 1
        from pg_catalog.jsonb_object_keys(entry.value) as object_key(key)
        where object_key.key not in ('key', 'value')
      ) then true
      when (select count(*) from pg_catalog.jsonb_object_keys(entry.value)) <> 2 then true
      else false
    end
  ) then
    raise exception 'p_memories contains a malformed entry' using errcode = '22023';
  end if;

  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_memories) as entry(value)
    cross join lateral (
      select
        pg_catalog.lower(pg_catalog.regexp_replace(
          pg_catalog.btrim(entry.value ->> 'key'),
          '[[:space:]]+',
          ' ',
          'g'
        )) as normalized_key,
        pg_catalog.btrim(entry.value ->> 'value') as normalized_value
    ) normalized
    where pg_catalog.char_length(normalized.normalized_key) not between 1 and 64
       or pg_catalog.char_length(normalized.normalized_value) not between 1 and 500
       or normalized.normalized_key ~ '[[:cntrl:]]'
       or normalized.normalized_value ~ '[[:cntrl:]]'
  ) then
    raise exception 'p_memories contains an out-of-bounds entry' using errcode = '22023';
  end if;

  -- Serialize writes per client so concurrent requests cannot exceed the
  -- fifty-row invariant.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_client_id::text, 617284911)
  );

  with candidates as (
    select
      entry.ordinality,
      pg_catalog.lower(pg_catalog.regexp_replace(
        pg_catalog.btrim(entry.value ->> 'key'),
        '[[:space:]]+',
        ' ',
        'g'
      )) as memory_key,
      pg_catalog.btrim(entry.value ->> 'value') as memory_value
    from pg_catalog.jsonb_array_elements(p_memories) with ordinality as entry(value, ordinality)
  ), deduplicated as (
    select distinct on (memory_key)
      memory_key,
      memory_value
    from candidates
    order by memory_key, ordinality desc
  )
  insert into public.client_memory (
    client_id,
    memory_key,
    memory_value,
    created_by,
    updated_at
  )
  select
    p_client_id,
    memory_key,
    memory_value,
    'agent',
    pg_catalog.now()
  from deduplicated
  on conflict (client_id, memory_key) do update
    set memory_value = excluded.memory_value,
        updated_at = excluded.updated_at;
  get diagnostics changed_count = row_count;

  delete from public.client_memory
  where id in (
    select id
    from public.client_memory
    where client_id = p_client_id
    order by updated_at desc, id desc
    offset 50
  );

  return changed_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Function privileges. The application calls these only as service_role.
-- ---------------------------------------------------------------------------

revoke execute on function public.purge_expired_agent_data(timestamptz)
  from public, anon, authenticated;
grant execute on function public.purge_expired_agent_data(timestamptz)
  to service_role;

revoke execute on function public.delete_client_agent_data(uuid)
  from public, anon, authenticated;
grant execute on function public.delete_client_agent_data(uuid)
  to service_role;

revoke execute on function public.upsert_bounded_client_memories(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.upsert_bounded_client_memories(uuid, jsonb)
  to service_role;
