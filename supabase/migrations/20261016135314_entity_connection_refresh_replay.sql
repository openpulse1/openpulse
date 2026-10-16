-- An immutable connection can be revalidated against a refreshed register without being rewritten.
create or replace function public.store_evidence_connections(p_connections jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare item jsonb; prior jsonb; affected integer; inserted_count integer:=0; unchanged_count integer:=0;
begin
  if jsonb_typeof(p_connections) is distinct from 'array' or jsonb_array_length(p_connections)>500 then raise exception 'INVALID_EVIDENCE_BATCH'; end if;
  for item in select value from jsonb_array_elements(p_connections) order by value->>'id' loop
    select body into prior from public.entity_evidence_connections where id=item->>'id';
    if found then
      if prior is distinct from item then
        if prior-'allocationVersionId' is distinct from item-'allocationVersionId' then raise exception 'EVIDENCE_REPLAY_CONFLICT'; end if;
        if item->>'allocationReason'='source_verified_organization_context' then perform public.validate_organization_evidence_connection(item);
        elsif item->>'allocationReason'='source_verified_institution_context' then perform public.validate_institution_evidence_connection(item);
        else perform public.validate_entity_evidence_connection(item); end if;
      end if;
      unchanged_count:=unchanged_count+1;
    else
      insert into public.entity_evidence_connections(id,observation_id,identity_key,allocation_version_id,published_at,source_identity,source_record_id,body)
        values(item->>'id',item->>'observationId',item->>'identityKey',item->>'allocationVersionId',
          (item->>'publishedAt')::timestamptz,item->>'sourceIdentity',item->>'sourceRecordId',item)
        on conflict(id) do nothing;
      get diagnostics affected=row_count;
      select body into strict prior from public.entity_evidence_connections where id=item->>'id';
      if prior is distinct from item then raise exception 'EVIDENCE_REPLAY_CONFLICT'; end if;
      inserted_count:=inserted_count+affected; unchanged_count:=unchanged_count+1-affected;
    end if;
  end loop;
  return jsonb_build_object('inserted',inserted_count,'unchanged',unchanged_count);
end;
$$;
revoke all on function public.store_evidence_connections(jsonb) from public,anon,authenticated;
grant execute on function public.store_evidence_connections(jsonb) to service_role;
