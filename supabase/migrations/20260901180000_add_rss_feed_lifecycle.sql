-- RSS feed lifecycle and atomic health transitions.
--
-- WHY THIS EXISTS
-- ---------------------------------------------------------------------------
-- `rss_feeds.active` is a single boolean, so it cannot distinguish an operator
-- switching a feed off from the system retiring it after repeated failures. A
-- repair pass therefore cannot safely reactivate: it cannot tell a deliberate
-- decision from an automatic one. On 2026-08-13 twenty-three feeds were
-- auto-retired by a fleet-wide application defect, and nothing in the schema
-- recorded that distinction.
--
-- `active` is KEPT as a plain compatibility column, deliberately NOT converted
-- to a generated column: existing code writes it, and a generated column would
-- break those writers. New code must update both, with lifecycle_state as the
-- intended source of truth.
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('public.rss_feeds') is null then
    raise exception 'Precondition failed: public.rss_feeds does not exist' using errcode = '55000';
  end if;
  if exists (
    select 1 from information_schema.columns
     where table_schema='public' and table_name='rss_feeds' and column_name='lifecycle_state'
  ) then
    raise exception 'Precondition failed: rss_feeds.lifecycle_state already exists' using errcode = '55000';
  end if;
end;
$$;

alter table public.rss_feeds
  add column lifecycle_state      text,
  add column lifecycle_reason     text,
  add column lifecycle_changed_at timestamptz,
  add column lifecycle_actor      text,
  -- Consecutive successful scheduled fetches while on probation. One good
  -- fetch proves very little: a publisher can serve one valid response and go
  -- straight back to failing, and promoting on it puts the feed back into the
  -- fleet at full item volume. This is the ONLY new state the policy needs.
  add column probation_success_count integer not null default 0;

-- Deterministic backfill from existing evidence, most specific first.
--   auto_retired : breaker tripped AND burned the reset-cycle budget
--   candidate    : never successfully fetched, so nothing has been proven
--   manual_disabled : previously fetched, switched off without breaker evidence
--   active       : currently serving
update public.rss_feeds
   set lifecycle_state = case
         when active is true then 'active'
         when coalesce(error_count,0) >= 10 and coalesce(reset_cycle_count,0) >= 3 then 'auto_retired'
         when last_fetched_at is null then 'candidate'
         else 'manual_disabled'
       end,
       lifecycle_reason = case
         when active is true then 'backfill: active at migration time'
         when coalesce(error_count,0) >= 10 and coalesce(reset_cycle_count,0) >= 3
           then 'backfill: breaker tripped and reset cycles exhausted'
         when last_fetched_at is null then 'backfill: never successfully fetched'
         else 'backfill: inactive without breaker evidence'
       end,
       lifecycle_changed_at = now(),
       lifecycle_actor = 'migration:20260901180000';

-- Defaults make insertion fail-safe. A row inserted by an old code path, a
-- seed file or a console session lands as a NON-SERVING candidate rather than
-- failing on NOT NULL or, worse, arriving active and unproven. `active` is
-- defaulted to false for the same reason: the two columns must agree, and the
-- safe side of that agreement is "not serving yet".
alter table public.rss_feeds
  alter column lifecycle_state      set default 'candidate',
  alter column lifecycle_reason     set default 'new feed pending first successful fetch',
  alter column lifecycle_changed_at set default now(),
  alter column lifecycle_actor      set default 'system:insert',
  alter column active               set default false;

alter table public.rss_feeds
  alter column lifecycle_state set not null,
  alter column lifecycle_changed_at set not null,
  alter column lifecycle_actor set not null,
  add constraint rss_feeds_lifecycle_state_valid check (
    lifecycle_state in ('candidate','probation','active','manual_disabled','auto_retired','quarantined')
  ),
  -- A reason is mandatory for every non-serving state: "why is this off?" must
  -- never require archaeology.
  add constraint rss_feeds_lifecycle_reason_required check (
    lifecycle_state in ('active','probation') or lifecycle_reason is not null
  ),
  -- `active` is the compatibility column and lifecycle_state is the source of
  -- truth. Allowing them to disagree is how a feed becomes invisible to one
  -- reader and live to another; the database refuses the combination outright.
  add constraint rss_feeds_active_matches_lifecycle check (
    active = (lifecycle_state in ('active','probation'))
  ),
  add constraint rss_feeds_probation_success_count_valid check (
    probation_success_count >= 0
  ),
  -- Progress is meaningless outside probation, and a stale non-zero value
  -- would let a feed be promoted on its first success after a later cycle.
  add constraint rss_feeds_probation_progress_scoped check (
    lifecycle_state = 'probation' or probation_success_count = 0
  );

create index rss_feeds_lifecycle_state_idx on public.rss_feeds (lifecycle_state);

-- ---------------------------------------------------------------------------
-- Atomic health transitions.
--
-- The previous implementation read error_count and then wrote it back, which
-- loses increments under concurrency AND lets several concurrent callers each
-- believe they crossed the breaker threshold. SELECT ... FOR UPDATE serialises
-- callers on the row, so the prior value each one sees is the true prior value
-- and exactly one observes the crossing.
--
-- Every timestamp is database now(); no client clock participates.
-- ---------------------------------------------------------------------------
create function public.record_feed_fetch_failure(
  p_feed_id     uuid,
  p_error_code  text,
  p_threshold   integer default 10,
  p_max_cycles  integer default 3
)
returns table (
  out_error_count       integer,
  out_lifecycle_state   text,
  out_breaker_tripped   boolean,
  out_auto_retired      boolean
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_prev   integer;
  v_cycles integer;
  v_state  text;
  v_new    integer;
  v_trip   boolean := false;
  v_retire boolean := false;
begin
  if p_feed_id is null then
    raise exception 'record_feed_fetch_failure: feed_id must not be null' using errcode = '22023';
  end if;
  if p_error_code is null or length(p_error_code) < 1 or length(p_error_code) > 64 then
    raise exception 'record_feed_fetch_failure: error_code must be 1..64 characters' using errcode = '22023';
  end if;
  if p_threshold is null or p_threshold < 1 then
    raise exception 'record_feed_fetch_failure: threshold must be >= 1' using errcode = '22023';
  end if;
  if p_max_cycles is null or p_max_cycles < 1 then
    raise exception 'record_feed_fetch_failure: max_cycles must be >= 1' using errcode = '22023';
  end if;

  -- Row lock: concurrent callers serialise here, so v_prev is exact.
  select error_count, coalesce(reset_cycle_count,0), lifecycle_state
    into v_prev, v_cycles, v_state
    from public.rss_feeds
   where id = p_feed_id
     for update;

  if not found then
    raise exception 'record_feed_fetch_failure: feed % not found', p_feed_id using errcode = '22023';
  end if;

  v_prev := coalesce(v_prev, 0);
  v_new  := v_prev + 1;
  v_trip := (v_new >= p_threshold and v_prev < p_threshold);

  -- p_max_cycles is load-bearing: a feed that has burned its reset budget is
  -- retired rather than cycling forever. A manually disabled feed is never
  -- auto-retired — that would erase an operator decision.
  if v_trip and v_cycles + 1 >= p_max_cycles and v_state not in ('manual_disabled','quarantined') then
    v_retire := true;
  end if;

  update public.rss_feeds
     set error_count = v_new,
         last_error  = p_error_code,
         updated_at  = now(),
         -- A source-local failure ends the probation streak. The route only
         -- calls this for failures that are the PUBLISHER's, never ours, so a
         -- reset here is always a statement about the feed.
         probation_success_count = 0,
         circuit_breaker_tripped_at =
           case when v_trip then now() else circuit_breaker_tripped_at end,
         reset_cycle_count = case when v_trip then v_cycles + 1 else v_cycles end,
         active = case when v_retire then false else active end,
         lifecycle_state = case when v_retire then 'auto_retired' else lifecycle_state end,
         lifecycle_reason = case
           when v_retire then 'auto-retired: breaker tripped after ' || (v_cycles + 1) || ' reset cycles (' || p_error_code || ')'
           else lifecycle_reason end,
         lifecycle_changed_at = case when v_retire then now() else lifecycle_changed_at end,
         lifecycle_actor = case when v_retire then 'system:rss-ingest' else lifecycle_actor end
   where id = p_feed_id;

  return query select v_new, (case when v_retire then 'auto_retired' else v_state end), v_trip, v_retire;
end;
$$;

-- Success path: clears health atomically and promotes probation -> active
-- only after p_required CONSECUTIVE successful scheduled fetches.
--
-- A single good response is not evidence of recovery: a publisher can serve
-- one valid feed and resume failing, and promotion restores full item volume
-- immediately. The streak lives in probation_success_count and is reset by any
-- source-local failure, so "consecutive" means exactly that.
--
-- Promotion is only ever from 'probation'. A manually disabled, quarantined or
-- auto-retired feed is NEVER walked back into service by a fetch result --
-- that would erase a human decision or a security finding.
create function public.record_feed_fetch_success(
  p_feed_id  uuid,
  p_required integer default 2
)
returns table (
  out_lifecycle_state    text,
  out_probation_successes integer,
  out_promoted           boolean
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_state    text;
  v_progress integer;
  v_next     integer;
  v_promote  boolean := false;
begin
  if p_feed_id is null then
    raise exception 'record_feed_fetch_success: feed_id must not be null' using errcode = '22023';
  end if;
  if p_required is null or p_required < 1 then
    raise exception 'record_feed_fetch_success: required must be >= 1' using errcode = '22023';
  end if;

  -- Serialises concurrent runners, so the streak counts fetches rather than
  -- racing callers each reading the same prior value.
  select lifecycle_state, coalesce(probation_success_count,0)
    into v_state, v_progress
    from public.rss_feeds
   where id = p_feed_id
     for update;

  if not found then
    raise exception 'record_feed_fetch_success: feed % not found', p_feed_id using errcode = '22023';
  end if;

  if v_state = 'probation' then
    v_next := v_progress + 1;
    v_promote := v_next >= p_required;
  else
    v_next := 0;
  end if;

  update public.rss_feeds
     set error_count = 0,
         last_error = null,
         circuit_breaker_tripped_at = null,
         reset_cycle_count = 0,
         last_fetched_at = now(),
         updated_at = now(),
         probation_success_count = case when v_promote then 0 else v_next end,
         lifecycle_state = case when v_promote then 'active' else lifecycle_state end,
         lifecycle_reason = case when v_promote
           then 'promoted: ' || p_required || ' consecutive successful fetches on probation'
           else lifecycle_reason end,
         lifecycle_changed_at = case when v_promote then now() else lifecycle_changed_at end,
         lifecycle_actor = case when v_promote then 'system:rss-ingest' else lifecycle_actor end,
         active = case when lifecycle_state in ('probation','active') then true else active end
   where id = p_feed_id;

  return query select
    (case when v_promote then 'active' else v_state end),
    (case when v_promote then 0 else v_next end),
    v_promote;
end;
$$;

-- Security transition, NOT a breaker step. A publisher redirecting to a private
-- address is compromised, misconfigured or hostile; that warrants a human, not
-- a slow error count.
create function public.quarantine_feed(p_feed_id uuid, p_reason text)
returns table (out_lifecycle_state text)
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_feed_id is null then
    raise exception 'quarantine_feed: feed_id must not be null' using errcode = '22023';
  end if;
  if p_reason is null or length(p_reason) < 1 or length(p_reason) > 200 then
    raise exception 'quarantine_feed: reason must be 1..200 characters' using errcode = '22023';
  end if;

  update public.rss_feeds
     set active = false,
         probation_success_count = 0,
         lifecycle_state = 'quarantined',
         lifecycle_reason = p_reason,
         lifecycle_changed_at = now(),
         lifecycle_actor = 'system:rss-ingest',
         last_error = 'SSRF_REJECTED',
         updated_at = now()
   where id = p_feed_id;

  if not found then
    raise exception 'quarantine_feed: feed % not found', p_feed_id using errcode = '22023';
  end if;
  return query select 'quarantined'::text;
end;
$$;

-- Cooldown -> probation. THE MISSING TRANSITION.
--
-- Without this the breaker could only ever reach cycle 1. A tripped feed sat
-- at error_count >= threshold forever, so the next failure computed
-- `v_trip := (v_new >= threshold and v_prev < threshold)` as FALSE: the
-- crossing never happened again, reset_cycle_count never advanced, and the
-- max_cycles budget that is supposed to retire a genuinely dead source was
-- unreachable. A feed either recovered or stayed blocked for ever, silently.
--
-- The transition is atomic and idempotent: concurrent runners serialise on the
-- row and exactly one observes the crossing, so a feed cannot start two
-- breaker cycles in one window. reset_cycle_count is deliberately PRESERVED —
-- it is the consecutive-cycle counter, and only a real success clears it.
create function public.begin_feed_breaker_cycle(
  p_feed_id        uuid,
  p_threshold      integer default 10,
  p_cooldown_hours integer default 6
)
returns table (
  out_transitioned      boolean,
  out_lifecycle_state   text,
  out_reset_cycle_count integer
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_errors  integer;
  v_tripped timestamptz;
  v_cycles  integer;
  v_state   text;
begin
  if p_feed_id is null then
    raise exception 'begin_feed_breaker_cycle: feed_id must not be null' using errcode = '22023';
  end if;
  if p_threshold is null or p_threshold < 1 then
    raise exception 'begin_feed_breaker_cycle: threshold must be >= 1' using errcode = '22023';
  end if;
  if p_cooldown_hours is null or p_cooldown_hours < 0 then
    raise exception 'begin_feed_breaker_cycle: cooldown_hours must be >= 0' using errcode = '22023';
  end if;

  select coalesce(error_count,0), circuit_breaker_tripped_at,
         coalesce(reset_cycle_count,0), lifecycle_state
    into v_errors, v_tripped, v_cycles, v_state
    from public.rss_feeds
   where id = p_feed_id
     for update;

  if not found then
    raise exception 'begin_feed_breaker_cycle: feed % not found', p_feed_id using errcode = '22023';
  end if;

  -- Only a SERVING feed cools down. A manually disabled, quarantined or
  -- auto-retired feed must never be walked back into service by a timer.
  -- A NULL trip timestamp on an over-threshold feed is a legacy row from the
  -- read-then-write era: the count was written without recording when it
  -- crossed. Treating that as "cooldown already elapsed" is what lets those
  -- rows re-enter a cycle instead of being blocked for ever.
  if v_state not in ('active','probation')
     or v_errors < p_threshold
     or (v_tripped is not null and now() - v_tripped < make_interval(hours => p_cooldown_hours)) then
    return query select false, v_state, v_cycles;
    return;
  end if;

  update public.rss_feeds
     set error_count = 0,
         circuit_breaker_tripped_at = null,
         last_error = null,
         active = true,
         -- A new cycle starts a new streak, never resumes an old one.
         probation_success_count = 0,
         lifecycle_state = 'probation',
         lifecycle_reason = 'cooldown elapsed: retrying on breaker cycle ' || v_cycles,
         lifecycle_changed_at = now(),
         lifecycle_actor = 'system:rss-ingest',
         updated_at = now()
   where id = p_feed_id;

  return query select true, 'probation'::text, v_cycles;
end;
$$;

-- ---------------------------------------------------------------------------
-- Privileges. Production's default ACL grants service_role ALL on new objects,
-- so the inherited grant is revoked before granting what is needed.
-- ---------------------------------------------------------------------------
revoke execute on function public.record_feed_fetch_failure(uuid,text,integer,integer)
  from public, anon, authenticated;
grant execute on function public.record_feed_fetch_failure(uuid,text,integer,integer)
  to service_role;

revoke execute on function public.record_feed_fetch_success(uuid,integer) from public, anon, authenticated;
grant execute on function public.record_feed_fetch_success(uuid,integer) to service_role;

revoke execute on function public.quarantine_feed(uuid,text) from public, anon, authenticated;
grant execute on function public.quarantine_feed(uuid,text) to service_role;

revoke execute on function public.begin_feed_breaker_cycle(uuid,integer,integer)
  from public, anon, authenticated;
grant execute on function public.begin_feed_breaker_cycle(uuid,integer,integer) to service_role;

-- Rollback
--   drop function public.begin_feed_breaker_cycle(uuid,integer,integer);
--   drop function public.quarantine_feed(uuid,text);
--   drop function public.record_feed_fetch_success(uuid,integer);
--   drop function public.record_feed_fetch_failure(uuid,text,integer,integer);
--   drop index public.rss_feeds_lifecycle_state_idx;
--   alter table public.rss_feeds
--     alter column active set default true,
--     drop constraint rss_feeds_probation_progress_scoped,
--     drop constraint rss_feeds_probation_success_count_valid,
--     drop constraint rss_feeds_active_matches_lifecycle,
--     drop constraint rss_feeds_lifecycle_reason_required,
--     drop constraint rss_feeds_lifecycle_state_valid,
--     drop column probation_success_count,
--     drop column lifecycle_actor, drop column lifecycle_changed_at,
--     drop column lifecycle_reason, drop column lifecycle_state;
