-- Immutable, source-bound connections; no source text, tags, vectors or watchlists are rewritten.
create function public.entity_connection_pair_hash(p_left text,p_right text)
returns text language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select encode(sha256(convert_to('['||to_json(p_left)::text||','||to_json(p_right)::text||']','UTF8')),'hex');
$$;
create function public.entity_connection_name(p_value text)
returns text language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select trim(regexp_replace(lower(normalize(p_value,NFKC)),'[^[:alnum:]]+',' ','g'));
$$;

create table public.entity_authority_bindings (
  id text primary key check(id ~ '^[a-f0-9]{64}$'),
  identity_key text not null unique check(identity_key ~ '^[a-f0-9]{64}$'),
  entity_id uuid not null references public.entities(id),
  register_id text not null, authority_id text not null,
  version_id text not null,
  body jsonb not null check(jsonb_typeof(body)='object' and body->>'id'=id and body->>'identityKey'=identity_key
    and (body->>'entityId')::uuid=entity_id and body->>'versionId'=version_id),
  created_at timestamptz not null default now(),
  foreign key(version_id,identity_key) references public.entity_register_names(version_id,identity_key)
);
create index entity_authority_bindings_entity_idx on public.entity_authority_bindings(entity_id,identity_key);
create index entity_canonical_authorities_idx on public.entities using gin ((metadata->'authorityKeys'));
create index entity_canonical_connection_name_idx on public.entities(public.entity_connection_name(name));

create table public.entity_evidence_connections (
  id text primary key check(id ~ '^[a-f0-9]{64}$'),
  observation_id text not null references public.entity_discovery_observations(id),
  identity_key text not null references public.entity_authority_bindings(identity_key),
  allocation_version_id text not null,
  published_at timestamptz not null,
  source_identity text not null check(source_identity in ('articles','knowledge_chunks','pmg_content')),
  source_record_id text not null,
  body jsonb not null check(jsonb_typeof(body)='object' and body->>'id'=id
    and body->>'observationId'=observation_id and body->>'identityKey'=identity_key
    and body->>'allocationVersionId'=allocation_version_id and body->>'sourceIdentity'=source_identity
    and body->>'sourceRecordId'=source_record_id and (body->>'publishedAt')::timestamptz=published_at),
  created_at timestamptz not null default now(),
  foreign key(allocation_version_id,identity_key) references public.entity_register_names(version_id,identity_key)
);
create index entity_evidence_connections_identity_idx on public.entity_evidence_connections(identity_key,published_at desc,id);
create index entity_evidence_connections_source_idx on public.entity_evidence_connections(source_identity,source_record_id);
alter table public.entity_authority_bindings enable row level security;
alter table public.entity_evidence_connections enable row level security;
revoke all on public.entity_authority_bindings,public.entity_evidence_connections from public,anon,authenticated,service_role;
grant select,insert on public.entity_authority_bindings,public.entity_evidence_connections to service_role;

create function public.find_entity_canonical_identities(p_identity_key text,p_name text)
returns table(id uuid,name text,type text,authority_keys jsonb)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select e.id,e.name,e.type::text,coalesce(e.metadata->'authorityKeys','[]'::jsonb)
  from public.entities e
  where p_identity_key ~ '^[a-f0-9]{64}$' and length(p_name) between 1 and 256
    and ((e.metadata->'authorityKeys') ? p_identity_key
      or public.entity_connection_name(e.name)=public.entity_connection_name(p_name))
  order by e.id limit 51;
$$;

create function public.validate_entity_authority_binding(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v jsonb; r jsonb; e public.entities;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>7
    or p->>'registerId' is distinct from 'za-parliament-members'
    or coalesce(p->>'authorityId','')='' or jsonb_typeof(p->'evidence') is distinct from 'object'
    or p->>'identityKey' is distinct from public.entity_connection_pair_hash(p->>'registerId',p->>'authorityId')
    or p->>'id' is distinct from public.entity_connection_pair_hash(p->>'identityKey',p->>'entityId')
    or p#>>'{evidence,existingEntityId}' is distinct from p->>'entityId'
    or p#>>'{evidence,snapshotSha256}' is distinct from p->>'versionId'
  then raise exception 'INVALID_AUTHORITY_BINDING'; end if;
  select collection into v from public.entity_register_versions where id=p->>'versionId';
  select value into r from jsonb_array_elements(v#>'{snapshot,records}')
    where value->>'recordId'=p#>>'{evidence,recordId}' and value->>'authorityId'=p->>'authorityId';
  select * into e from public.entities where id=(p->>'entityId')::uuid;
  if r is null or e.id is null or jsonb_typeof(e.metadata->'authorityKeys') is distinct from 'array'
    or not (e.metadata->'authorityKeys' ? (p->>'identityKey'))
    or e.type::text is distinct from r->>'type'
    or public.entity_connection_name(e.name) is distinct from public.entity_connection_name(r->>'name')
    or p#>>'{evidence,name}' is distinct from r->>'name'
    or p#>>'{evidence,recordText}' is distinct from r->>'recordText'
    or p#>>'{evidence,sourceUrl}' is distinct from v#>>'{snapshot,sourceUrl}'
    or p#>>'{evidence,sourceSha256}' is distinct from v#>>'{snapshot,sourceSha256}'
    or p#>>'{evidence,asOf}' is distinct from v#>>'{snapshot,asOf}'
    or not exists(select 1 from public.entity_register_names n where n.version_id=p->>'versionId'
      and n.identity_key=p->>'identityKey' and n.record_id=r->>'recordId')
    or not exists(select 1 from public.entity_register_heads h where h.register_id=p->>'registerId'
      and h.version_id=p->>'versionId' and not h.revoked and h.observed_at<=now()
      and h.observed_at>now()-interval '7 days')
  then raise exception 'CANONICAL_AUTHORITY_PROOF_REQUIRED'; end if;
end;
$$;

create function public.entity_connection_source(p_table text,p_record text)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare raw_id uuid; result jsonb;
begin
  if p_record !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(:[0-9]{1,7})?$' then return null; end if;
  raw_id:=split_part(p_record,':',1)::uuid;
  if p_table='articles' then
    select jsonb_build_object('text',concat_ws(E'\n\n',nullif(title,''),nullif(content,'')),
      'url',url,'publishedAt',published_at,'pageStart',null,'pageEnd',null,'class','news')
    into result from public.articles where id=raw_id and platform='rss';
  elsif p_table='knowledge_chunks' then
    select jsonb_build_object('text',content,'url',source_url,'publishedAt',published_at,
      'pageStart',page_start,'pageEnd',page_end,'class','document')
    into result from public.knowledge_chunks where id=raw_id;
  elsif p_table='pmg_content' then
    select jsonb_build_object('text',concat_ws(E'\n\n',nullif(title,''),nullif(body,'')),
      'url',source_url,'publishedAt',published_at,'pageStart',null,'pageEnd',null,'class','parliament')
    into result from public.pmg_content where id=raw_id;
  end if;
  return result;
end;
$$;
create function public.check_source_record_hash(p_source_identity text,p_source_record_id text,p_source_sha256 text)
returns boolean language sql stable security invoker set search_path=pg_catalog,public as $$
  select coalesce(encode(sha256(convert_to(public.entity_connection_source(p_source_identity,p_source_record_id)->>'text','UTF8')),'hex')=p_source_sha256,false);
$$;

create function public.validate_entity_evidence_connection(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare o jsonb; v jsonb; r jsonb; s jsonb; first_char integer; last_char integer; offset_chars integer; normalized_context text; matches integer;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>17
    or p->>'id' is distinct from public.entity_connection_pair_hash(p->>'observationId',p->>'identityKey')
    or p->>'allocationReason' is distinct from 'name_and_dated_local_context'
    or coalesce(p->>'spanStart','')!~'^[0-9]{1,7}$' or coalesce(p->>'spanEnd','')!~'^[0-9]{1,7}$'
  then raise exception 'INVALID_EVIDENCE_CONNECTION'; end if;
  select payload into o from public.entity_discovery_observations where id=p->>'observationId';
  if o is null or o->>'id' is distinct from p->>'observationId'
    or p->>'sourceIdentity' is distinct from o->>'sourceIdentity' or p->>'sourceRecordId' is distinct from o->>'sourceRecordId'
    or p->>'sourceSha256' is distinct from o->>'sourceSha256' or p->>'contentSha256' is distinct from o->>'contentSha256'
    or p->>'name' is distinct from o->>'name' or p->>'spanStart' is distinct from o->>'start' or p->>'spanEnd' is distinct from o->>'end'
    or p->'sourceUrl' is distinct from o->'sourceUrl' or p->'publishedAt' is distinct from o->'publishedAt'
    or p->'sourceClass' is distinct from o->'sourceClass' or p->'pageStart' is distinct from o->'pageStart' or p->'pageEnd' is distinct from o->'pageEnd'
    or o->>'state' is distinct from 'unresolved' or o->'clientVisible' is distinct from 'false'::jsonb
    or coalesce(o->>'sourceUrl','')='' or coalesce(o->>'publishedAt','')=''
    or length(o->>'text') not between 1 and 2000
  then raise exception 'CONNECTION_OBSERVATION_MISMATCH'; end if;
  first_char:=(p->>'spanStart')::integer; last_char:=(p->>'spanEnd')::integer;
  if last_char<=first_char or last_char>length(o->>'text')
    or substring(o->>'text' from first_char+1 for last_char-first_char) is distinct from p->>'name'
    or encode(sha256(convert_to(o->>'text','UTF8')),'hex') is distinct from p->>'contentSha256'
  then raise exception 'CONNECTION_SPAN_MISMATCH'; end if;
  s:=public.entity_connection_source(p->>'sourceIdentity',p->>'sourceRecordId');
  offset_chars:=coalesce(nullif(split_part(p->>'sourceRecordId',':',2),''),'0')::integer;
  if s is null or length(s->>'text') not between 1 and 1000000
    or encode(sha256(convert_to(s->>'text','UTF8')),'hex') is distinct from p->>'sourceSha256'
    or substring(s->>'text' from offset_chars+1 for length(o->>'text')) is distinct from o->>'text'
    or s->>'url' is distinct from o->>'sourceUrl' or s->>'class' is distinct from o->>'sourceClass'
    or (s->>'publishedAt')::timestamptz is distinct from (o->>'publishedAt')::timestamptz
    or s->'pageStart' is distinct from o->'pageStart' or s->'pageEnd' is distinct from o->'pageEnd'
  then raise exception 'CONNECTION_SOURCE_MISMATCH'; end if;
  select collection into v from public.entity_register_versions where id=p->>'allocationVersionId';
  select value into r from jsonb_array_elements(v#>'{snapshot,records}')
    where public.entity_connection_pair_hash(v#>>'{snapshot,registerId}',value->>'authorityId')=p->>'identityKey';
  if r is null or r->'role' is null or r->'role'='null'::jsonb
    or not exists(select 1 from public.entity_authority_bindings b join public.entity_register_heads h on h.register_id=b.register_id
      where b.identity_key=p->>'identityKey' and h.version_id=p->>'allocationVersionId' and not h.revoked
      and h.observed_at<=now() and h.observed_at>now()-interval '7 days')
    or (o->>'publishedAt')::timestamptz>now()
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  normalized_context:=' '||public.entity_connection_name(o->>'text')||' ';
  select count(*) into matches from jsonb_array_elements(v#>'{snapshot,records}') item
    where item->'role'<>'null'::jsonb
      and public.entity_connection_name(item->>'name')=public.entity_connection_name(p->>'name')
      and (o->>'publishedAt')::timestamptz >= (item#>>'{role,validFrom}')::timestamptz
      and (item#>>'{role,validTo}' is null or (o->>'publishedAt')::timestamptz < (item#>>'{role,validTo}')::timestamptz)
      and position(' '||public.entity_connection_name(item#>>'{role,body}')||' ' in normalized_context)>0
      and position(' '||public.entity_connection_name(item#>>'{role,jurisdiction}')||' ' in normalized_context)>0;
  if matches<>1
    or public.entity_connection_name(r->>'name') is distinct from public.entity_connection_name(p->>'name')
    or (o->>'publishedAt')::timestamptz < (r#>>'{role,validFrom}')::timestamptz
    or (r#>>'{role,validTo}' is not null and (o->>'publishedAt')::timestamptz >= (r#>>'{role,validTo}')::timestamptz)
    or position(' '||public.entity_connection_name(r#>>'{role,body}')||' ' in normalized_context)<=0
    or position(' '||public.entity_connection_name(r#>>'{role,jurisdiction}')||' ' in normalized_context)<=0
    or substring(o->>'text' from greatest(1,first_char-159) for first_char-greatest(0,first_char-160)) ~* '(Geography|Municipality|Municipal name)[[:space:]]*[:=][^|;\n]*$'
    or substring(o->>'text' from last_char+1 for 80) ~ '^[[:space:]]+((Local|District|Metropolitan)[[:space:]]+)?(Municipality|School|University|Foundation)\M'
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
end;
$$;

create function public.guard_entity_connection_insert()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if tg_op<>'INSERT' then raise exception 'IMMUTABLE_ENTITY_CONNECTION'; end if;
  if tg_table_name='entity_authority_bindings' then perform public.validate_entity_authority_binding(new.body);
  else perform public.validate_entity_evidence_connection(new.body); end if;
  return new;
end;
$$;
create trigger entity_authority_bindings_immutable before insert or update or delete on public.entity_authority_bindings
  for each row execute function public.guard_entity_connection_insert();
create trigger entity_evidence_connections_immutable before insert or update or delete on public.entity_evidence_connections
  for each row execute function public.guard_entity_connection_insert();

create function public.store_authority_binding(p_binding jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare prior jsonb; inserted_count integer;
begin
  if jsonb_typeof(p_binding) is distinct from 'object' then raise exception 'INVALID_AUTHORITY_BINDING'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_binding->>'identityKey',1));
  select body into prior from public.entity_authority_bindings where identity_key=p_binding->>'identityKey';
  if found then
    if prior is distinct from p_binding then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
    return jsonb_build_object('inserted',0,'unchanged',1);
  end if;
  insert into public.entity_authority_bindings(id,identity_key,entity_id,register_id,authority_id,version_id,body)
    values(p_binding->>'id',p_binding->>'identityKey',(p_binding->>'entityId')::uuid,p_binding->>'registerId',
      p_binding->>'authorityId',p_binding->>'versionId',p_binding);
  return jsonb_build_object('inserted',1,'unchanged',0);
end;
$$;
create function public.store_evidence_connections(p_connections jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare item jsonb; prior jsonb; affected integer; inserted_count integer:=0; unchanged_count integer:=0;
begin
  if jsonb_typeof(p_connections) is distinct from 'array' or jsonb_array_length(p_connections)>500 then raise exception 'INVALID_EVIDENCE_BATCH'; end if;
  for item in select value from jsonb_array_elements(p_connections) order by value->>'id' loop
    select body into prior from public.entity_evidence_connections where id=item->>'id';
    if found then
      if prior is distinct from item then raise exception 'EVIDENCE_REPLAY_CONFLICT'; end if;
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

create function public.lookup_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns table(id text,body jsonb,payload jsonb,published_at timestamptz)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare cursor_date timestamptz; cursor_id text;
begin
  if coalesce(cardinality(p_identity_keys),0) not between 1 and 50 or p_limit not between 1 and 50
    or exists(select 1 from unnest(p_identity_keys) key where key is null or key!~'^[a-f0-9]{64}$')
  then raise exception 'INVALID_EVIDENCE_LOOKUP'; end if;
  if p_cursor is not null then
    if p_cursor!~'^(null|[^|]+)[|][a-f0-9]{64}$' then raise exception 'INVALID_EVIDENCE_CURSOR'; end if;
    cursor_id:=split_part(p_cursor,'|',2);
    cursor_date:=nullif(split_part(p_cursor,'|',1),'null')::timestamptz;
  end if;
  return query
    select c.id,c.body,o.payload,c.published_at from public.entity_evidence_connections c
    join public.entity_authority_bindings b on b.identity_key=c.identity_key
    join public.entity_register_heads h on h.register_id=b.register_id and not h.revoked
      and h.observed_at<=now() and h.observed_at>now()-interval '7 days'
    join public.entity_register_names n on n.version_id=h.version_id and n.identity_key=c.identity_key
    join public.entity_discovery_observations o on o.id=c.observation_id
    where c.identity_key=any(p_identity_keys)
      and (p_cursor is null or c.published_at<cursor_date or (c.published_at=cursor_date and c.id>cursor_id))
    order by c.published_at desc,c.id limit p_limit+1;
end;
$$;

revoke all on function public.entity_connection_pair_hash(text,text),public.entity_connection_name(text),
  public.find_entity_canonical_identities(text,text),public.validate_entity_authority_binding(jsonb),
  public.entity_connection_source(text,text),public.check_source_record_hash(text,text,text),
  public.validate_entity_evidence_connection(jsonb),public.guard_entity_connection_insert(),
  public.store_authority_binding(jsonb),public.store_evidence_connections(jsonb),public.lookup_entity_evidence(text[],integer,text)
  from public,anon,authenticated;
grant execute on function public.entity_connection_pair_hash(text,text),public.entity_connection_name(text),
  public.find_entity_canonical_identities(text,text),public.validate_entity_authority_binding(jsonb),
  public.entity_connection_source(text,text),public.check_source_record_hash(text,text,text),
  public.validate_entity_evidence_connection(jsonb),public.guard_entity_connection_insert(),
  public.store_authority_binding(jsonb),public.store_evidence_connections(jsonb),public.lookup_entity_evidence(text[],integer,text)
  to service_role;
