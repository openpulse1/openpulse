-- Phase 3.7 milestone 1: three fixes found by the two-batch publication proof.
-- 1. A re-published binding now depends on every publication that carries it, not only
--    the first (binding rows are reused; each publication adds a binding version).
-- 2. Source-record dependency keys drop the observation window suffix (`<id>:<offset>`),
--    so connections and matter participants on the same source row share one key.
-- 3. store_matter checks each participant's source hash and span against the held source
--    text instead of trusting the caller.
-- Nothing is deleted or rewritten: dependency rows are only added (the table is
-- append-only), and existing participants are left as they are.
begin;

-- The key every dependant of one held source row shares: '<table>:<row id>'.
create function public.entity_source_record_key(p_identity text, p_record text)
returns text language sql immutable strict parallel safe set search_path=pg_catalog as $$
  select p_identity || ':' || regexp_replace(p_record, ':[0-9]{1,7}$', '')
$$;

-- The source text exactly as corpusSourceFor (lib/entities/corpus-discovery.ts) builds it:
-- non-empty parts joined by a blank line; articles count only when platform = 'rss';
-- knowledge chunks contribute their content only. Null when the row is absent or empty.
create function public.entity_held_source_text(p_identity text, p_record text)
returns text language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare v text;
begin
  if p_identity = 'articles' then
    select nullif(concat_ws(E'\n\n', nullif(a.title, ''), nullif(a.content, '')), '') into v
      from public.articles a where a.id::text = p_record and a.platform = 'rss';
  elsif p_identity = 'pmg_content' then
    select nullif(concat_ws(E'\n\n', nullif(m.title, ''), nullif(m.body, '')), '') into v
      from public.pmg_content m where m.id::text = p_record;
  elsif p_identity = 'knowledge_chunks' then
    select nullif(k.content, '') into v from public.knowledge_chunks k where k.id::text = p_record;
  else
    raise exception 'MATTER_PARTICIPANT_SOURCE_UNSUPPORTED';
  end if;
  return v;
end $$;

-- Fix 1 and 2: the trigger writes the shared source key and handles binding versions.
create or replace function public.record_entity_link_dependencies()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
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
  else
    raise exception 'UNEXPECTED_DEPENDENCY_SOURCE:%', tg_table_name;
  end if;
  return null;
end $$;

create trigger entity_publication_binding_versions_dependencies after insert on public.entity_publication_binding_versions
  for each row execute function public.record_entity_link_dependencies();

-- Backfill: every existing publication of a binding, and the shared key for every
-- existing connection. The old window-suffixed rows stay (append-only) and are harmless.
insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
select 'authority_binding', v.identity_key, 'publication', v.version_id from public.entity_publication_binding_versions v
union all select 'evidence_connection', c.id, 'source_record', public.entity_source_record_key(c.source_identity, c.source_record_id)
  from public.entity_evidence_connections c
on conflict do nothing;

-- Fix 3: participants must point at a held source row whose text matches the hash, and a
-- confirmed participant must carry a span inside that text (spans count characters, as
-- Array.from does in the application).
create or replace function public.store_matter(p jsonb)
returns uuid language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  v_id uuid; v_owner uuid; a jsonb; r jsonb; v_entity uuid;
  v_auth text; v_jur text; v_type text; v_ref text; v_norm text;
  v_text text; v_start int; v_end int;
begin
  if jsonb_typeof(p) is distinct from 'object' then raise exception 'MATTER_INVALID_INPUT'; end if;
  if jsonb_typeof(p->'anchors') is distinct from 'array'
    or jsonb_array_length(p->'anchors') not between 1 and 50 then raise exception 'MATTER_ANCHORS_REQUIRED'; end if;
  if p ? 'participants' and (jsonb_typeof(p->'participants') is distinct from 'array'
    or jsonb_array_length(p->'participants') > 200) then raise exception 'MATTER_INVALID_PARTICIPANTS'; end if;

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
    if v_auth = '' or v_jur = '' or v_type = '' or v_norm = '' then raise exception 'MATTER_INVALID_ANCHOR'; end if;
    -- Serialises concurrent claims on one anchor so the ownership check cannot race.
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(chr(31), v_auth, v_jur, v_type, v_norm), 3707));
    select x.entity_id into v_owner from public.entity_matter_anchors x
      where x.issuing_authority = v_auth and x.jurisdiction = v_jur
        and x.record_type = v_type and x.normalized_reference = v_norm;
    if found then
      if v_owner <> v_id then raise exception 'MATTER_ANCHOR_OWNED'; end if;
    else
      insert into public.entity_matter_anchors(entity_id, issuing_authority, jurisdiction, record_type,
          reference, normalized_reference, source_identity, source_record_id, source_sha256)
        values (v_id, v_auth, v_jur, v_type, v_ref, v_norm,
          a->>'source_identity', a->>'source_record_id', a->>'source_sha256');
    end if;
  end loop;

  for r in select value from jsonb_array_elements(coalesce(p->'participants', '[]'::jsonb)) loop
    select e.id into v_entity from public.entities e
      where e.id = nullif(r->>'entity_id', '')::uuid and e.type <> 'matter'::public.entity_type;
    if not found then raise exception 'MATTER_PARTICIPANT_INVALID'; end if;
    v_text := public.entity_held_source_text(r->>'source_identity', r->>'source_record_id');
    if v_text is null then raise exception 'MATTER_PARTICIPANT_SOURCE_MISSING'; end if;
    if encode(sha256(convert_to(v_text, 'UTF8')), 'hex') is distinct from r->>'source_sha256' then
      raise exception 'MATTER_PARTICIPANT_SOURCE_MISMATCH';
    end if;
    v_start := (r->>'span_start')::int; v_end := (r->>'span_end')::int;
    if v_start is null and v_end is null then
      if r->>'level' = 'confirmed' then raise exception 'MATTER_PARTICIPANT_SPAN_REQUIRED'; end if;
    elsif v_start is null or v_end is null or v_start < 0 or v_end <= v_start
      or v_end > char_length(v_text) or v_end - v_start > 4000 then
      raise exception 'MATTER_PARTICIPANT_SPAN_INVALID';
    end if;
    insert into public.entity_matter_participants(matter_id, entity_id, role, level,
        source_identity, source_record_id, source_sha256, span_start, span_end)
      values (v_id, v_entity, r->>'role', r->>'level', r->>'source_identity', r->>'source_record_id',
        r->>'source_sha256', v_start, v_end)
      on conflict do nothing;
  end loop;

  return v_id;
end $$;

-- Row level security is on for these tables, and on Azure service_role does not bypass
-- it, so without a policy every service_role read returns nothing and every insert is
-- refused. Production tables carry migration_service_role_access; these new ones get
-- the same. Table grants still limit service_role to what each table allows.
do $$
declare t text;
begin
  foreach t in array array['entity_dependencies','entity_evidence_retractions','entity_reevaluation_queue',
    'entity_matter_anchors','entity_matter_participants','entity_person_name_surfaces'] loop
    if to_regclass('public.' || t) is null then continue; end if;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t
        and policyname = 'migration_service_role_access') then
      execute format('create policy migration_service_role_access on public.%I as permissive for all '
        || 'to service_role using (true) with check (true)', t);
    end if;
  end loop;
end $$;

revoke all on function public.entity_source_record_key(text, text), public.entity_held_source_text(text, text)
  from public, anon, authenticated;
grant execute on function public.entity_source_record_key(text, text), public.entity_held_source_text(text, text)
  to service_role;

commit;
