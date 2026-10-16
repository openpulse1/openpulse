-- Bound preview reads to their delivered page and preserve one row for pagination.
-- Every head, canonical owner and source is still read in the same fresh statement.
create or replace function public.load_entity_query_context_v2(p_names text[],p_words text[],p_archive_versions text[],p_entity_ids text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb;
begin
  if coalesce(cardinality(p_archive_versions),0)>8 or coalesce(cardinality(p_entity_ids),0)>10
    or exists(select 1 from unnest(p_archive_versions) v where v is null or v !~ '^[a-f0-9]{64}$')
    or exists(select 1 from unnest(p_entity_ids) e where e is null or e !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
    or coalesce(cardinality(p_names),0)>512 or coalesce(cardinality(p_words),0)>64
    or exists(select 1 from unnest(p_names) n where n is null or length(n) not between 1 and 512)
    or exists(select 1 from unnest(p_words) w where w is null or length(w) not between 1 and 80)
  then raise exception 'INVALID_QUERY_CONTEXT_REQUEST'; end if;
  with live as materialized (
    select h.register_id,h.version_id,h.revoked from public.entity_register_heads h
    where not h.revoked and h.observed_at<=now() and h.observed_at>now()-interval '7 days'
      and h.register_id in ('za-parliament-members','za-non-parliament-institutions','za-verified-organizations')
  ), matches as materialized (
    select n.identity_key,n.record_id,n.normalized_name,n.version_id,b.entity_id
    from public.entity_register_names n join live h on h.version_id=n.version_id
    left join public.entity_authority_bindings b on b.identity_key=n.identity_key
    left join public.entities e on e.id=b.entity_id
    where b.entity_id::text=any(p_entity_ids) or n.normalized_name=any(p_names)
      or e.type::text in ('institution','political_party','company','context') and (
        n.normalized_name=any(p_words)
        or exists(select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(e.metadata->'aliases')='array' then e.metadata->'aliases' else '[]'::jsonb end
        ) a(value) where public.entity_connection_name(a.value)=any(p_words)
          or public.entity_connection_name(a.value)=any(p_names)))
    order by n.normalized_name,n.identity_key limit 51
  ), selected_heads as materialized (
    select h.* from live h where h.version_id in (select m.version_id from matches m)
  ), bindings as materialized (
    select b.* from public.entity_authority_bindings b where b.entity_id in (select m.entity_id from matches m)
  ), evidence as materialized (
    select found.* from (select entity_id,array_agg(identity_key) keys from bindings group by entity_id) owner
    cross join lateral public.lookup_entity_evidence(owner.keys,case when cardinality(p_entity_ids)>1 then 2 when cardinality(p_entity_ids)=1 then 5 else 15 end,null) found
  ), source_keys as materialized (
    select distinct body->>'sourceIdentity' source_identity,split_part(body->>'sourceRecordId',':',1) source_record_id from evidence
  )
  select jsonb_build_object('version','entity-query-context-v1','observedAt',statement_timestamp(),
    'references',coalesce((select jsonb_agg(jsonb_build_object('identity_key',n.identity_key,'record_id',n.record_id,
      'normalized_name',n.normalized_name,'version_id',n.version_id)) from public.entity_register_names n
      where n.version_id in (select h.version_id from selected_heads h)),'[]'::jsonb),
    'heads',coalesce((select jsonb_agg(to_jsonb(h)) from selected_heads h),'[]'::jsonb),
    'archives',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'collection',v.collection)) from public.entity_register_versions v
      where v.id in (select h.version_id from selected_heads h) and not v.id=any(coalesce(p_archive_versions,array[]::text[]))),'[]'::jsonb),
    'canonicals',coalesce((select jsonb_agg(jsonb_build_object('identityKey',m.identity_key,'rows',
      (select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from public.find_entity_canonical_identities(m.identity_key,m.normalized_name) c))) from matches m),'[]'::jsonb),
    'bindings',coalesce((select jsonb_agg(jsonb_build_object('body',b.body)) from bindings b),'[]'::jsonb),
    'evidence',coalesce((select jsonb_agg(to_jsonb(e)) from evidence e),'[]'::jsonb),
    'sources',coalesce((select jsonb_agg(jsonb_build_object('source_identity',s.source_identity,'source_record_id',s.source_record_id,
      'record',public.entity_connection_source(s.source_identity,s.source_record_id))) from source_keys s),'[]'::jsonb)) into result;
  if octet_length(result::text)>16000000 then raise exception 'QUERY_CONTEXT_TOO_LARGE'; end if;
  return result;
end;
$$;
revoke all on function public.load_entity_query_context_v2(text[],text[],text[],text[]) from public,anon,authenticated;
grant execute on function public.load_entity_query_context_v2(text[],text[],text[],text[]) to service_role;
