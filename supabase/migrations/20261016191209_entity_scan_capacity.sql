-- Existing immutable observations replay through an indexed read without another heap or TOAST write.
create or replace function public.stage_entity_discovery_observations(p_rows jsonb)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  item jsonb;
  prior jsonb;
  inserted_count integer := 0;
  unchanged_count integer := 0;
  affected integer;
  first_char integer;
  last_char integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'INVALID_DISCOVERY_BATCH';
  end if;
  for item in select value from jsonb_array_elements(p_rows) order by value->>'id' loop
    -- Exact replay must not allocate and discard another copy of the source text.
    select payload into prior from public.entity_discovery_observations where id=item->>'id';
    if found then
      if prior is distinct from item then raise exception 'DISCOVERY_REPLAY_CONFLICT'; end if;
      unchanged_count:=unchanged_count+1;
      continue;
    end if;
    if jsonb_typeof(item) is distinct from 'object'
      or coalesce(item->>'version','') not in ('entity-discovery-v1','entity-discovery-v2')
      or item->>'state' is distinct from 'unresolved'
      or item->'clientVisible' is distinct from 'false'::jsonb
      or coalesce(item->>'id', '') !~ '^[a-f0-9]{64}$'
      or coalesce(item->>'sourceSha256', '') !~ '^[a-f0-9]{64}$'
      or coalesce(item->>'contentSha256', '') !~ '^[a-f0-9]{64}$'
      or coalesce(length(item->>'sourceIdentity'), 0) not between 1 and 256
      or coalesce(length(item->>'sourceRecordId'), 0) not between 1 and 256
      or coalesce(length(item->>'normalizedName'), 0) not between 1 and 256
      or coalesce(length(item->>'name'), 0) not between 1 and 256
      or coalesce(length(item->>'text'), 0) not between 1 and 1000000
      or coalesce(item->>'start', '') !~ '^[0-9]+$'
      or coalesce(item->>'end', '') !~ '^[0-9]+$'
      or coalesce(item->>'sourceClass', '') not in ('document','news','parliament','party_statement','social','video','official_register')
    then raise exception 'INVALID_DISCOVERY_OBSERVATION'; end if;
    first_char := (item->>'start')::integer;
    last_char := (item->>'end')::integer;
    if last_char <= first_char or last_char > length(item->>'text')
      or substring(item->>'text' from first_char + 1 for last_char - first_char) is distinct from item->>'name'
      or encode(sha256(convert_to(item->>'text', 'UTF8')), 'hex') is distinct from item->>'contentSha256'
    then raise exception 'DISCOVERY_EVIDENCE_MISMATCH'; end if;
    insert into public.entity_discovery_observations(id, source_identity, content_sha256, normalized_name, payload)
      values(item->>'id', item->>'sourceIdentity', item->>'contentSha256', item->>'normalizedName', item)
      on conflict (id) do nothing;
    get diagnostics affected = row_count;
    if affected = 1 then inserted_count := inserted_count + 1;
    else
      select payload into strict prior from public.entity_discovery_observations where id = item->>'id';
      if prior is distinct from item then raise exception 'DISCOVERY_REPLAY_CONFLICT'; end if;
      unchanged_count := unchanged_count + 1;
    end if;
  end loop;
  return jsonb_build_object('inserted', inserted_count, 'unchanged', unchanged_count);
end;
$$;
revoke all on function public.stage_entity_discovery_observations(jsonb) from public, anon, authenticated;
grant execute on function public.stage_entity_discovery_observations(jsonb) to service_role;
