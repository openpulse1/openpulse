-- Phase 3.7 milestone 1, Task 4: every link records what it was built from, so a correction
-- can find and queue everything that depends on it. Nothing here deletes or reassigns:
-- retraction writes a marker and queues dependants for re-evaluation.
--
-- Dependency rows are written by AFTER INSERT triggers on the link tables, in the same
-- transaction as the link, so every existing and future writer (store_evidence_connections,
-- store_authority_binding, publish_person_identities, store_matter) records them without
-- being rewritten. Existing rows are backfilled below.
begin;

create table public.entity_dependencies (
  dependent_kind text not null check (dependent_kind in ('evidence_connection','authority_binding',
    'matter_participant','fact','relationship','answer_cache','brief','entity_page','summary')),
  dependent_id text not null check (btrim(dependent_id) <> ''),
  depends_on_kind text not null check (depends_on_kind in ('entity','authority_binding',
    'evidence_connection','matter','source_record','publication')),
  depends_on_id text not null check (btrim(depends_on_id) <> ''),
  created_at timestamptz not null default clock_timestamp(),
  primary key (dependent_kind, dependent_id, depends_on_kind, depends_on_id)
);
create index entity_dependencies_target_idx on public.entity_dependencies(depends_on_kind, depends_on_id);

create function public.guard_entity_dependencies_append_only()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  raise exception 'ENTITY_DEPENDENCIES_APPEND_ONLY';
end $$;
create trigger entity_dependencies_append_only before update or delete on public.entity_dependencies
  for each row execute function public.guard_entity_dependencies_append_only();

create table public.entity_reevaluation_queue (
  id bigint generated always as identity primary key,
  dependent_kind text not null,
  dependent_id text not null,
  reason text not null check (btrim(reason) <> ''),
  triggered_by_kind text not null,
  triggered_by_id text not null,
  created_at timestamptz not null default clock_timestamp(),
  resolved_at timestamptz,
  unique (dependent_kind, dependent_id, triggered_by_kind, triggered_by_id)
);
create index entity_reevaluation_queue_open_idx on public.entity_reevaluation_queue(created_at) where resolved_at is null;

-- entity_evidence_connections rows are immutable, so retraction is a separate marker.
create table public.entity_evidence_retractions (
  connection_id text primary key references public.entity_evidence_connections(id),
  reason text not null check (btrim(reason) <> '' and length(reason) <= 1000),
  retracted_at timestamptz not null default clock_timestamp()
);

-- Matter participants have a composite key; this is their dependency id.
create function public.entity_matter_participant_key(p_matter uuid, p_entity uuid, p_role text, p_source_record text)
returns text language sql immutable strict parallel safe set search_path=pg_catalog as $$
  select p_matter::text || ':' || p_entity::text || ':' || p_role || ':' || p_source_record
$$;

create function public.record_entity_link_dependencies()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if tg_table_name = 'entity_authority_bindings' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('authority_binding', new.identity_key, 'entity', new.entity_id::text),
      ('authority_binding', new.identity_key, 'publication', new.version_id)
    on conflict do nothing;
  elsif tg_table_name = 'entity_evidence_connections' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('evidence_connection', new.id, 'authority_binding', new.identity_key),
      ('evidence_connection', new.id, 'source_record', new.source_identity || ':' || new.source_record_id)
    on conflict do nothing;
  elsif tg_table_name = 'entity_matter_participants' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
    select 'matter_participant',
        public.entity_matter_participant_key(new.matter_id, new.entity_id, new.role, new.source_record_id), k, v
      from (values ('matter', new.matter_id::text), ('entity', new.entity_id::text),
        ('source_record', new.source_identity || ':' || new.source_record_id)) d(k, v)
    on conflict do nothing;
  else
    raise exception 'UNEXPECTED_DEPENDENCY_SOURCE:%', tg_table_name;
  end if;
  return null;
end $$;

create trigger entity_authority_bindings_dependencies after insert on public.entity_authority_bindings
  for each row execute function public.record_entity_link_dependencies();
create trigger entity_evidence_connections_dependencies after insert on public.entity_evidence_connections
  for each row execute function public.record_entity_link_dependencies();
create trigger entity_matter_participants_dependencies after insert on public.entity_matter_participants
  for each row execute function public.record_entity_link_dependencies();

-- Backfill existing links (no rows are changed; dependency rows are only added).
insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
select 'authority_binding', b.identity_key, 'entity', b.entity_id::text from public.entity_authority_bindings b
union all select 'authority_binding', b.identity_key, 'publication', b.version_id from public.entity_authority_bindings b
union all select 'evidence_connection', c.id, 'authority_binding', c.identity_key from public.entity_evidence_connections c
union all select 'evidence_connection', c.id, 'source_record', c.source_identity || ':' || c.source_record_id
  from public.entity_evidence_connections c
union all select 'matter_participant', public.entity_matter_participant_key(p.matter_id, p.entity_id, p.role, p.source_record_id),
  d.k, d.v from public.entity_matter_participants p
  cross join lateral (values ('matter', p.matter_id::text), ('entity', p.entity_id::text),
    ('source_record', p.source_identity || ':' || p.source_record_id)) d(k, v)
on conflict do nothing;

-- Everything that depends, directly or transitively, on (p_kind, p_id). Cycle-safe and bounded.
create function public.entity_dependents(p_kind text, p_id text, p_max_depth int default 6)
returns table(dependent_kind text, dependent_id text, depth int)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with recursive walk(kind, id, depth, path) as (
    select d.dependent_kind, d.dependent_id, 1, array[p_kind || '|' || p_id, d.dependent_kind || '|' || d.dependent_id]
      from public.entity_dependencies d
      where d.depends_on_kind = p_kind and d.depends_on_id = p_id
    union all
    select d.dependent_kind, d.dependent_id, w.depth + 1, w.path || (d.dependent_kind || '|' || d.dependent_id)
      from walk w
      join public.entity_dependencies d on d.depends_on_kind = w.kind and d.depends_on_id = w.id
      where w.depth < least(greatest(coalesce(p_max_depth, 6), 1), 10)
        and not (d.dependent_kind || '|' || d.dependent_id) = any(w.path)
  )
  select kind, id, min(depth)::int from walk group by kind, id order by min(depth), kind, id limit 10000
$$;

-- Every connection, binding and participant that has no dependency rows (must stay empty).
create view public.entity_links_missing_dependencies with (security_invoker = true) as
  select 'authority_binding'::text as link_kind, b.identity_key as link_id from public.entity_authority_bindings b
    where not exists (select 1 from public.entity_dependencies d
      where d.dependent_kind = 'authority_binding' and d.dependent_id = b.identity_key)
  union all
  select 'evidence_connection', c.id from public.entity_evidence_connections c
    where not exists (select 1 from public.entity_dependencies d
      where d.dependent_kind = 'evidence_connection' and d.dependent_id = c.id)
  union all
  select 'matter_participant', public.entity_matter_participant_key(p.matter_id, p.entity_id, p.role, p.source_record_id)
    from public.entity_matter_participants p
    where not exists (select 1 from public.entity_dependencies d
      where d.dependent_kind = 'matter_participant'
        and d.dependent_id = public.entity_matter_participant_key(p.matter_id, p.entity_id, p.role, p.source_record_id));

-- Marks a connection retracted (the row itself is never changed or deleted) and queues every
-- dependant for re-evaluation. Returns how many were queued; a repeat retraction queues 0.
create function public.retract_evidence_connection(p_id text, p_reason text)
returns integer language plpgsql security invoker set search_path=pg_catalog,public as $$
declare queued integer;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'RETRACTION_REASON_REQUIRED'; end if;
  perform 1 from public.entity_evidence_connections where id = p_id;
  if not found then raise exception 'EVIDENCE_CONNECTION_NOT_FOUND'; end if;
  insert into public.entity_evidence_retractions(connection_id, reason) values (p_id, btrim(p_reason))
    on conflict (connection_id) do nothing;
  if not found then return 0; end if;
  insert into public.entity_reevaluation_queue(dependent_kind, dependent_id, reason, triggered_by_kind, triggered_by_id)
    select t.dependent_kind, t.dependent_id, 'needs_reevaluation: ' || btrim(p_reason), 'evidence_connection', p_id
      from public.entity_dependents('evidence_connection', p_id) t
    on conflict do nothing;
  get diagnostics queued = row_count;
  return queued;
end $$;

alter table public.entity_dependencies enable row level security;
alter table public.entity_reevaluation_queue enable row level security;
alter table public.entity_evidence_retractions enable row level security;
revoke all on public.entity_dependencies, public.entity_reevaluation_queue, public.entity_evidence_retractions,
  public.entity_links_missing_dependencies from public, anon, authenticated, service_role;
grant select, insert on public.entity_dependencies, public.entity_evidence_retractions to service_role;
grant select, insert on public.entity_reevaluation_queue to service_role;
grant select on public.entity_links_missing_dependencies to service_role;
revoke all on function public.entity_dependents(text, text, int), public.retract_evidence_connection(text, text),
  public.entity_matter_participant_key(uuid, uuid, text, text), public.record_entity_link_dependencies(),
  public.guard_entity_dependencies_append_only() from public, anon, authenticated;
grant execute on function public.entity_dependents(text, text, int), public.retract_evidence_connection(text, text),
  public.entity_matter_participant_key(uuid, uuid, text, text), public.record_entity_link_dependencies(),
  public.guard_entity_dependencies_append_only() to service_role;

commit;
