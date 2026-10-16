-- Publication changes canonical state only after the full frozen census and
-- current archived register agree. Version proof is separate from stable identity.
create table public.entity_publication_receipts (
  id text primary key check(id ~ '^[a-f0-9]{64}$'),
  request_sha256 text not null check(request_sha256 ~ '^[a-f0-9]{64}$'),
  manifest jsonb not null,
  entities_inserted integer not null check(entities_inserted>=0),
  bindings_inserted integer not null check(bindings_inserted>=0),
  bindings_reused integer not null check(bindings_reused>=0),
  connections_inserted integer not null check(connections_inserted>=0),
  created_at timestamptz not null default clock_timestamp()
);
create table public.entity_publication_binding_versions (
  publication_hash text not null references public.entity_publication_receipts(id) deferrable initially deferred,
  identity_key text not null references public.entity_authority_bindings(identity_key),
  version_id text not null,
  body jsonb not null,
  primary key(publication_hash,identity_key),
  foreign key(version_id,identity_key) references public.entity_register_names(version_id,identity_key)
);
alter table public.entity_publication_receipts enable row level security;
alter table public.entity_publication_binding_versions enable row level security;
revoke all on public.entity_publication_receipts,public.entity_publication_binding_versions from public,anon,authenticated,service_role;
grant select,insert on public.entity_publication_receipts,public.entity_publication_binding_versions to service_role;

-- Stable serialization of the manifest (its object keys and numeric counters are schema-bound).
create function public.entity_publication_json(p jsonb)
returns text language plpgsql immutable strict security invoker set search_path=pg_catalog,public as $$
begin
  if jsonb_typeof(p)='object' then
    return '{'||coalesce((select string_agg(to_jsonb(key)::text||':'||public.entity_publication_json(value),',' order by key collate "C") from jsonb_each(p)),'')||'}';
  elsif jsonb_typeof(p)='array' then
    return '['||coalesce((select string_agg(public.entity_publication_json(value),',' order by n) from jsonb_array_elements(p) with ordinality a(value,n)),'')||']';
  end if;
  return p::text;
end;
$$;
create function public.entity_publication_rows(p text)
returns jsonb language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select coalesce(jsonb_agg(line::jsonb order by n),'[]'::jsonb)
  from string_to_table(rtrim(p,E'\n'),E'\n') with ordinality a(line,n) where p<>'';
$$;
create function public.entity_publication_uuid(p text)
returns uuid language plpgsql immutable strict security invoker set search_path=pg_catalog,public as $$
declare h bytea;
begin
  if p!~'^[a-f0-9]{64}$' then raise exception 'INVALID_IDENTITY_KEY'; end if;
  h:=sha256(decode('6ba7b8109dad11d180b400c04fd430c8','hex')||convert_to('openpulse:authority:'||p,'UTF8'));
  h:=set_byte(set_byte(h,6,(get_byte(h,6)&15)|128),8,(get_byte(h,8)&63)|128);
  return encode(substring(h from 1 for 16),'hex')::uuid;
end;
$$;
create function public.guard_entity_publication()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if tg_op<>'INSERT' then raise exception 'IMMUTABLE_ENTITY_PUBLICATION'; end if;
  if tg_table_name='entity_publication_binding_versions' then
    if new.identity_key is distinct from new.body->>'identityKey' or new.version_id is distinct from new.body->>'versionId'
      then raise exception 'INVALID_PUBLICATION_BINDING'; end if;
    perform public.validate_entity_authority_binding(new.body);
  end if;
  return new;
end;
$$;
create trigger entity_publication_receipts_immutable before update or delete on public.entity_publication_receipts
  for each row execute function public.guard_entity_publication();
create trigger entity_publication_versions_immutable before insert or update or delete on public.entity_publication_binding_versions
  for each row execute function public.guard_entity_publication();

create function public.get_publication_receipt(p_publication_hash text)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
begin
  if p_publication_hash is null or p_publication_hash!~'^[a-f0-9]{64}$' then raise exception 'INVALID_PUBLICATION_HASH'; end if;
  return (select jsonb_build_object('id',id,'publicationHash',id,'manifest',manifest,
    'entitiesInserted',entities_inserted,'bindingsInserted',bindings_inserted,'bindingsReused',bindings_reused,
    'connectionsInserted',connections_inserted,'createdAt',created_at,'replayed',true)
    from public.entity_publication_receipts where id=p_publication_hash);
end;
$$;

create function public.validate_entity_publication_files(p jsonb)
returns void language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare m jsonb:=p->'manifest'; f text; content text; info jsonb; hash text;
begin
  if jsonb_typeof(p) is distinct from 'object' or octet_length(p::text)>67108864
    or (select count(*) from jsonb_object_keys(p))<>5
    or coalesce(p->>'publicationHash','')!~'^[a-f0-9]{64}$'
    or m->>'version' is distinct from 'entity-publication-v2' or m->>'status' is distinct from 'complete'
    or coalesce(m->>'inputSha256','')!~'^[a-f0-9]{64}$' or coalesce(m->>'implementationSha256','')!~'^[a-f0-9]{64}$'
    or m->'clientPublicationEligible' is distinct from 'false'::jsonb
    or m->'productionWrites' is distinct from '0'::jsonb or m->'providerCalls' is distinct from '0'::jsonb
    or m#>'{expectedCanonicalState,requiresRevalidation}' is distinct from 'true'::jsonb
    or jsonb_typeof(p->'files') is distinct from 'object' or (select count(*) from jsonb_object_keys(p->'files'))<>4
    or jsonb_typeof(p->'collection') is distinct from 'object'
    or jsonb_typeof(p->'canonicalJson') is distinct from 'string'
  then raise exception 'INVALID_PUBLICATION_INPUT'; end if;
  foreach f in array array['catalog.jsonl','bindings.jsonl','connections.jsonl','deferrals.jsonl'] loop
    content:=p->'files'->>f; info:=m->'outputs'->'files'->f;
    if jsonb_typeof(p->'files'->f) is distinct from 'string' or content is null
      or (content<>'' and right(content,1)<>E'\n')
      or encode(sha256(convert_to(content,'UTF8')),'hex') is distinct from info->>'sha256'
      or octet_length(content) is distinct from (info->>'bytes')::integer
      or length(content)-length(replace(content,E'\n','')) is distinct from (info->>'rows')::integer
    then raise exception 'PUBLICATION_CONTENT_MISMATCH'; end if;
  end loop;
  hash:=encode(sha256(convert_to(public.entity_publication_json(jsonb_build_object('manifest',m,'artifacts',m#>'{outputs,files}')),'UTF8')),'hex');
  if hash is distinct from p->>'publicationHash' then raise exception 'PUBLICATION_HASH_MISMATCH'; end if;
  if encode(sha256(convert_to(p->>'canonicalJson','UTF8')),'hex') is distinct from m#>>'{inputs,canonicalEntitiesSha256}'
    or m#>>'{inputs,canonicalEntitiesSha256}' is distinct from m#>>'{expectedCanonicalState,exportSha256}'
  then raise exception 'PUBLICATION_CANONICAL_PROOF_MISMATCH'; end if;
end;
$$;

create function public.publish_entity_publication(p_request jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  p jsonb:=p_request; m jsonb:=p_request->'manifest'; hash text:=p_request->>'publicationHash';
  request_hash text; prior text; census jsonb; actual jsonb; expected jsonb; catalog jsonb; bindings jsonb;
  proposals jsonb; item jsonb; proposal jsonb; old_binding jsonb; head public.entity_register_heads;
  archived jsonb; version text; inserted_entities integer:=0; inserted_bindings integer:=0; reused_bindings integer:=0;
  result jsonb;
begin
  perform public.validate_entity_publication_files(p);
  census:=(p->>'canonicalJson')::jsonb;
  catalog:=public.entity_publication_rows(p#>>'{files,catalog.jsonl}');
  bindings:=public.entity_publication_rows(p#>>'{files,bindings.jsonl}');
  select coalesce(jsonb_agg(value->'canonicalProposal'),'[]'::jsonb) into proposals
    from jsonb_array_elements(catalog) where value->'canonicalProposal'<>'null'::jsonb;
  if jsonb_typeof(census) is distinct from 'array' or jsonb_array_length(census)>10000
    or jsonb_array_length(catalog)>10000 or jsonb_array_length(bindings)>1000
    or jsonb_array_length(census) is distinct from (m#>>'{inputs,canonicalEntityCount}')::integer
    or jsonb_array_length(catalog) is distinct from (m#>>'{outputs,catalogCount}')::integer
    or jsonb_array_length(bindings) is distinct from (m#>>'{outputs,bindingCount}')::integer
    or jsonb_array_length(bindings) is distinct from (m#>>'{outputs,verifiedCount}')::integer
    or (select count(*) from jsonb_array_elements(catalog) where value->>'state'='verified')<>jsonb_array_length(bindings)
    or exists(select 1 from jsonb_array_elements(catalog) where coalesce(value->>'state','') not in ('verified','deferred'))
    or jsonb_array_length(catalog)-jsonb_array_length(bindings) is distinct from (m#>>'{outputs,deferredCount}')::integer
    or (m#>>'{outputs,deferralCount}')::integer is distinct from (m#>>'{outputs,files,deferrals.jsonl,rows}')::integer
    or (m#>>'{outputs,deferralCount}')::integer-(m#>>'{outputs,deferredCount}')::integer is distinct from (m#>>'{outputs,observationDeferralCount}')::integer
    or (m#>>'{outputs,observationDeferralCount}')::integer is distinct from (m#>>'{inputs,observationCount}')::integer
    or jsonb_array_length(proposals) is distinct from (m#>>'{expectedCanonicalState,proposedEntities}')::integer
    or jsonb_array_length(proposals) is distinct from (m#>>'{expectedCanonicalState,plannedBindings}')::integer
    or jsonb_array_length(bindings)-jsonb_array_length(proposals) is distinct from (m#>>'{expectedCanonicalState,existingBindings}')::integer
    or p#>>'{files,connections.jsonl}' is distinct from '' or m#>'{outputs,connectionCount}' is distinct from '0'::jsonb
    or (select count(distinct (value->>'id')::uuid) from jsonb_array_elements(census))<>jsonb_array_length(census)
    or (select count(distinct value->>'identityKey') from jsonb_array_elements(bindings))<>jsonb_array_length(bindings)
  then raise exception 'INVALID_PUBLICATION_CENSUS'; end if;
  -- Use the register collector's lock before acquiring table/row locks, preserving lock order.
  perform pg_advisory_xact_lock(hashtextextended('za-parliament-members',0));
  request_hash:=encode(sha256(convert_to(p::text,'UTF8')),'hex');
  select request_sha256 into prior from public.entity_publication_receipts where id=hash;
  if found then
    if prior is distinct from request_hash then raise exception 'PUBLICATION_REPLAY_CONFLICT'; end if;
    return public.get_publication_receipt(hash);
  end if;
  if (m->>'expiry') is null or (m->>'expiry')::timestamptz<=clock_timestamp() then raise exception 'PUBLICATION_EXPIRED'; end if;
  -- This conflicts with every canonical INSERT/UPDATE/DELETE, including writers which do not take advisory locks.
  lock table public.entities in share row exclusive mode;
  select * into head from public.entity_register_heads where register_id='za-parliament-members' for share;
  version:=p#>>'{collection,receipt,snapshotSha256}';
  select collection into archived from public.entity_register_versions where id=version;
  if head.register_id is null or head.revoked or head.version_id is distinct from version
    or head.observed_at>clock_timestamp() or head.observed_at<=clock_timestamp()-interval '7 days'
    or archived is distinct from p->'collection'
    or p#>'{collection,receipt,revoked}' is distinct from 'false'::jsonb
    or p#>>'{collection,snapshot,registerId}' is distinct from 'za-parliament-members'
  then raise exception 'PUBLICATION_REGISTER_CHANGED'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type::text,'metadata',metadata) order by id),'[]'::jsonb)
    into actual from public.entities;
  select coalesce(jsonb_agg(jsonb_build_object('id',(value->>'id')::uuid,'name',value->>'name','type',value->>'type',
    'metadata',coalesce(value->'metadata','{}'::jsonb)) order by (value->>'id')::uuid),'[]'::jsonb) into expected from jsonb_array_elements(census);
  if actual is distinct from expected then raise exception 'PUBLICATION_CANONICAL_CHANGED'; end if;
  for item in select value from jsonb_array_elements(catalog) where value->>'state'='verified' loop
    if item->>'versionId' is distinct from version or item->'profile'->'role' is distinct from 'null'::jsonb
      or not exists(select 1 from jsonb_array_elements(bindings) b where b->>'identityKey'=item->>'identityKey'
        and b->>'entityId'=item->>'proposedCanonicalId' and b->>'versionId'=version)
    then raise exception 'PUBLICATION_BINDING_CENSUS_MISMATCH'; end if;
    proposal:=item->'canonicalProposal';
    if proposal<>'null'::jsonb then
      if (proposal->>'id')::uuid is distinct from public.entity_publication_uuid(item->>'identityKey')
        or proposal->>'name' is distinct from item->>'name' or proposal->>'type' is distinct from 'person'
        or proposal->'metadata' is distinct from jsonb_build_object('authorityKeys',jsonb_build_array(item->>'identityKey'))
      then raise exception 'INVALID_PUBLICATION_PROPOSAL'; end if;
      insert into public.entities(id,name,slug,type,metadata,active)
        values((proposal->>'id')::uuid,proposal->>'name',proposal->>'id','person',proposal->'metadata',true);
      inserted_entities:=inserted_entities+1;
    end if;
  end loop;
  if inserted_entities<>jsonb_array_length(proposals) then raise exception 'PUBLICATION_PROPOSAL_COUNT_MISMATCH'; end if;
  for item in select value from jsonb_array_elements(bindings) order by value->>'identityKey' loop
    perform pg_advisory_xact_lock(hashtextextended(item->>'identityKey',1));
    perform public.validate_entity_authority_binding(item);
    select body into old_binding from public.entity_authority_bindings where identity_key=item->>'identityKey';
    if found then
      if old_binding->>'entityId' is distinct from item->>'entityId' or old_binding->>'registerId' is distinct from item->>'registerId'
        or old_binding->>'authorityId' is distinct from item->>'authorityId' then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
      reused_bindings:=reused_bindings+1;
    else
      perform public.store_authority_binding(item); inserted_bindings:=inserted_bindings+1;
    end if;
    insert into public.entity_publication_binding_versions(publication_hash,identity_key,version_id,body)
      values(hash,item->>'identityKey',item->>'versionId',item);
  end loop;
  insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted)
    values(hash,request_hash,m,inserted_entities,inserted_bindings,reused_bindings,0);
  result:=public.get_publication_receipt(hash);
  return jsonb_set(result,'{replayed}','false');
end;
$$;
revoke all on function public.entity_publication_json(jsonb),public.entity_publication_rows(text),public.entity_publication_uuid(text),
  public.guard_entity_publication(),public.get_publication_receipt(text),public.validate_entity_publication_files(jsonb),public.publish_entity_publication(jsonb)
  from public,anon,authenticated;
grant execute on function public.entity_publication_json(jsonb),public.entity_publication_rows(text),public.entity_publication_uuid(text),
  public.guard_entity_publication(),public.get_publication_receipt(text),public.validate_entity_publication_files(jsonb),public.publish_entity_publication(jsonb)
  to service_role;
