-- Phase 3.7 milestone 1, Task 3: matters as entities with hard anchors.
-- A reference establishes the same matter only within one issuing authority, jurisdiction
-- and record type. A reused number under another authority is a different matter.
-- store_matter refuses an anchor already owned by another matter (MATTER_ANCHOR_OWNED);
-- shared people, topics or dates never join matters here.
alter type public.entity_type add value if not exists 'matter';

begin;

-- Mirrors normalizeMatterReference in lib/entities/matters.ts: uppercase, unify whitespace,
-- '/', '.' and '-' runs into one '-', trim separators. Digits are never altered.
create function public.normalize_matter_reference(p text)
returns text language sql immutable strict parallel safe set search_path=pg_catalog as $$
  select upper(regexp_replace(regexp_replace(p, '[[:space:]/.-]+', '-', 'g'), '^-+|-+$', '', 'g'))
$$;

create table public.entity_matter_anchors (
  entity_id uuid not null references public.entities(id),
  issuing_authority text not null check (issuing_authority <> '' and issuing_authority = lower(btrim(issuing_authority))),
  jurisdiction text not null check (jurisdiction <> '' and jurisdiction = lower(btrim(jurisdiction))),
  record_type text not null check (record_type <> '' and record_type = lower(btrim(record_type))),
  reference text not null check (btrim(reference) <> '' and length(reference) <= 300),
  normalized_reference text not null check (normalized_reference <> ''
    and normalized_reference = public.normalize_matter_reference(reference)),
  source_identity text not null check (btrim(source_identity) <> ''),
  source_record_id text not null check (btrim(source_record_id) <> ''),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  constraint entity_matter_anchor_unique unique (issuing_authority, jurisdiction, record_type, normalized_reference)
);
create index entity_matter_anchors_entity_idx on public.entity_matter_anchors(entity_id);

create table public.entity_matter_participants (
  matter_id uuid not null references public.entities(id),
  entity_id uuid not null references public.entities(id),
  role text not null check (role in ('witness','implicated_person','investigator','evidence_leader','complainant','respondent')),
  level text not null check (level in ('confirmed','probable','unresolved')),
  source_identity text not null check (btrim(source_identity) <> ''),
  source_record_id text not null check (btrim(source_record_id) <> ''),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  span_start int,
  span_end int,
  created_at timestamptz not null default clock_timestamp(),
  check (matter_id <> entity_id),
  check ((span_start is null and span_end is null) or (span_start >= 0 and span_end > span_start)),
  primary key (matter_id, entity_id, role, source_record_id)
);
create index entity_matter_participants_entity_idx on public.entity_matter_participants(entity_id);

-- p: { "matter_id"?: uuid, "name"?: text (required when matter_id is absent),
--      "anchors": [{ issuing_authority, jurisdiction, record_type, reference,
--                    source_identity, source_record_id, source_sha256 }] (1-50),
--      "participants"?: [{ entity_id, role, level, source_identity, source_record_id,
--                          source_sha256, span_start?, span_end? }] (0-200) }
-- Without matter_id a new matter is created. With matter_id, anchors and participants are
-- added to that matter; rows it already holds are left unchanged, so a replay inserts nothing.
create function public.store_matter(p jsonb)
returns uuid language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  v_id uuid; v_owner uuid; a jsonb; r jsonb; v_entity uuid;
  v_auth text; v_jur text; v_type text; v_ref text; v_norm text;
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
    insert into public.entity_matter_participants(matter_id, entity_id, role, level,
        source_identity, source_record_id, source_sha256, span_start, span_end)
      values (v_id, v_entity, r->>'role', r->>'level', r->>'source_identity', r->>'source_record_id',
        r->>'source_sha256', (r->>'span_start')::int, (r->>'span_end')::int)
      on conflict do nothing;
  end loop;

  return v_id;
end $$;

-- Append-only for the application: rows are added, never edited or removed in place.
alter table public.entity_matter_anchors enable row level security;
alter table public.entity_matter_participants enable row level security;
revoke all on public.entity_matter_anchors, public.entity_matter_participants from public, anon, authenticated, service_role;
grant select, insert on public.entity_matter_anchors, public.entity_matter_participants to service_role;
revoke all on function public.normalize_matter_reference(text), public.store_matter(jsonb) from public, anon, authenticated;
grant execute on function public.normalize_matter_reference(text), public.store_matter(jsonb) to service_role;

commit;
