-- Durable once-per-window cron execution control.
--
-- THE PROBLEM THIS SOLVES
-- ---------------------------------------------------------------------------
-- Three independent schedulers can call the same route: Vercel cron, GitHub
-- Actions, and (soon) an Azure timer. Nothing today prevents them overlapping.
-- GitHub's `concurrency` groups guard only within GitHub; the per-IP rate limit
-- is configured failureMode 'open' and sees three different source IPs as three
-- different callers.
--
-- A mutual-exclusion lock alone is NOT sufficient. A lock stops two callers
-- running at the SAME MOMENT, but three schedulers firing at 06:00, 06:04 and
-- 06:07 would each acquire the lock in turn and each do a full ingestion pass.
-- That is three times the provider cost and three times the write volume for
-- one intended run.
--
-- So this is an execution LEDGER, not a lock. Work is keyed to a server-derived
-- window; a window that has already succeeded is never re-run, whoever asks.
-- The lease is a second, narrower guarantee layered on top: it stops two
-- workers inside the SAME window running concurrently, and it self-expires so a
-- crashed worker cannot park a window forever.
--
-- STATES
--   running   — a worker holds the window; lease_expires_at bounds the claim
--   succeeded — terminal; the window is done and will not run again
--   failed    — a worker reported failure; another attempt may take the window
--               until max_attempts is reached
--
-- OUTCOMES returned by acquire_cron_execution()
--   acquired           — caller owns the window, proceed
--   lease_held         — another worker is inside this window, still live
--   already_succeeded  — this window is done, do not run
--   expired_takeover   — previous owner's lease expired, caller took over
--   retry_after_failure— previous attempt failed, caller is retrying
--   retry_exhausted    — window consumed max_attempts, do not run
--
-- WHAT THIS GUARANTEES, PRECISELY
-- ---------------------------------------------------------------------------
-- It guarantees AT MOST ONE RECORDED SUCCESS per (job_key, window), and at most
-- one live claim at a time. It does NOT guarantee the work runs at most once:
--
--   * A worker whose lease expires mid-run does not stop. A takeover worker can
--     then run the same work concurrently with it.
--   * A worker that finishes the work but cannot record completion leaves the
--     window to be retried by someone else.
--
-- So the honest characterisation is at-most-once *recorded success*, and
-- effectively at-least-once *execution* under lease expiry or completion
-- failure. This ledger makes duplicate work rare and bounded. It does not make
-- it impossible, and no downstream consumer may assume that it does.
--
-- BOTH takeover paths are bounded by max_attempts. An unbounded expired-lease
-- takeover would let a worker that crashes before completing every single time
-- retry the same window forever — the exact runaway the attempt ceiling exists
-- to stop, arriving through the one branch that did not check it.
--
-- Every time decision uses database now(). No client clock participates.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Preconditions
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.cron_job_executions') is not null then
    raise exception 'Precondition failed: public.cron_job_executions already exists'
      using errcode = '55000';
  end if;
  if to_regprocedure('public.acquire_cron_execution(text,text,integer,interval,integer)') is not null then
    raise exception 'Precondition failed: acquire_cron_execution already exists'
      using errcode = '55000';
  end if;
  if to_regprocedure('public.complete_cron_execution(uuid,text,boolean,text)') is not null then
    raise exception 'Precondition failed: complete_cron_execution already exists'
      using errcode = '55000';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Ledger
-- ---------------------------------------------------------------------------
create table public.cron_job_executions (
  id uuid primary key default gen_random_uuid(),
  job_key text not null,
  -- Server-derived window start. Never accepted from request input.
  scheduled_window timestamptz not null,
  owner text not null,
  state text not null,
  attempt integer not null default 1,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  lease_expires_at timestamptz not null,
  -- Stable, non-sensitive code. Never a raw driver message: those can carry
  -- connection strings, row contents or host names.
  error_code text,
  created_at timestamptz not null default now(),

  constraint cron_job_executions_job_key_len   check (length(job_key) between 1 and 64),
  constraint cron_job_executions_owner_len     check (length(owner) between 1 and 128),
  constraint cron_job_executions_error_len     check (error_code is null or length(error_code) between 1 and 64),
  constraint cron_job_executions_state_valid   check (state in ('running','succeeded','failed')),
  constraint cron_job_executions_attempt_pos   check (attempt >= 1),
  constraint cron_job_executions_lease_after   check (lease_expires_at > started_at),
  -- Terminal states must record when they finished; running must not.
  constraint cron_job_executions_completion    check (
    (state = 'running'   and completed_at is null) or
    (state <> 'running'  and completed_at is not null)
  ),
  -- THE uniqueness boundary. One row per job per window is what makes a
  -- duplicate invocation in the same window impossible rather than merely
  -- unlikely.
  constraint cron_job_executions_window_unique unique (job_key, scheduled_window)
);

-- Deliberately NO separate (job_key, scheduled_window) index. The unique
-- constraint above already creates a btree on exactly those columns in that
-- order, which serves every lookup this file performs — all of them equality on
-- both columns. A descending variant would only help an ordered range scan, and
-- PostgreSQL reads a btree backwards at the same cost, so even
-- `order by scheduled_window desc` needs no second index. EXPLAIN evidence is
-- recorded in docs/dev-logs/2026-08-29.md.
create index cron_job_executions_state_idx
  on public.cron_job_executions (state, lease_expires_at)
  where state = 'running';

-- ---------------------------------------------------------------------------
-- Security boundary.
--
-- Browser isolation matches knowledge_chunks: RLS on, zero policies, nothing
-- granted to anon or authenticated.
--
-- Production carries a default ACL — `alter default privileges for role
-- postgres in schema public grant all on tables to service_role` — so a new
-- table arrives with service_role=arwdDxtm already granted: the four CRUD
-- privileges plus TRUNCATE, REFERENCES, TRIGGER and (PostgreSQL 17) MAINTAIN.
-- A bare grant is additive and would leave all four extras in place, so the
-- inherited grant is revoked in full first.
--
-- This ledger needs SELECT, INSERT and UPDATE. It deliberately does NOT get
-- DELETE: execution history is an audit record, and nothing in the runtime
-- path has a reason to erase it.
-- ---------------------------------------------------------------------------
alter table public.cron_job_executions enable row level security;

revoke all on public.cron_job_executions from public, anon, authenticated;
revoke all on public.cron_job_executions from service_role;

grant select, insert, update on public.cron_job_executions to service_role;

-- ---------------------------------------------------------------------------
-- Acquisition.
--
-- One atomic INSERT ... ON CONFLICT DO UPDATE decides the whole thing. The
-- WHERE clause on the conflict branch is the concurrency guarantee: a row may
-- be taken over only when it is under the attempt ceiling AND either failed, or
-- running with a lapsed lease. Anything else yields no row, and a follow-up
-- read classifies why.
-- ---------------------------------------------------------------------------
create function public.acquire_cron_execution(
  p_job_key        text,
  p_owner          text,
  p_window_seconds integer,
  p_lease_ttl      interval,
  p_max_attempts   integer default 3
)
-- OUT names are deliberately prefixed. `scheduled_window` and `attempt` are
-- also column names, and a RETURNS TABLE output becomes a PL/pgSQL variable —
-- an unprefixed name makes every bare reference ambiguous, including inside
-- ON CONFLICT (...) where a table alias is not permitted.
returns table (
  out_outcome      text,
  out_execution_id uuid,
  out_window       timestamptz,
  out_attempt      integer
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_window     timestamptz;
  v_prev_state text;
  v_row        public.cron_job_executions;
  v_existing   public.cron_job_executions;
begin
  ------------------------------------------------------------------ input --
  if p_job_key is null or length(p_job_key) < 1 or length(p_job_key) > 64 then
    raise exception 'acquire_cron_execution: job_key must be 1..64 characters'
      using errcode = '22023';
  end if;
  if p_owner is null or length(p_owner) < 1 or length(p_owner) > 128 then
    raise exception 'acquire_cron_execution: owner must be 1..128 characters'
      using errcode = '22023';
  end if;
  if p_window_seconds is null or p_window_seconds < 60 or p_window_seconds > 86400 then
    raise exception 'acquire_cron_execution: window_seconds must be 60..86400, got %', p_window_seconds
      using errcode = '22023';
  end if;
  if p_lease_ttl is null then
    raise exception 'acquire_cron_execution: lease_ttl must not be null'
      using errcode = '22023';
  end if;
  if p_lease_ttl <= interval '0' then
    raise exception 'acquire_cron_execution: lease_ttl must be positive, got %', p_lease_ttl
      using errcode = '22023';
  end if;
  if p_lease_ttl > interval '15 minutes' then
    raise exception 'acquire_cron_execution: lease_ttl must not exceed 15 minutes, got %', p_lease_ttl
      using errcode = '22023';
  end if;
  if p_max_attempts is null or p_max_attempts < 1 or p_max_attempts > 10 then
    raise exception 'acquire_cron_execution: max_attempts must be 1..10'
      using errcode = '22023';
  end if;

  ----------------------------------------------------------------- window --
  -- Floor database time to the window grid. Server-derived; a caller cannot
  -- choose or shift its own window.
  v_window := to_timestamp(
    floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds
  );

  -- Pre-image, read for LABELLING ONLY. The concurrency guarantee is the
  -- atomic upsert below, not this read; if this value is stale the worst
  -- outcome is that a takeover is reported as a retry or vice versa, which
  -- changes no behaviour. ON CONFLICT DO UPDATE cannot return the old row.
  -- Aliased and fully qualified: `scheduled_window` is also a RETURNS TABLE
  -- output name, so a bare reference is ambiguous inside this function.
  select e.state into v_prev_state
    from public.cron_job_executions e
   where e.job_key = p_job_key and e.scheduled_window = v_window;

  ------------------------------------------------------------ atomic claim --
  insert into public.cron_job_executions
    (job_key, scheduled_window, owner, state, attempt, started_at, completed_at, lease_expires_at, error_code)
  values
    (p_job_key, v_window, p_owner, 'running', 1, now(), null, now() + p_lease_ttl, null)
  on conflict (job_key, scheduled_window) do update
    set owner            = excluded.owner,
        state            = 'running',
        attempt          = public.cron_job_executions.attempt + 1,
        started_at       = now(),
        completed_at     = null,
        lease_expires_at = now() + p_lease_ttl,
        error_code       = null
    where
      -- takeover: previous owner's lease lapsed AND the ceiling is not reached.
      -- The attempt bound is not optional here. A worker that is killed before
      -- it can call complete_cron_execution leaves a 'running' row that simply
      -- expires; without this bound each successive scheduler tick would take
      -- the window over again, incrementing attempt without limit, and a job
      -- that crashes deterministically would be retried forever.
      (public.cron_job_executions.state = 'running'
        and public.cron_job_executions.lease_expires_at < now()
        and public.cron_job_executions.attempt < p_max_attempts)
      -- retry: previous attempt failed and the ceiling is not reached
      or (public.cron_job_executions.state = 'failed'
        and public.cron_job_executions.attempt < p_max_attempts)
  returning * into v_row;

  if v_row.id is not null then
    return query select
      case
        when v_row.attempt = 1        then 'acquired'
        when v_prev_state = 'failed'  then 'retry_after_failure'
        else                               'expired_takeover'
      end,
      v_row.id, v_row.scheduled_window, v_row.attempt;
    return;
  end if;

  ------------------------------------------------------ classify refusal --
  select e.* into v_existing from public.cron_job_executions e
    where e.job_key = p_job_key and e.scheduled_window = v_window;

  if v_existing.id is null then
    -- Unreachable: the insert neither succeeded nor found a conflicting row.
    raise exception 'acquire_cron_execution: no row after conflict for % window %',
      p_job_key, v_window using errcode = '55000';
  end if;

  -- A 'running' row only means lease_held while its lease is actually live.
  -- Now that an expired lease at the attempt ceiling is refused by the upsert,
  -- that row lands here too, and reporting it as lease_held would be a lie: no
  -- worker holds it and no worker ever will again. It is exhausted.
  if v_existing.state = 'succeeded' then
    return query select 'already_succeeded'::text, v_existing.id, v_existing.scheduled_window, v_existing.attempt;
  elsif v_existing.state = 'running' and v_existing.lease_expires_at >= now() then
    return query select 'lease_held'::text, v_existing.id, v_existing.scheduled_window, v_existing.attempt;
  else
    -- 'failed' at the ceiling, or 'running' with a lapsed lease at the ceiling.
    return query select 'retry_exhausted'::text, v_existing.id, v_existing.scheduled_window, v_existing.attempt;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Completion / release. Owner-scoped: a late worker whose lease already
-- expired and was taken over by someone else must not be able to mark the
-- window succeeded, clear the new owner's claim, or overwrite its state.
-- Returns true only when this owner actually still held the row.
-- ---------------------------------------------------------------------------
create function public.complete_cron_execution(
  p_execution_id uuid,
  p_owner        text,
  p_succeeded    boolean,
  p_error_code   text default null
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_execution_id is null then
    raise exception 'complete_cron_execution: execution_id must not be null'
      using errcode = '22023';
  end if;
  if p_owner is null or length(p_owner) < 1 or length(p_owner) > 128 then
    raise exception 'complete_cron_execution: owner must be 1..128 characters'
      using errcode = '22023';
  end if;
  if p_succeeded is null then
    raise exception 'complete_cron_execution: succeeded must not be null'
      using errcode = '22023';
  end if;
  if p_error_code is not null and (length(p_error_code) < 1 or length(p_error_code) > 64) then
    raise exception 'complete_cron_execution: error_code must be 1..64 characters'
      using errcode = '22023';
  end if;

  update public.cron_job_executions
     set state        = case when p_succeeded then 'succeeded' else 'failed' end,
         completed_at = now(),
         error_code   = case when p_succeeded then null else p_error_code end
   where id = p_execution_id
     and owner = p_owner
     and state = 'running';

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

-- ---------------------------------------------------------------------------
-- Execution boundary: service role only, never browser roles.
-- ---------------------------------------------------------------------------
revoke execute on function public.acquire_cron_execution(text,text,integer,interval,integer)
  from public, anon, authenticated;
grant execute on function public.acquire_cron_execution(text,text,integer,interval,integer)
  to service_role;

revoke execute on function public.complete_cron_execution(uuid,text,boolean,text)
  from public, anon, authenticated;
grant execute on function public.complete_cron_execution(uuid,text,boolean,text)
  to service_role;

-- ---------------------------------------------------------------------------
-- Rollback
--
--   drop function public.complete_cron_execution(uuid,text,boolean,text);
--   drop function public.acquire_cron_execution(text,text,integer,interval,integer);
--   drop table    public.cron_job_executions;
--
-- Safe while no deployed scheduler route depends on the guard. Apply the
-- database migration before deploying route integration. Once a route calls
-- these functions, dropping them makes that route fail closed; roll the route
-- integration back first, then drop the functions and table.
-- ---------------------------------------------------------------------------
