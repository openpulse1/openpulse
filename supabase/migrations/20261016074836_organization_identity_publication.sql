-- Source-verified organization identities share the existing evidence storage.
begin;
create or replace function public.store_entity_register(p_collection jsonb, p_names jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  version text := p_collection#>>'{receipt,snapshotSha256}';
  reg text := p_collection#>>'{snapshot,registerId}';
  observed timestamptz := (p_collection#>>'{snapshot,retrievedAt}')::timestamptz;
  prior jsonb;
  item jsonb;
  advanced integer;
begin
  if version is null or version !~ '^[a-f0-9]{64}$'
    or reg is distinct from 'za-parliament-members'
      and reg is distinct from 'za-non-parliament-institutions' and reg is distinct from 'za-verified-organizations'
    or observed is null or observed > now() + interval '1 minute'
    or jsonb_typeof(p_names) is distinct from 'array' or jsonb_array_length(p_names) not between 1 and 1000
    or jsonb_array_length(p_names) is distinct from jsonb_array_length(p_collection#>'{snapshot,records}')
    or encode(sha256(convert_to(p_collection->>'raw','UTF8')), 'hex') is distinct from p_collection#>>'{snapshot,sourceSha256}'
    then raise exception 'INVALID_REGISTER_COLLECTION'; end if;
  perform pg_advisory_xact_lock(hashtextextended(reg, 0));
  insert into public.entity_register_versions(id,register_id,observed_at,collection)
    values(version,reg,observed,p_collection) on conflict do nothing;
  select collection into strict prior from public.entity_register_versions where id=version;
  if prior is distinct from p_collection then raise exception 'REGISTER_REPLAY_CONFLICT'; end if;
  for item in select value from jsonb_array_elements(p_names) loop
    insert into public.entity_register_names(version_id, identity_key, record_id, normalized_name)
      values(version,item->>'identityKey',item->>'recordId',item->>'normalizedName') on conflict do nothing;
    if not exists(select 1 from public.entity_register_names where version_id=version and identity_key=item->>'identityKey'
      and record_id=item->>'recordId' and normalized_name=item->>'normalizedName') then
      raise exception 'REGISTER_INDEX_CONFLICT'; end if;
  end loop;
  if (select count(*) from public.entity_register_names where version_id=version) <> jsonb_array_length(p_names) then
    raise exception 'REGISTER_INDEX_COUNT_MISMATCH'; end if;
  insert into public.entity_register_heads(register_id,version_id,observed_at) values(reg,version,observed)
    on conflict(register_id) do update set version_id=excluded.version_id,observed_at=excluded.observed_at
    where not entity_register_heads.revoked and entity_register_heads.observed_at < excluded.observed_at;
  get diagnostics advanced = row_count;
  return jsonb_build_object('version',version,'records',jsonb_array_length(p_names),'advanced',advanced=1);
end;
$$;

create or replace function public.validate_entity_authority_binding(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v jsonb; r jsonb; e public.entities; proof jsonb;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>7
    or p->>'registerId' is distinct from 'za-parliament-members'
      and p->>'registerId' is distinct from 'za-non-parliament-institutions' and p->>'registerId' is distinct from 'za-verified-organizations'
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
  if p->>'registerId'='za-non-parliament-institutions' then
    select value->'extraction' into proof from jsonb_array_elements((v->>'raw')::jsonb#>'{package,sources}') where value->>'source_url'=p->>'authorityId';
    if proof is null then raise exception 'INSTITUTION_SOURCE_REQUIRED'; end if;
  end if;
  if p->>'registerId'='za-verified-organizations' then
    select jsonb_build_object('source_text',value->>'sourceText','source_url',value->>'sourceUrl',
      'source_sha256',value->>'sourceSha256','retrieved_at',value->>'observedAt') into proof
      from jsonb_array_elements((v->>'raw')::jsonb->'identities') where value->>'authorityId'=p->>'authorityId';
    if proof is null then raise exception 'ORGANIZATION_SOURCE_REQUIRED'; end if;
  end if;
  if r is null or e.id is null or jsonb_typeof(e.metadata->'authorityKeys') is distinct from 'array'
    or not (e.metadata->'authorityKeys' ? (p->>'identityKey'))
    or e.type::text is distinct from r->>'type'
    or public.entity_connection_name(e.name) is distinct from public.entity_connection_name(r->>'name')
    or p#>>'{evidence,name}' is distinct from r->>'name'
    or p#>>'{evidence,recordText}' is distinct from coalesce(proof->>'source_text',r->>'recordText')
    or p#>>'{evidence,sourceUrl}' is distinct from coalesce(proof->>'source_url',v#>>'{snapshot,sourceUrl}')
    or p#>>'{evidence,sourceSha256}' is distinct from coalesce(proof->>'source_sha256',v#>>'{snapshot,sourceSha256}')
    or p#>>'{evidence,asOf}' is distinct from coalesce(proof->>'retrieved_at',v#>>'{snapshot,asOf}')
    or not exists(select 1 from public.entity_register_names n where n.version_id=p->>'versionId'
      and n.identity_key=p->>'identityKey' and n.record_id=r->>'recordId')
    or not exists(select 1 from public.entity_register_heads h where h.register_id=p->>'registerId'
      and h.version_id=p->>'versionId' and not h.revoked and h.observed_at<=now()
      and h.observed_at>now()-interval '7 days')
  then raise exception 'CANONICAL_AUTHORITY_PROOF_REQUIRED'; end if;
end;
$$;

create or replace function public.validate_organization_evidence_connection(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  o jsonb; v jsonb; r jsonb; s jsonb;
  first_char integer; last_char integer; offset_chars integer;
  reg text; inst_name text; proof jsonb; mention_name text;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>17
    or p->>'id' is distinct from public.entity_connection_pair_hash(p->>'observationId',p->>'identityKey')
    or p->>'allocationReason' is distinct from 'source_verified_organization_context'
    or coalesce(p->>'spanStart','')!~'^[0-9]{1,7}$' or coalesce(p->>'spanEnd','')!~'^[0-9]{1,7}$'
  then raise exception 'INVALID_INSTITUTION_CONNECTION'; end if;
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

  -- Load the institution register collection first, then derive register metadata.
  select collection into strict v from public.entity_register_versions where id=p->>'allocationVersionId';
  reg := v#>>'{snapshot,registerId}';
  if reg is distinct from 'za-verified-organizations' then
    raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;

  select value into r from jsonb_array_elements(v#>'{snapshot,records}')
    where public.entity_connection_pair_hash(v#>>'{snapshot,registerId}',value->>'authorityId')=p->>'identityKey';
  if r is null or r->>'type' not in ('institution','political_party','company','context') then
    raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;

  select jsonb_build_object('official_name',value->>'name','aliases',value->'aliases',
    'geographicCode',value->>'geographicCode','boundaryVersion',value->>'boundaryVersion') into proof
    from jsonb_array_elements((v->>'raw')::jsonb->'identities') where value->>'authorityId'=r->>'authorityId';
  if proof is null then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  if r->>'type'='context' and (coalesce(proof->>'geographicCode','')='' or coalesce(proof->>'boundaryVersion','')=''
    or position(' '||public.entity_connection_name(proof->>'geographicCode')||' ' in ' '||public.entity_connection_name(o->>'text')||' ')=0
    or position(' '||public.entity_connection_name(proof->>'boundaryVersion')||' ' in ' '||public.entity_connection_name(o->>'text')||' ')=0)
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  inst_name := public.entity_connection_name(proof->>'official_name');
  mention_name := public.entity_connection_name(o->>'name');
  if mention_name is distinct from inst_name then
    if not exists(select 1 from jsonb_array_elements_text(proof->'aliases') a(value)
      where public.entity_connection_name(a.value)=mention_name
        and (a.value !~ '^[A-Z]{2,4}$' or a.value=o->>'name'))
      or position(' '||inst_name||' ' in ' '||public.entity_connection_name(o->>'text')||' ')=0
    then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  end if;
  if (first_char>0 and substring(o->>'text' from first_char for 1) ~ '[[:alnum:]]')
    or substring(o->>'text' from last_char+1 for 1) ~ '[[:alnum:]]'
    or substring(o->>'text' from last_char+1) ~* '^\s+(Municipality|School|University|Foundation)\M'
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;

  -- Verify the authority binding is current and not revoked.
  if not exists(select 1 from public.entity_authority_bindings b join public.entity_register_heads h on h.register_id=b.register_id
      where b.identity_key=p->>'identityKey' and h.version_id=p->>'allocationVersionId' and not h.revoked
      and h.observed_at<=now() and h.observed_at>now()-interval '7 days')
    or (o->>'publishedAt')::timestamptz>now()
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
end;
$$;

create or replace function public.guard_entity_connection_insert()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if tg_op<>'INSERT' then raise exception 'IMMUTABLE_ENTITY_CONNECTION'; end if;
  if tg_table_name='entity_authority_bindings' then perform public.validate_entity_authority_binding(new.body);
  elsif tg_table_name='entity_evidence_connections' then
    if new.allocation_version_id is null then raise exception 'MISSING_ALLOCATION_VERSION'; end if;
    if new.body->>'allocationReason'='source_verified_institution_context' then
      perform public.validate_institution_evidence_connection(new.body);
    elsif new.body->>'allocationReason'='source_verified_organization_context' then
      perform public.validate_organization_evidence_connection(new.body);
    else
      perform public.validate_entity_evidence_connection(new.body);
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.find_entity_canonical_identities(p_identity_key text,p_name text)
returns table(id uuid,name text,type text,authority_keys jsonb)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with institution_names as (
    select public.entity_connection_name(a.value) as name
    from public.entities owner
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(owner.metadata->'aliases')='array' then owner.metadata->'aliases' else '[]'::jsonb end
      || jsonb_build_array(owner.name)) a(value)
    where owner.type::text in ('institution','political_party','company','context') and owner.metadata->'authorityKeys' ? p_identity_key
  )
  select e.id,e.name,e.type::text,coalesce(e.metadata->'authorityKeys','[]'::jsonb)
  from public.entities e
  where p_identity_key ~ '^[a-f0-9]{64}$' and length(p_name) between 1 and 256
    and (e.metadata->'authorityKeys' ? p_identity_key
      or public.entity_connection_name(e.name)=public.entity_connection_name(p_name)
      or exists(select 1 from institution_names n where n.name=public.entity_connection_name(e.name)
        or n.name=public.entity_connection_name(e.metadata->>'alias')
        or exists(select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(e.metadata->'aliases')='array' then e.metadata->'aliases' else '[]'::jsonb end
        ) a(value) where public.entity_connection_name(a.value)=n.name)))
  order by e.id limit 51;
$$;

create function public.publish_organization_identities(p_request jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  pub_hash text:=p_request->>'publicationHash'; req_hash text; prior_hash text;
  archive jsonb; item jsonb; proof jsonb; e public.entities; expected jsonb; names jsonb; prior_binding jsonb;
  version text:=p_request->>'versionId'; bindings integer:=0; reused integer:=0; inserted integer:=0; corrections integer:=0;
begin
  if jsonb_typeof(p_request) is distinct from 'object' or octet_length(p_request::text)>32000000
    or coalesce(pub_hash,'')!~'^[a-f0-9]{64}$' or coalesce(version,'')!~'^[a-f0-9]{64}$'
    or p_request->>'registerId' is distinct from 'za-verified-organizations'
    or jsonb_typeof(p_request->'corrections') is distinct from 'array'
    or jsonb_array_length(p_request->'corrections') not between 1 and 1000
  then raise exception 'INVALID_ORGANIZATION_PUBLICATION'; end if;
  perform pg_advisory_xact_lock(hashtextextended('za-verified-organizations',0));
  req_hash:=encode(sha256(convert_to(p_request::text,'UTF8')),'hex');
  select request_sha256 into prior_hash from public.entity_publication_receipts where id=pub_hash;
  if found then
    if prior_hash is distinct from req_hash then raise exception 'PUBLICATION_REPLAY_CONFLICT'; end if;
    return jsonb_build_object('publicationHash',pub_hash,'replayed',true);
  end if;
  perform public.store_entity_register(p_request->'collection',p_request->'names');
  if not exists(select 1 from public.entity_register_heads where register_id='za-verified-organizations'
    and version_id=version and not revoked and observed_at<=now() and observed_at>now()-interval '7 days')
  then raise exception 'PUBLICATION_REGISTER_CHANGED'; end if;
  select (collection->>'raw')::jsonb into archive from public.entity_register_versions where id=version;
  if archive->>'version' is distinct from 'organization-source-archive-v1'
    or jsonb_array_length(archive->'identities') is distinct from jsonb_array_length(p_request->'corrections')
    or (select count(distinct value->>'entityId') from jsonb_array_elements(p_request->'corrections'))<>jsonb_array_length(p_request->'corrections')
  then raise exception 'INVALID_ORGANIZATION_ARCHIVE'; end if;
  lock table public.entities in share row exclusive mode;
  for item in select value from jsonb_array_elements(p_request->'corrections') order by value->>'entityId' loop
    select value into proof from jsonb_array_elements(archive->'identities') where value->>'canonicalId'=item->>'entityId';
    if proof is null or item->>'newType' is distinct from proof->>'type'
      or item->'expected' is distinct from proof->'expected'
      or item#>>'{binding,identityKey}' is distinct from proof->>'identityKey'
      or item#>>'{binding,entityId}' is distinct from item->>'entityId'
      or item#>>'{binding,versionId}' is distinct from version
      or proof->>'identityKey' is distinct from public.entity_connection_pair_hash('za-verified-organizations',proof->>'authorityId')
    then raise exception 'ORGANIZATION_PROOF_MISMATCH'; end if;
    select * into e from public.entities where id=(item->>'entityId')::uuid for update;
    expected:=proof->'expected';
    if expected='null'::jsonb then
      if e.id is not null then raise exception 'CANONICAL_ID_CONFLICT'; end if;
    elsif e.id is null or jsonb_build_object('id',e.id,'name',e.name,'type',e.type::text,'metadata',e.metadata) is distinct from expected
    then raise exception 'CANONICAL_STATE_CHANGED'; end if;
    names:=coalesce(proof->'aliases','[]')||jsonb_build_array(proof->>'name',proof->>'canonicalName');
    if exists(select 1 from public.entities other where other.id<>(item->>'entityId')::uuid and (
      coalesce(other.metadata->'authorityKeys','[]') ? (proof->>'identityKey')
      or exists(select 1 from jsonb_array_elements_text(names) a(value)
        where public.entity_connection_name(other.name)=public.entity_connection_name(a.value)
        or public.entity_connection_name(other.metadata->>'alias')=public.entity_connection_name(a.value)
        or exists(select 1 from jsonb_array_elements_text(case when jsonb_typeof(other.metadata->'aliases')='array' then other.metadata->'aliases' else '[]'::jsonb end) b(value)
          where public.entity_connection_name(b.value)=public.entity_connection_name(a.value)))))
    then raise exception 'CANONICAL_ALIAS_CONFLICT'; end if;
    if expected='null'::jsonb then
      insert into public.entities(id,name,slug,type,metadata,keywords) values((item->>'entityId')::uuid,proof->>'canonicalName',
        'verified-'||(item->>'entityId'),(proof->>'type')::public.entity_type,'{}',
        array(select distinct value from jsonb_array_elements_text(names)));
      inserted:=inserted+1;
    end if;
    update public.entities set metadata=coalesce(metadata,'{}')||jsonb_build_object(
      'authorityKeys',(select jsonb_agg(distinct value) from jsonb_array_elements(coalesce(metadata->'authorityKeys','[]')||jsonb_build_array(proof->>'identityKey'))),
      'aliases',(select jsonb_agg(distinct value) from jsonb_array_elements(coalesce(metadata->'aliases','[]')||names)))
      ||case when proof->>'geographicCode' is not null then jsonb_build_object('geographicCode',proof->>'geographicCode','boundaryVersion',proof->>'boundaryVersion') else '{}'::jsonb end
      ||case when proof->>'type'='company' then jsonb_build_object('registrationNumber',substring(proof->>'authorityId' from length('cipc_record:')+1)) else '{}'::jsonb end
      where id=(item->>'entityId')::uuid;
    corrections:=corrections+1;
    -- Refresh the source proof while retaining the original immutable identity binding.
    perform public.validate_entity_authority_binding(item->'binding');
    select body into prior_binding from public.entity_authority_bindings where identity_key=proof->>'identityKey';
    if found then
      if prior_binding->>'entityId' is distinct from item#>>'{binding,entityId}'
        or prior_binding->>'registerId' is distinct from item#>>'{binding,registerId}'
        or prior_binding->>'authorityId' is distinct from item#>>'{binding,authorityId}'
      then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
      reused:=reused+1;
    else
      perform public.store_authority_binding(item->'binding'); bindings:=bindings+1;
    end if;
  end loop;
  insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted)
    values(pub_hash,req_hash,p_request->'manifest',inserted,bindings,reused,0);
  return jsonb_build_object('publicationHash',pub_hash,'replayed',false,'identities',corrections,
    'entitiesInserted',inserted,'bindingsInserted',bindings,'bindingsReused',reused);
end;
$$;
revoke all on function public.publish_organization_identities(jsonb), public.validate_organization_evidence_connection(jsonb) from public,anon,authenticated;
grant execute on function public.publish_organization_identities(jsonb), public.validate_organization_evidence_connection(jsonb) to service_role;
commit;
