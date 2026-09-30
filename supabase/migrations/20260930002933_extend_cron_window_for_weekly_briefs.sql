-- Permit the existing weekly brief job and its per-client ledger to use one week.
-- Other jobs retain the one-day limit; lease, retry, permissions and ownership
-- checks are unchanged. This replacement does not alter existing ledger rows.
CREATE OR REPLACE FUNCTION public.acquire_cron_execution(p_job_key text, p_owner text, p_window_seconds integer, p_lease_ttl interval, p_max_attempts integer DEFAULT 3)
 RETURNS TABLE(out_outcome text, out_execution_id uuid, out_window timestamp with time zone, out_attempt integer)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  if p_window_seconds is null or p_window_seconds < 60 or
    (p_window_seconds > 86400 and not (
      p_window_seconds = 604800 and
      (p_job_key = 'weekly-briefs' or left(p_job_key, 6) = 'brief:')
    )) then
    raise exception 'acquire_cron_execution: window_seconds must be 60..86400 (604800 only for weekly briefs), got %', p_window_seconds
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
$function$
