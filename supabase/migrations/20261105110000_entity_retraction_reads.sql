-- Phase 3.7 milestone 1, Task 4: a retracted evidence connection never reaches PULSE.
-- Both evidence lookups are the Task 1 definitions with one added filter; the entity query
-- context functions and lookup_entity_evidence read through them, so every path is covered.
-- Requires 20261017010000 and 20261105100000 (entity_evidence_retractions).
begin;

create or replace function public.lookup_nonperson_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns table(id text,body jsonb,payload jsonb,published_at timestamptz)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare cursor_date timestamptz; cursor_id text;
begin
  if coalesce(cardinality(p_identity_keys),0) not between 1 and 50 or p_limit not between 1 and 50
    or exists(select 1 from unnest(p_identity_keys) key where key is null or key!~'^[a-f0-9]{64}$')
  then raise exception 'INVALID_EVIDENCE_LOOKUP'; end if;
  if p_cursor is not null then
    if p_cursor!~'^(null|[^|]+)[|][a-f0-9]{64}$' then raise exception 'INVALID_EVIDENCE_CURSOR'; end if;
    cursor_id:=split_part(p_cursor,'|',2);cursor_date:=nullif(split_part(p_cursor,'|',1),'null')::timestamptz;
  end if;
  return query select c.id,c.body,o.payload,c.published_at from public.entity_evidence_connections c
    join public.entity_authority_bindings b on b.identity_key=c.identity_key
    join public.entity_discovery_observations o on o.id=c.observation_id
    where c.identity_key=any(p_identity_keys) and b.register_id<>'za-verified-people'
      and not exists(select 1 from public.entity_evidence_retractions retracted where retracted.connection_id=c.id)
      and exists(select 1 from public.entity_register_heads h
        join public.entity_register_names n on n.version_id=h.version_id and n.identity_key=c.identity_key
        where h.register_id=b.register_id and not h.revoked and h.observed_at<=now() and h.observed_at>now()-interval '7 days')
      and (p_cursor is null or c.published_at<cursor_date or c.published_at=cursor_date and c.id>cursor_id)
    order by c.published_at desc,c.id limit p_limit+1;
end;
$$;

create or replace function public.lookup_person_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns table(id text,body jsonb,payload jsonb,published_at timestamptz)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare cursor_date timestamptz; cursor_id text;
begin
  if coalesce(cardinality(p_identity_keys),0) not between 1 and 50 or p_limit not between 1 and 50
    or exists(select 1 from unnest(p_identity_keys) key where key is null or key!~'^[a-f0-9]{64}$')
  then raise exception 'INVALID_EVIDENCE_LOOKUP'; end if;
  if p_cursor is not null then
    if p_cursor!~'^(null|[^|]+)[|][a-f0-9]{64}$' then raise exception 'INVALID_EVIDENCE_CURSOR'; end if;
    cursor_id:=split_part(p_cursor,'|',2);cursor_date:=nullif(split_part(p_cursor,'|',1),'null')::timestamptz;
  end if;
  return query select c.id,c.body,o.payload,c.published_at from public.entity_evidence_connections c
    join public.entity_authority_bindings b on b.identity_key=c.identity_key and b.register_id='za-verified-people'
    join public.entity_discovery_observations o on o.id=c.observation_id
    where c.identity_key=any(p_identity_keys)
      and not exists(select 1 from public.entity_evidence_retractions retracted where retracted.connection_id=c.id)
      and exists(select 1 from public.readable_person_binding_versions() current
        join public.entity_register_versions v on v.id=current.version_id
        where current.identity_key=c.identity_key and v.observed_at<=now() and v.observed_at>now()-interval '7 days')
      and (select count(distinct s.identity_key) from public.readable_person_name_surfaces() s
        where s.normalized_name=public.entity_connection_name(c.body->>'name'))=1
      and (p_cursor is null or c.published_at<cursor_date or c.published_at=cursor_date and c.id>cursor_id)
    order by c.published_at desc,c.id limit p_limit+1;
end;
$$;

commit;
