-- Phase 3.7 milestone 1 review: retraction must queue every dependant, however the
-- marker is written and whenever the dependency is recorded.
--
-- Before this migration:
--   * queuing lived only inside retract_evidence_connection, so a marker inserted directly
--     into entity_evidence_retractions withdrew the connection from every read without
--     queuing anything, and a later call returned 0 without repairing it;
--   * a dependency recorded after the retraction was never queued;
--   * retraction collected dependants through entity_dependents, which stops at depth 6
--     and 10,000 rows, and treated that as complete.
--
-- After it:
--   1. An AFTER INSERT trigger on entity_evidence_retractions queues every dependant of
--      the connection, so every marker insertion queues, whoever writes it. A trigger is
--      used rather than revoking INSERT from service_role: the function runs as its
--      caller, so revoking INSERT would force it to become SECURITY DEFINER, and a
--      trigger also covers any future writer without relying on grants staying right.
--   2. Dependants are collected by entity_dependents_complete, which walks the whole graph
--      with set semantics (cycle-safe, no depth or row cap). entity_dependents keeps its
--      signature and bounded behaviour for its other callers. If a walk cannot finish
--      (statement timeout, cancellation) the error aborts the transaction, so the marker
--      is never committed over a partial queue.
--   3. retract_evidence_connection reconciles on every call: a repeat call queues any
--      dependant that is still missing and returns how many it added.
--   4. A dependency recorded against an already-retracted connection, directly or through
--      any chain of dependants, is queued immediately (with everything that already
--      depends on the new dependant). It is queued rather than refused because refusing
--      would fail the link writers that record dependencies in the same transaction as
--      the link, and would hide that something was built on withdrawn evidence; the
--      append-only record plus a queue entry keeps both the fact and the follow-up.
--   5. Retraction markers become append-only, like the dependency rows.
--   6. Existing markers are reconciled here, so any dependant missed before this
--      migration is queued.
--
-- Concurrency. One graph lock, transaction advisory lock (3707, 4), always taken
-- EXCLUSIVE, serialises every transaction that writes a retraction marker, a dependency row
-- or a retraction queue entry. A shared mode is not safe: two writers could each add one
-- edge of a chain (A -> R, then B -> A) without seeing the other's uncommitted edge, and
-- both commit with B unqueued. Holding the lock until commit means the second writer's
-- walk, which starts after the lock is granted with a fresh READ COMMITTED snapshot, sees
-- the first writer's committed edges. REPEATABLE READ keeps the old snapshot after the
-- wait, so graph writes there are refused (ENTITY_GRAPH_READ_COMMITTED_REQUIRED);
-- SERIALIZABLE is allowed because its conflict checks abort such a pair.
--
-- Lock order: table locks first, then the advisory lock. entity_graph_lock() locks
-- entity_dependencies, entity_evidence_retractions and entity_reevaluation_queue (in that
-- order) before the advisory lock, so a transaction holding the advisory lock already holds
-- every graph table lock it will need and never waits for one. A writer of a link table
-- necessarily locks that table and entity_dependencies before its trigger reaches the
-- advisory lock, which is why advisory-first cannot be the order: a migration holding the
-- advisory lock would wait for that writer's table lock while the writer waits for the
-- advisory lock. Migrations therefore lock the tables they alter, in the same order,
-- before anything else, and only then take the advisory lock, which is free by then
-- because every holder also holds those table locks. A marker is never written before the
-- lock is held: a BEFORE INSERT trigger on entity_evidence_retractions takes it, as
-- retract_evidence_connection does, so a direct INSERT and a concurrent call cannot
-- deadlock on the marker's key.
--
-- Nothing is deleted or reassigned. No function is SECURITY DEFINER.
begin;

-- No graph writer can hold any of these while this migration runs (see Lock order above).
set local lock_timeout = '30s';
lock table public.entity_dependencies, public.entity_evidence_retractions, public.entity_reevaluation_queue
  in access exclusive mode;
select pg_advisory_xact_lock(3707, 4);

-- Takes the graph lock in the one order every writer uses: table locks, then advisory.
create function public.entity_graph_lock()
returns void language plpgsql volatile security invoker set search_path=pg_catalog,public as $$
begin
  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'ENTITY_GRAPH_READ_COMMITTED_REQUIRED';
  end if;
  lock table public.entity_dependencies in access share mode;
  lock table public.entity_evidence_retractions, public.entity_reevaluation_queue in row exclusive mode;
  perform pg_advisory_xact_lock(3707, 4);
end $$;

-- Everything that depends, directly or transitively, on (p_kind, p_id): complete, with no
-- depth or row cap. UNION (not UNION ALL) deduplicates on (kind, id), which is what makes
-- the walk terminate on cycles. The start record itself is never listed.
create function public.entity_dependents_complete(p_kind text, p_id text)
returns table(dependent_kind text, dependent_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with recursive walk(kind, id) as (
    select d.dependent_kind, d.dependent_id
      from public.entity_dependencies d
      where d.depends_on_kind = p_kind and d.depends_on_id = p_id
    union
    select d.dependent_kind, d.dependent_id
      from walk w
      join public.entity_dependencies d on d.depends_on_kind = w.kind and d.depends_on_id = w.id
  )
  select kind, id from walk where not (kind = p_kind and id = p_id)
$$;

-- Queues every dependant of a retracted connection that is not queued yet, with the
-- reason stored on the marker. Returns how many entries it added.
create function public.queue_retracted_connection_dependants(p_id text)
returns integer language plpgsql volatile security invoker set search_path=pg_catalog,public as $$
declare v_reason text; queued integer;
begin
  perform public.entity_graph_lock();
  select r.reason into v_reason from public.entity_evidence_retractions r where r.connection_id = p_id;
  if not found then raise exception 'EVIDENCE_CONNECTION_NOT_RETRACTED'; end if;
  insert into public.entity_reevaluation_queue(dependent_kind, dependent_id, reason, triggered_by_kind, triggered_by_id)
    select t.dependent_kind, t.dependent_id, 'needs_reevaluation: ' || v_reason, 'evidence_connection', p_id
      from public.entity_dependents_complete('evidence_connection', p_id) t
    on conflict do nothing;
  get diagnostics queued = row_count;
  return queued;
end $$;

create function public.queue_on_evidence_retraction()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  perform public.queue_retracted_connection_dependants(new.connection_id);
  return null;
end $$;

-- The lock is held before the marker row exists.
create function public.lock_graph_before_retraction()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  perform public.entity_graph_lock();
  return new;
end $$;

create trigger entity_evidence_retractions_lock before insert on public.entity_evidence_retractions
  for each row execute function public.lock_graph_before_retraction();
create trigger entity_evidence_retractions_queue after insert on public.entity_evidence_retractions
  for each row execute function public.queue_on_evidence_retraction();

-- A new dependency row whose target is, or transitively depends on, a retracted
-- connection queues the new dependant and everything already depending on it.
create function public.queue_dependency_on_retracted()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  -- Exclusive, before reading: see Concurrency above.
  perform public.entity_graph_lock();
  if not exists (select 1 from public.entity_evidence_retractions) then return null; end if;
  with recursive up(kind, id) as (
    select new.depends_on_kind, new.depends_on_id
    union
    select d.depends_on_kind, d.depends_on_id
      from up join public.entity_dependencies d on d.dependent_kind = up.kind and d.dependent_id = up.id
  ), retracted as (
    select r.connection_id, r.reason
      from up join public.entity_evidence_retractions r on up.kind = 'evidence_connection' and r.connection_id = up.id
  ), affected(kind, id) as (
    select new.dependent_kind, new.dependent_id
    union
    select t.dependent_kind, t.dependent_id from public.entity_dependents_complete(new.dependent_kind, new.dependent_id) t
  )
  insert into public.entity_reevaluation_queue(dependent_kind, dependent_id, reason, triggered_by_kind, triggered_by_id)
    select a.kind, a.id, 'needs_reevaluation: ' || r.reason, 'evidence_connection', r.connection_id
      from retracted r cross join affected a
      where not (a.kind = 'evidence_connection' and a.id = r.connection_id)
    on conflict do nothing;
  return null;
end $$;

create trigger entity_dependencies_queue_if_retracted after insert on public.entity_dependencies
  for each row execute function public.queue_dependency_on_retracted();

-- Marks a connection retracted (the row itself is never changed or deleted) and queues
-- every dependant. Safe to repeat: each call queues whatever is still missing and returns
-- how many entries it added, so a repeat call on a fully queued retraction returns 0.
create or replace function public.retract_evidence_connection(p_id text, p_reason text)
returns integer language plpgsql security invoker set search_path=pg_catalog,public as $$
declare before_count integer; after_count integer;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'RETRACTION_REASON_REQUIRED'; end if;
  perform 1 from public.entity_evidence_connections where id = p_id;
  if not found then raise exception 'EVIDENCE_CONNECTION_NOT_FOUND'; end if;
  perform public.entity_graph_lock();
  select count(*) into before_count from public.entity_reevaluation_queue
    where triggered_by_kind = 'evidence_connection' and triggered_by_id = p_id;
  -- A new marker queues through entity_evidence_retractions_queue.
  insert into public.entity_evidence_retractions(connection_id, reason) values (p_id, btrim(p_reason))
    on conflict (connection_id) do nothing;
  -- An existing marker (or one written before this migration) is reconciled.
  perform public.queue_retracted_connection_dependants(p_id);
  select count(*) into after_count from public.entity_reevaluation_queue
    where triggered_by_kind = 'evidence_connection' and triggered_by_id = p_id;
  return after_count - before_count;
end $$;

-- Retraction markers are permanent.
create function public.guard_entity_evidence_retractions_append_only()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  raise exception 'ENTITY_EVIDENCE_RETRACTIONS_APPEND_ONLY';
end $$;
create trigger entity_evidence_retractions_append_only before update or delete on public.entity_evidence_retractions
  for each row execute function public.guard_entity_evidence_retractions_append_only();
create trigger entity_evidence_retractions_no_truncate before truncate on public.entity_evidence_retractions
  for each statement execute function public.guard_entity_evidence_retractions_append_only();

-- The link-fix migration added these policies; repeated here (only if absent) so this
-- migration is correct on its own: service_role does not bypass RLS on Azure.
do $$
declare t text;
begin
  foreach t in array array['entity_dependencies','entity_evidence_retractions','entity_reevaluation_queue'] loop
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t
        and policyname = 'migration_service_role_access') then
      execute format('create policy migration_service_role_access on public.%I as permissive for all '
        || 'to service_role using (true) with check (true)', t);
    end if;
  end loop;
end $$;

-- Reconcile markers written before this migration.
select public.queue_retracted_connection_dependants(r.connection_id)
  from public.entity_evidence_retractions r order by r.connection_id;

-- Explicit grants: new functions get no default grants on Azure after the least-privilege
-- migration, and PUBLIC's default EXECUTE is removed here.
revoke all on function public.entity_graph_lock(), public.lock_graph_before_retraction(),
  public.entity_dependents_complete(text, text),
  public.queue_retracted_connection_dependants(text), public.queue_on_evidence_retraction(),
  public.queue_dependency_on_retracted(), public.guard_entity_evidence_retractions_append_only(),
  public.retract_evidence_connection(text, text)
  from public, anon, authenticated;
grant execute on function public.entity_graph_lock(), public.lock_graph_before_retraction(),
  public.entity_dependents_complete(text, text),
  public.queue_retracted_connection_dependants(text), public.queue_on_evidence_retraction(),
  public.queue_dependency_on_retracted(), public.guard_entity_evidence_retractions_append_only(),
  public.retract_evidence_connection(text, text)
  to service_role;

commit;
