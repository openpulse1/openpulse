-- Phase 3.7 milestone 1 review fixes for matters.
-- 1. Matter rows are checked when they are written, not only inside store_matter. BEFORE
--    INSERT triggers on entity_matter_anchors and entity_matter_participants enforce the
--    same rules for every writer (store_matter, a direct service_role INSERT, the table
--    owner). Revoking INSERT instead would need store_matter to become SECURITY DEFINER,
--    would not cover owner-run writes, and would leave two copies of the rules.
--    Anchors now also need a held source row whose text matches source_sha256.
-- 2. Anchors get dependency rows: ('matter_anchor', key) depends on its source row and
--    ('matter', id) depends on each of its anchors, so correcting an anchor's source finds
--    the matter, and through the matter its participants. Existing anchors are backfilled
--    and the gap view now covers anchors and anchorless matters.
-- 3. store_matter takes all anchor locks in ascending key order before writing, so two
--    calls naming the same anchors in opposite order cannot deadlock.
-- Existing rows are not changed or re-checked; dependency rows are only added.
--
-- Locking (see the Lock order note in 20261107100000): every table this migration alters
-- or writes is locked first, in the order writers reach them (store_matter writes anchors,
-- then their dependency rows, then the queue, then participants; connection writers reach
-- entity_dependencies before the retraction tables), and only then the graph advisory
-- lock. Taking the advisory lock first would deadlock with any writer that already holds
-- entity_dependencies and is waiting for it; once these table locks are held no writer can
-- hold the advisory lock, so the anchor backfill below never waits for it.
begin;

set local lock_timeout = '30s';
lock table public.entity_matter_anchors, public.entity_dependencies, public.entity_evidence_retractions,
  public.entity_reevaluation_queue, public.entity_matter_participants in access exclusive mode;
select pg_advisory_xact_lock(3707, 4);

-- The dependency id of one anchor: '<matter id>:{authority,jurisdiction,record type,reference}'.
-- The array literal quotes any element that contains a separator, so keys never collide.
create function public.entity_matter_anchor_key(p_matter uuid, p_authority text, p_jurisdiction text,
  p_record_type text, p_normalized_reference text)
returns text language sql immutable strict parallel safe set search_path=pg_catalog as $$
  select p_matter::text || ':' || array[p_authority, p_jurisdiction, p_record_type, p_normalized_reference]::text
$$;

-- Fix 1: participants. The same rules store_matter applied (20261106090000), plus the
-- matter itself must be a matter entity.
create function public.guard_entity_matter_participant()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v_text text;
begin
  perform 1 from public.entities e where e.id = new.matter_id and e.type = 'matter'::public.entity_type;
  if not found then raise exception 'MATTER_NOT_FOUND'; end if;
  perform 1 from public.entities e where e.id = new.entity_id and e.type <> 'matter'::public.entity_type;
  if not found then raise exception 'MATTER_PARTICIPANT_INVALID'; end if;
  -- Raises MATTER_PARTICIPANT_SOURCE_UNSUPPORTED for a source table it does not hold.
  v_text := public.entity_held_source_text(new.source_identity, new.source_record_id);
  if v_text is null then raise exception 'MATTER_PARTICIPANT_SOURCE_MISSING'; end if;
  if encode(sha256(convert_to(v_text, 'UTF8')), 'hex') is distinct from new.source_sha256 then
    raise exception 'MATTER_PARTICIPANT_SOURCE_MISMATCH';
  end if;
  if new.span_start is null and new.span_end is null then
    if new.level = 'confirmed' then raise exception 'MATTER_PARTICIPANT_SPAN_REQUIRED'; end if;
  elsif new.span_start is null or new.span_end is null or new.span_start < 0 or new.span_end <= new.span_start
    or new.span_end > char_length(v_text) or new.span_end - new.span_start > 4000 then
    raise exception 'MATTER_PARTICIPANT_SPAN_INVALID';
  end if;
  return new;
end $$;

-- Fix 1: anchors. The owner must be a matter entity, the source must be a held row whose
-- text matches the hash, and an anchor another matter owns is refused with its code (the
-- unique constraint remains the backstop for concurrent direct inserts).
create function public.guard_entity_matter_anchor()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v_text text; v_owner uuid;
begin
  perform 1 from public.entities e where e.id = new.entity_id and e.type = 'matter'::public.entity_type;
  if not found then raise exception 'MATTER_NOT_FOUND'; end if;
  begin
    v_text := public.entity_held_source_text(new.source_identity, new.source_record_id);
  exception when raise_exception then
    if sqlerrm = 'MATTER_PARTICIPANT_SOURCE_UNSUPPORTED' then raise exception 'MATTER_ANCHOR_SOURCE_UNSUPPORTED'; end if;
    raise;
  end;
  if v_text is null then raise exception 'MATTER_ANCHOR_SOURCE_MISSING'; end if;
  if encode(sha256(convert_to(v_text, 'UTF8')), 'hex') is distinct from new.source_sha256 then
    raise exception 'MATTER_ANCHOR_SOURCE_MISMATCH';
  end if;
  select x.entity_id into v_owner from public.entity_matter_anchors x
    where x.issuing_authority = new.issuing_authority and x.jurisdiction = new.jurisdiction
      and x.record_type = new.record_type and x.normalized_reference = new.normalized_reference;
  if found and v_owner <> new.entity_id then raise exception 'MATTER_ANCHOR_OWNED'; end if;
  return new;
end $$;

create trigger entity_matter_participants_guard before insert on public.entity_matter_participants
  for each row execute function public.guard_entity_matter_participant();
create trigger entity_matter_anchors_guard before insert on public.entity_matter_anchors
  for each row execute function public.guard_entity_matter_anchor();

-- Fix 2: the new dependency kinds.
alter table public.entity_dependencies
  drop constraint entity_dependencies_dependent_kind_check,
  add constraint entity_dependencies_dependent_kind_check check (dependent_kind in ('evidence_connection',
    'authority_binding','matter_participant','matter_anchor','matter','fact','relationship','answer_cache',
    'brief','entity_page','summary')),
  drop constraint entity_dependencies_depends_on_kind_check,
  add constraint entity_dependencies_depends_on_kind_check check (depends_on_kind in ('entity',
    'authority_binding','evidence_connection','matter','matter_anchor','source_record','publication'));

-- Fix 2: the 20261106090000 trigger with an anchor branch added; the other branches are unchanged.
create or replace function public.record_entity_link_dependencies()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v_key text;
begin
  if tg_table_name = 'entity_authority_bindings' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('authority_binding', new.identity_key, 'entity', new.entity_id::text),
      ('authority_binding', new.identity_key, 'publication', new.version_id)
    on conflict do nothing;
  elsif tg_table_name = 'entity_publication_binding_versions' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('authority_binding', new.identity_key, 'publication', new.version_id)
    on conflict do nothing;
  elsif tg_table_name = 'entity_evidence_connections' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('evidence_connection', new.id, 'authority_binding', new.identity_key),
      ('evidence_connection', new.id, 'source_record', public.entity_source_record_key(new.source_identity, new.source_record_id))
    on conflict do nothing;
  elsif tg_table_name = 'entity_matter_participants' then
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
    select 'matter_participant',
        public.entity_matter_participant_key(new.matter_id, new.entity_id, new.role, new.source_record_id), k, v
      from (values ('matter', new.matter_id::text), ('entity', new.entity_id::text),
        ('source_record', public.entity_source_record_key(new.source_identity, new.source_record_id))) d(k, v)
    on conflict do nothing;
  elsif tg_table_name = 'entity_matter_anchors' then
    v_key := public.entity_matter_anchor_key(new.entity_id, new.issuing_authority, new.jurisdiction,
      new.record_type, new.normalized_reference);
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id) values
      ('matter_anchor', v_key, 'source_record', public.entity_source_record_key(new.source_identity, new.source_record_id)),
      ('matter', new.entity_id::text, 'matter_anchor', v_key)
    on conflict do nothing;
  else
    raise exception 'UNEXPECTED_DEPENDENCY_SOURCE:%', tg_table_name;
  end if;
  return null;
end $$;

create trigger entity_matter_anchors_dependencies after insert on public.entity_matter_anchors
  for each row execute function public.record_entity_link_dependencies();

-- Fix 2: backfill every existing anchor.
insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
select d.dependent_kind, d.dependent_id, d.depends_on_kind, d.depends_on_id
  from public.entity_matter_anchors a
  cross join lateral (select public.entity_matter_anchor_key(a.entity_id, a.issuing_authority, a.jurisdiction,
    a.record_type, a.normalized_reference) as k) key
  cross join lateral (values
    ('matter_anchor', key.k, 'source_record', public.entity_source_record_key(a.source_identity, a.source_record_id)),
    ('matter', a.entity_id::text, 'matter_anchor', key.k)) d(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
on conflict do nothing;

-- Fix 2: the gap view also lists an anchor missing either of its rows, and a matter with
-- no anchor rows at all (nothing could find it from a source). Must stay empty.
create or replace view public.entity_links_missing_dependencies with (security_invoker = true) as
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
        and d.dependent_id = public.entity_matter_participant_key(p.matter_id, p.entity_id, p.role, p.source_record_id))
  union all
  select 'matter_anchor', k.key from public.entity_matter_anchors a
    cross join lateral (select public.entity_matter_anchor_key(a.entity_id, a.issuing_authority, a.jurisdiction,
      a.record_type, a.normalized_reference) as key) k
    where not exists (select 1 from public.entity_dependencies d
        where d.dependent_kind = 'matter_anchor' and d.dependent_id = k.key and d.depends_on_kind = 'source_record')
      or not exists (select 1 from public.entity_dependencies d
        where d.dependent_kind = 'matter' and d.dependent_id = a.entity_id::text
          and d.depends_on_kind = 'matter_anchor' and d.depends_on_id = k.key)
  union all
  select 'matter', e.id::text from public.entities e
    where e.type = 'matter'::public.entity_type
      and not exists (select 1 from public.entity_dependencies d
        where d.dependent_kind = 'matter' and d.dependent_id = e.id::text and d.depends_on_kind = 'matter_anchor');

-- Fix 3 (and fix 1): store_matter validates every anchor, then takes all anchor locks in
-- ascending key order before it writes anything, so overlapping calls queue instead of
-- deadlocking. Row checks now live in the insert triggers above, so this function and
-- any other writer share one set of rules and error codes.
create or replace function public.store_matter(p jsonb)
returns uuid language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  v_id uuid; v_owner uuid; a jsonb; r jsonb; v_lock bigint; v_locks bigint[] := '{}';
  v_auth text; v_jur text; v_type text; v_ref text; v_norm text;
begin
  if jsonb_typeof(p) is distinct from 'object' then raise exception 'MATTER_INVALID_INPUT'; end if;
  if jsonb_typeof(p->'anchors') is distinct from 'array'
    or jsonb_array_length(p->'anchors') not between 1 and 50 then raise exception 'MATTER_ANCHORS_REQUIRED'; end if;
  if p ? 'participants' and (jsonb_typeof(p->'participants') is distinct from 'array'
    or jsonb_array_length(p->'participants') > 200) then raise exception 'MATTER_INVALID_PARTICIPANTS'; end if;

  for a in select value from jsonb_array_elements(p->'anchors') loop
    v_auth := lower(btrim(coalesce(a->>'issuing_authority', '')));
    v_jur := lower(btrim(coalesce(a->>'jurisdiction', '')));
    v_type := lower(btrim(coalesce(a->>'record_type', '')));
    v_norm := public.normalize_matter_reference(btrim(coalesce(a->>'reference', '')));
    if v_auth = '' or v_jur = '' or v_type = '' or v_norm = '' then raise exception 'MATTER_INVALID_ANCHOR'; end if;
    v_locks := v_locks || hashtextextended(concat_ws(chr(31), v_auth, v_jur, v_type, v_norm), 3707);
  end loop;
  -- One deterministic order for the whole set, whatever order the caller listed anchors in.
  for v_lock in select distinct x from unnest(v_locks) x order by x loop
    perform pg_advisory_xact_lock(v_lock);
  end loop;

  if nullif(p->>'matter_id', '') is not null then
    select e.id into v_id from public.entities e
      where e.id = (p->>'matter_id')::uuid and e.type = 'matter'::public.entity_type;
    if not found then raise exception 'MATTER_NOT_FOUND'; end if;
  else
    if coalesce(btrim(p->>'name'), '') = '' then raise exception 'MATTER_NAME_REQUIRED'; end if;
    v_id := gen_random_uuid();
    insert into public.entities(id, name, slug, type)
      values (v_id, left(btrim(p->>'name'), 300), 'matter-' || v_id::text, 'matter'::public.entity_type);
  end if;

  for a in select value from jsonb_array_elements(p->'anchors') loop
    v_auth := lower(btrim(coalesce(a->>'issuing_authority', '')));
    v_jur := lower(btrim(coalesce(a->>'jurisdiction', '')));
    v_type := lower(btrim(coalesce(a->>'record_type', '')));
    v_ref := btrim(coalesce(a->>'reference', ''));
    v_norm := public.normalize_matter_reference(v_ref);
    select x.entity_id into v_owner from public.entity_matter_anchors x
      where x.issuing_authority = v_auth and x.jurisdiction = v_jur
        and x.record_type = v_type and x.normalized_reference = v_norm;
    if found then
      if v_owner <> v_id then raise exception 'MATTER_ANCHOR_OWNED'; end if;
    else
      -- guard_entity_matter_anchor checks the source row and hash.
      insert into public.entity_matter_anchors(entity_id, issuing_authority, jurisdiction, record_type,
          reference, normalized_reference, source_identity, source_record_id, source_sha256)
        values (v_id, v_auth, v_jur, v_type, v_ref, v_norm,
          a->>'source_identity', a->>'source_record_id', a->>'source_sha256');
    end if;
  end loop;

  for r in select value from jsonb_array_elements(coalesce(p->'participants', '[]'::jsonb)) loop
    -- guard_entity_matter_participant checks the entity, source, hash and span.
    insert into public.entity_matter_participants(matter_id, entity_id, role, level,
        source_identity, source_record_id, source_sha256, span_start, span_end)
      values (v_id, nullif(r->>'entity_id', '')::uuid, r->>'role', r->>'level', r->>'source_identity',
        r->>'source_record_id', r->>'source_sha256', (r->>'span_start')::int, (r->>'span_end')::int)
      on conflict do nothing;
  end loop;

  return v_id;
end $$;

revoke all on function public.entity_matter_anchor_key(uuid, text, text, text, text),
  public.guard_entity_matter_participant(), public.guard_entity_matter_anchor() from public, anon, authenticated;
grant execute on function public.entity_matter_anchor_key(uuid, text, text, text, text),
  public.guard_entity_matter_participant(), public.guard_entity_matter_anchor() to service_role;

commit;
