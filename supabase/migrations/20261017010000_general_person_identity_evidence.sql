-- Stable general-person identity, separate from office dates and legal claims.
-- Draft only: application requires separate isolated-development authorization.
begin;

create sequence public.person_publication_revision_seq as bigint minvalue 1;
revoke all on sequence public.person_publication_revision_seq from public,anon,authenticated;
grant usage on sequence public.person_publication_revision_seq to service_role;
alter table public.entity_publication_receipts
  add column publication_revision bigint check(publication_revision>0),
  add constraint entity_publication_revision_unique unique(publication_revision);
alter table public.entity_register_heads
  add column publication_revision bigint check(publication_revision>0),
  add constraint entity_head_publication_revision_fk foreign key(publication_revision)
    references public.entity_publication_receipts(publication_revision) deferrable initially deferred;
create index entity_publication_identity_versions_idx
  on public.entity_publication_binding_versions(identity_key,publication_hash);

-- Null revisions are unranked history. Nothing assigns revision zero or invents old bindings.
create function public.person_publication_revision()
returns bigint language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare h public.entity_register_heads;
begin
  if exists(select 1 from public.entity_authority_bindings b where b.register_id='za-verified-people'
      and not exists(select 1 from public.entity_publication_binding_versions v
        join public.entity_publication_receipts r on r.id=v.publication_hash
        where v.identity_key=b.identity_key and r.publication_revision is not null
          and r.manifest->>'registerId'='za-verified-people'))
    or exists(select 1 from public.entity_publication_receipts old
      where old.manifest->>'registerId'='za-verified-people' and old.publication_revision is null
        and (jsonb_typeof(old.manifest->'identities') is distinct from 'array'
          or exists(select 1 from jsonb_array_elements_text(old.manifest->'identities') k(value)
            where not exists(select 1 from public.entity_publication_binding_versions v
              join public.entity_publication_receipts r on r.id=v.publication_hash
              where v.identity_key=k.value and r.publication_revision is not null
                and r.manifest->>'registerId'='za-verified-people'))))
  then raise exception 'PERSON_LEGACY_RECONCILIATION_REQUIRED'; end if;
  select * into h from public.entity_register_heads where register_id='za-verified-people';
  if not found then
    if exists(select 1 from public.entity_publication_receipts where publication_revision is not null
        and manifest->>'registerId'='za-verified-people') then raise exception 'PERSON_PUBLICATION_HEAD_MISSING'; end if;
    return null;
  end if;
  if h.publication_revision is null then raise exception 'PERSON_LEGACY_RECONCILIATION_REQUIRED'; end if;
  if not exists(select 1 from public.entity_publication_receipts r where r.publication_revision=h.publication_revision
      and r.manifest->>'registerId'='za-verified-people' and r.manifest->>'versionId'=h.version_id)
    or h.publication_revision is distinct from (select max(publication_revision) from public.entity_publication_receipts
      where manifest->>'registerId'='za-verified-people')
  then raise exception 'PERSON_PUBLICATION_HEAD_MISMATCH'; end if;
  if h.revoked then return null; end if;
  return h.publication_revision;
end;
$$;
do $$ begin perform public.person_publication_revision(); end $$;

-- Read head integrity is independent of identity-specific legacy reconciliation.
-- The strict publication/reconciliation revision function above remains unchanged.
create function public.person_read_head_revision()
returns bigint language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare h public.entity_register_heads; latest bigint;
begin
  select max(publication_revision) into latest from public.entity_publication_receipts
    where manifest->>'registerId'='za-verified-people';
  select * into h from public.entity_register_heads where register_id='za-verified-people';
  if not found then
    if latest is not null then raise exception 'PERSON_PUBLICATION_HEAD_MISSING'; end if;
    return null;
  end if;
  if h.publication_revision is null or h.publication_revision is distinct from latest
    or h.observed_at>now()
    or not exists(select 1 from public.entity_publication_receipts r
      join public.entity_register_versions v on v.id=h.version_id
      where r.publication_revision=h.publication_revision and r.manifest->>'registerId'='za-verified-people'
        and jsonb_typeof(r.manifest->'identities')='array' and jsonb_array_length(r.manifest->'identities') between 1 and 50
        and r.manifest->>'versionId'=h.version_id and v.register_id='za-verified-people')
  then raise exception 'PERSON_PUBLICATION_HEAD_MISMATCH'; end if;
  if h.revoked then return null; end if;
  return h.publication_revision;
end;
$$;

-- Expected head faults are classified structurally. Unexpected SQL failures propagate.
create function public.person_read_head_state()
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare h public.entity_register_heads; latest bigint; receipt public.entity_publication_receipts;
begin
  select max(publication_revision) into latest from public.entity_publication_receipts
    where manifest->>'registerId'='za-verified-people';
  select * into h from public.entity_register_heads where register_id='za-verified-people';
  if not found then
    if latest is not null then
      return jsonb_build_object('state','unreconciled','revision',null,'reason','PERSON_PUBLICATION_HEAD_MISSING');
    end if;
    return jsonb_build_object('state','absent','revision',null,'reason',null);
  end if;
  select * into receipt from public.entity_publication_receipts where publication_revision=h.publication_revision;
  if h.publication_revision is null or h.publication_revision is distinct from latest or h.observed_at>now()
    or receipt.id is null or receipt.manifest->>'registerId' is distinct from 'za-verified-people'
    or receipt.manifest->>'versionId' is distinct from h.version_id
    or not exists(select 1 from public.entity_register_versions v where v.id=h.version_id and v.register_id='za-verified-people')
  then return jsonb_build_object('state','unreconciled','revision',null,'reason','PERSON_PUBLICATION_HEAD_MISMATCH'); end if;
  if h.revoked then return jsonb_build_object('state','revoked','revision',null,'reason',null); end if;
  return jsonb_build_object('state','ready','revision',h.publication_revision::text,'reason',null);
end;
$$;

-- Shape validation precedes expansion; malformed manifests are register-level faults.
create function public.person_read_manifest_diagnostics()
returns table(receipt_hash text,reason text,diagnostic_sqlstate text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select r.id,'PERSON_RECEIPT_MANIFEST_INVALID'::text,'22023'::text
  from public.entity_publication_receipts r
  where r.manifest->>'registerId'='za-verified-people'
    and (jsonb_typeof(r.manifest->'identities') is distinct from 'array'
      or case when jsonb_typeof(r.manifest->'identities')='array' then jsonb_array_length(r.manifest->'identities') else 0 end not between 1 and 50
      or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(r.manifest->'identities')='array'
          then r.manifest->'identities' else '[]'::jsonb end) k(value)
        where jsonb_typeof(k.value) is distinct from 'string' or coalesce(k.value#>>'{}','')!~'^[a-f0-9]{64}$'));
$$;

create function public.person_publication_register_diagnostics(p_after text default null,p_limit integer default 100)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 100 or p_after is not null and p_after!~'^[a-f0-9]{64}$'
    then raise exception 'INVALID_PERSON_READINESS_REQUEST'; end if;
  with problems as materialized (select * from public.person_read_manifest_diagnostics()),
  scanned as (select * from problems where p_after is null or receipt_hash>p_after order by receipt_hash limit p_limit+1),
  page as (select * from scanned order by receipt_hash limit p_limit)
  select jsonb_build_object('diagnostics',coalesce((select jsonb_agg(jsonb_build_object('receiptHash',receipt_hash,
      'reason',reason,'sqlstate',diagnostic_sqlstate) order by receipt_hash) from page),'[]'::jsonb),
    'diagnosticCount',(select count(*) from problems),
    'nextCursor',case when (select count(*) from scanned)>p_limit then (select max(receipt_hash) from page) else null end,
    'hasMore',(select count(*) from scanned)>p_limit) into result;
  return result;
end;
$$;

-- Bounded identity and register diagnostics coexist with an independently accepted subset.
create function public.person_publication_readiness(p_after text default null,p_limit integer default 100)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare head jsonb; result jsonb; diagnostics jsonb; diagnostic_count bigint; next_cursor text; register_status jsonb; has_more boolean;
begin
  if p_limit is null or p_limit not between 1 and 100 or p_after is not null and p_after!~'^[a-f0-9]{64}$'
    then raise exception 'INVALID_PERSON_READINESS_REQUEST'; end if;
  head:=public.person_read_head_state();
  register_status:=public.person_publication_register_diagnostics(null,p_limit);
  with problems as materialized (select * from public.person_read_identity_states() where read_state<>'ready'),
  scanned as (select * from problems where p_after is null or identity_key>p_after order by identity_key limit p_limit+1),
  page as (select * from scanned order by identity_key limit p_limit)
  select (select count(*) from problems),
    coalesce(jsonb_agg(jsonb_build_object('identityKey',identity_key,
      'canonicalId',coalesce(record_id,(select e.id from public.entities e
        where public.entity_connection_pair_hash('za-verified-people','person:'||e.id::text)=identity_key)),
      'reason',case read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
        when 'invalid' then 'PERSON_IDENTITY_PUBLICATION_MISMATCH' else 'PERSON_IDENTITY_PROOF_STALE' end,
      'sqlstate',diagnostic_sqlstate,'publicationHash',publication_hash)
      order by identity_key),'[]'::jsonb),
    case when (select count(*) from scanned)>p_limit then max(identity_key) else null end,
    (select count(*) from scanned)>p_limit into diagnostic_count,diagnostics,next_cursor,has_more from page;
  if (register_status->>'diagnosticCount')::bigint>0 then
    result:=jsonb_build_object('state','unreconciled','revision',null,'reason','PERSON_RECEIPT_MANIFEST_INVALID');
  elsif head->>'state'='ready' then
    result:=head||jsonb_build_object('acceptedCount',
      (select count(*) from public.person_read_identity_states() where read_state in ('ready','stale')));
  else result:=head; end if;
  return result||jsonb_build_object('diagnostics',diagnostics,'diagnosticCount',diagnostic_count,
    'nextDiagnosticCursor',next_cursor,'hasMoreDiagnostics',has_more)||jsonb_build_object(
      'registerDiagnostics',register_status->'diagnostics','registerDiagnosticCount',register_status->'diagnosticCount',
      'nextRegisterDiagnosticCursor',register_status->'nextCursor','hasMoreRegisterDiagnostics',register_status->'hasMore');
end;
$$;

-- Restricted combined/operator boundary; strict readiness and person readers do not catch failures.
create function public.person_publication_readiness_status(p_after text default null,p_limit integer default 100)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb; failure_state text; failure_message text;
begin
  result:=public.person_publication_readiness(p_after,p_limit);
  if result->>'state'='unreconciled' or coalesce((result->>'diagnosticCount')::bigint,0)>0
    or coalesce((result->>'registerDiagnosticCount')::bigint,0)>0 then
    raise log 'PERSON_READINESS_DIAGNOSTIC: %',result;
  end if;
  return result;
exception when others then
  get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
  result:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
    'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message));
  raise log 'PERSON_READINESS_DIAGNOSTIC: %',result;
  return result;
end;
$$;

create table public.entity_person_name_surfaces (
  publication_hash text not null,
  identity_key text not null,
  version_id text not null,
  record_id uuid not null references public.entities(id),
  name text not null check(length(name) between 3 and 256),
  normalized_name text not null check(length(normalized_name) between 3 and 256),
  surface_kind text not null check(surface_kind in ('canonical','alias')),
  source_ids jsonb not null check(jsonb_typeof(source_ids)='array'),
  primary key(publication_hash,identity_key,normalized_name),
  foreign key(publication_hash,identity_key) references public.entity_publication_binding_versions(publication_hash,identity_key),
  foreign key(version_id,identity_key) references public.entity_register_names(version_id,identity_key)
);
create unique index entity_person_canonical_surface_idx on public.entity_person_name_surfaces(publication_hash,identity_key)
  where surface_kind='canonical';
create index entity_person_surface_lookup_idx on public.entity_person_name_surfaces(normalized_name,identity_key,publication_hash);
create index entity_person_surface_words_idx on public.entity_person_name_surfaces using gin(string_to_array(normalized_name,' '));
alter table public.entity_person_name_surfaces enable row level security;
revoke all on public.entity_person_name_surfaces from public,anon,authenticated,service_role;
grant select,insert on public.entity_person_name_surfaces to service_role;

-- Numbered immutable history, not a legacy binding or canonical row, owns acceptance.
create function public.person_read_identity_states()
returns table(identity_key text,record_id uuid,publication_hash text,version_id text,body jsonb,
  publication_revision bigint,accepted_at timestamptz,read_state text,diagnostic_sqlstate text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with head as materialized (select public.person_read_head_state() value),
  revision as materialized (select case when value->>'state'='ready' then (value->>'revision')::bigint else null end value from head),
  numbered as materialized (
    select distinct on (v.identity_key) v.*,r.publication_revision,r.created_at accepted_at,r.manifest
    from public.entity_publication_binding_versions v join public.entity_publication_receipts r on r.id=v.publication_hash
      cross join revision
    where r.manifest->>'registerId'='za-verified-people' and r.publication_revision is not null
      and r.publication_revision<=revision.value
    order by v.identity_key,r.publication_revision desc
  ), typed_numbered as materialized (
    select n.*,case when coalesce(n.body->>'entityId','')~*'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      then (n.body->>'entityId')::uuid else null end parsed_entity_id,
      coalesce(n.body->>'entityId','')!~*'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' malformed_uuid
    from numbered n
  ), history as (
    select b.identity_key from public.entity_authority_bindings b where b.register_id='za-verified-people'
    union select k.value from public.entity_publication_receipts r
      cross join lateral jsonb_array_elements(case when jsonb_typeof(r.manifest->'identities')='array'
        then r.manifest->'identities' else '[]'::jsonb end) element(value)
      cross join lateral (select element.value#>>'{}' value) k
      where r.manifest->>'registerId'='za-verified-people' and jsonb_typeof(element.value)='string'
        and k.value~'^[a-f0-9]{64}$'
    union select n.identity_key from numbered n
  )
  select k.identity_key,coalesce(n.parsed_entity_id,b.entity_id),n.publication_hash,n.version_id,n.body,
    n.publication_revision,n.accepted_at,
    case when n.identity_key is null then case when exists(select 1 from public.entity_publication_receipts receipt
        where receipt.manifest->>'registerId'='za-verified-people' and receipt.publication_revision is not null
          and receipt.manifest->'identities' ? k.identity_key) then 'invalid' else 'legacy' end
      when n.malformed_uuid or e.id is null or e.type::text<>'person' or b.register_id is distinct from 'za-verified-people'
        or b.entity_id is distinct from e.id
        or jsonb_typeof(e.metadata->'authorityKeys') is distinct from 'array'
        or case when jsonb_typeof(e.metadata->'authorityKeys')='array'
          then jsonb_array_length(e.metadata->'authorityKeys') else 0 end>50
        or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(e.metadata->'authorityKeys')='array'
            then e.metadata->'authorityKeys' else '[]'::jsonb end) authority_key(value)
          where jsonb_typeof(authority_key.value) is distinct from 'string'
            or coalesce(authority_key.value#>>'{}','')!~'^[a-f0-9]{64}$')
        or not coalesce(e.metadata->'authorityKeys' ? k.identity_key,false)
        or n.body->>'identityKey' is distinct from k.identity_key
        or n.body->>'registerId' is distinct from 'za-verified-people'
        or n.body->>'authorityId' is distinct from 'person:'||e.id::text
        or n.body->>'versionId' is distinct from n.version_id
        or n.manifest->>'versionId' is distinct from n.version_id or not coalesce(n.manifest->'identities' ? k.identity_key,false)
        or exists(select 1 from public.person_read_manifest_diagnostics() fault where fault.receipt_hash=n.publication_hash)
        or a.register_id is distinct from 'za-verified-people' or a.observed_at>now()
        or not exists(select 1 from public.entity_register_names names
          join public.entity_person_name_surfaces s on s.publication_hash=n.publication_hash
            and s.identity_key=names.identity_key and s.version_id=names.version_id and s.surface_kind='canonical'
          where names.identity_key=k.identity_key and names.version_id=n.version_id and names.record_id=e.id::text
            and s.record_id=e.id and s.normalized_name=public.entity_connection_name(e.name)
            and names.normalized_name=s.normalized_name)
        then 'invalid'
      when a.observed_at<=now()-interval '7 days' then 'stale'
      else 'ready' end,
    case when n.malformed_uuid then '22P02'::text else null end
  from history k left join typed_numbered n on n.identity_key=k.identity_key
    left join public.entity_authority_bindings b on b.identity_key=k.identity_key
    left join public.entities e on e.id=n.parsed_entity_id
    left join public.entity_register_versions a on a.id=n.version_id;
$$;

create function public.current_person_binding_versions()
returns table(publication_hash text,identity_key text,version_id text,body jsonb,publication_revision bigint)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare revision bigint;
begin
  revision:=public.person_publication_revision();
  return query select distinct on (v.identity_key) v.publication_hash,v.identity_key,v.version_id,v.body,r.publication_revision
  from public.entity_publication_binding_versions v join public.entity_publication_receipts r on r.id=v.publication_hash
  where r.manifest->>'registerId'='za-verified-people' and r.publication_revision is not null
    and r.publication_revision<=revision
  order by v.identity_key,r.publication_revision desc;
end;
$$;
create function public.current_person_name_surfaces()
returns setof public.entity_person_name_surfaces
language sql stable security invoker set search_path=pg_catalog,public as $$
  select s.* from public.current_person_binding_versions() v
  join public.entity_person_name_surfaces s on s.publication_hash=v.publication_hash and s.identity_key=v.identity_key;
$$;

create function public.readable_person_binding_versions()
returns table(publication_hash text,identity_key text,version_id text,body jsonb,publication_revision bigint)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare readiness jsonb;
begin
  readiness:=public.person_publication_readiness();
  if readiness->>'state'='unreconciled' or coalesce((readiness->>'diagnosticCount')::bigint,0)>0 then
    raise log 'PERSON_READINESS_DIAGNOSTIC: %',readiness;
  end if;
  if readiness->>'state'<>'ready' then
    return;
  end if;
  return query select s.publication_hash,s.identity_key,s.version_id,s.body,s.publication_revision
    from public.person_read_identity_states() s where s.read_state in ('ready','stale');
end;
$$;
create function public.readable_person_name_surfaces()
returns setof public.entity_person_name_surfaces
language sql stable security invoker set search_path=pg_catalog,public as $$
  select s.* from public.readable_person_binding_versions() v
  join public.entity_person_name_surfaces s on s.publication_hash=v.publication_hash and s.identity_key=v.identity_key;
$$;

create function public.person_identity_primary_evidence(p jsonb)
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  with first_check as (select value c from jsonb_array_elements(p#>'{entity,checks}') where value->>'purpose'='identity' limit 1),
  source as (select value->'source' s from jsonb_array_elements(p->'sources'),first_check where value#>>'{source,source_id}'=c->>'source_id')
  select jsonb_build_object('source_url',s->>'final_url','source_sha256',s->>'raw_sha256','retrieved_at',s->>'collected_at',
    'source_text',(select string_agg(value->>'quote',E'\n' order by n) from jsonb_array_elements(c->'passages') with ordinality a(value,n)))
  from first_check,source;
$$;

create function public.person_identity_publisher(p_url text)
returns jsonb language plpgsql immutable strict security invoker set search_path=pg_catalog,public as $$
declare host text; grp text; cls text;
begin
  if p_url !~ '^https://[^/@:#?]+(/[^#]*)?$' then return null; end if;
  host:=regexp_replace(lower(substring(p_url from '^https://([^/]+)')),'^www\.','');
  if host='gov.za' or host like '%.gov.za' then grp:='South African government';cls:='official';
  else
    select g,c into grp,cls from (values
      ('tni.org','Transnational Institute','organization_primary'),('outa.co.za','OUTA','organization_primary'),
      ('watercan.org.za','OUTA','organization_primary'),('numsa.org.za','NUMSA','organization_primary'),
      ('deonmeyer.com','Deon Meyer','organization_primary'),('groveatlantic.com','Grove Atlantic','organization_primary'),
      ('ohchr.org','United Nations','organization_primary'),('springboks.rugby','SA Rugby','organization_primary'),('pa.org.za','PMG','organization_primary'),
      ('dailymaverick.co.za','Daily Maverick','reputable_secondary'),('theguardian.com','Guardian','reputable_secondary'),
      ('news24.com','Media24','reputable_secondary'),('snl24.com','Media24','reputable_secondary'),('citizen.co.za','Caxton','reputable_secondary'),
      ('groundup.org.za','GroundUp','reputable_secondary'),('timeslive.co.za','Arena','reputable_secondary'),('businessday.co.za','Arena','reputable_secondary'),
      ('sowetan.co.za','Arena','reputable_secondary'),('iol.co.za','Independent Media','reputable_secondary'),('sabcnews.com','SABC','reputable_secondary'),
      ('enca.com','eMedia','reputable_secondary'),('ewn.co.za','Primedia','reputable_secondary'),('mg.co.za','Mail and Guardian','reputable_secondary'),('skysports.com','Sky','reputable_secondary')
    ) policy(h,g,c) where h=host;
  end if;
  if grp is null then return null; end if;
  return jsonb_build_object('editorialGroup',grp,'sourceClass',cls);
end;
$$;

create function public.person_identity_name_surfaces(p jsonb)
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  with persons as (select value person,n from jsonb_array_elements(p->'people') with ordinality a(value,n)),
  surfaces as (
    select person,n,0::bigint position,person#>>'{entity,canonical_name}' name,'canonical' kind,
      (select jsonb_agg(c->'source_id' order by cn) from jsonb_array_elements(person#>'{entity,checks}') with ordinality ck(c,cn)
        where c->>'purpose'='identity') source_ids from persons
    union all
    select person,n,an,alias->>'value','alias',alias->'sourceIds' from persons
      cross join lateral jsonb_array_elements(coalesce(person#>'{review,aliases}','[]'::jsonb)) with ordinality a(alias,an)
  )
  select coalesce(jsonb_agg(jsonb_build_object('identityKey',public.entity_connection_pair_hash('za-verified-people','person:'||(person#>>'{review,canonicalId}')),
    'recordId',person#>>'{review,canonicalId}','value',name,'normalizedName',public.entity_connection_name(name),
    'kind',kind,'sourceIds',source_ids) order by n,position),'[]'::jsonb) from surfaces;
$$;

create function public.validate_person_identity_archive(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare person jsonb; retained jsonb; source jsonb; c jsonb; passage jsonb; anchor jsonb; alias jsonb; source_id text; policy jsonb; evidence jsonb;
begin
  if p->>'version' is distinct from 'person-identity-archive-v1' or octet_length(p::text)>16000000
    or jsonb_typeof(p->'people') is distinct from 'array' or jsonb_array_length(p->'people') not between 1 and 50
    or (select count(distinct value#>>'{review,canonicalId}') from jsonb_array_elements(p->'people'))<>jsonb_array_length(p->'people')
    or (select count(distinct public.entity_connection_name(value#>>'{entity,canonical_name}')) from jsonb_array_elements(p->'people'))<>jsonb_array_length(p->'people')
  then raise exception 'INVALID_PERSON_ARCHIVE'; end if;
  for person in select value from jsonb_array_elements(p->'people') loop
    if person#>>'{review,decision}' is distinct from 'accept_identity' or person#>>'{entity,disposition}' is distinct from 'supported'
      or coalesce(person#>>'{review,canonicalId}','') !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      or (person#>>'{review,reviewedAt}')::timestamptz>now()
      or coalesce(length(person#>>'{review,rationale}'),0)<20
      or coalesce(length(person#>>'{entity,canonical_name}'),0) not between 3 and 256
      or position(' ' in public.entity_connection_name(person#>>'{entity,canonical_name}'))=0
      or jsonb_typeof(person->'sources') is distinct from 'array' or jsonb_array_length(person->'sources') not between 3 and 10
      or (select count(distinct value#>>'{source,final_url}') from jsonb_array_elements(person->'sources'))<3
      or (select count(distinct value#>>'{source,raw_sha256}') from jsonb_array_elements(person->'sources'))<3
      or (select count(distinct value#>>'{source,source_id}') from jsonb_array_elements(person->'sources'))<>jsonb_array_length(person->'sources')
      or (select count(distinct value#>>'{source,editorial_group}') from jsonb_array_elements(person->'sources'))<2
      or not exists(select 1 from jsonb_array_elements(person->'sources') where value#>>'{source,source_class}' in ('official','organization_primary'))
        and (select count(distinct value#>>'{source,editorial_group}') from jsonb_array_elements(person->'sources'))<3
      or jsonb_typeof(person#>'{entity,checks}') is distinct from 'array'
      or jsonb_array_length(person#>'{entity,checks}') is distinct from jsonb_array_length(person->'sources')
      or (select count(distinct value->>'source_id') from jsonb_array_elements(person#>'{entity,checks}'))<>jsonb_array_length(person->'sources')
      or jsonb_typeof(person#>'{review,anchors}') is distinct from 'array' or jsonb_array_length(person#>'{review,anchors}') not between 1 and 5
    then raise exception 'PERSON_RESEARCH_PROOF_REQUIRED'; end if;
    evidence:='[]'::jsonb;
    for c in select value from jsonb_array_elements(person#>'{entity,checks}') loop
      select value into retained from jsonb_array_elements(person->'sources') where value#>>'{source,source_id}'=c->>'source_id';
      source:=retained->'source';policy:=public.person_identity_publisher(source->>'final_url');
      if retained is null or c->>'purpose' is distinct from 'identity' or policy is null
        or policy->>'editorialGroup' is distinct from source->>'editorial_group' or policy->>'sourceClass' is distinct from source->>'source_class'
        or source->>'http_status' is distinct from '200'
        or (source->>'collected_at')::timestamptz>now() or (source->>'collected_at')::timestamptz<=now()-interval '7 days'
        or (source->>'collected_at')::timestamptz>(person#>>'{review,reviewedAt}')::timestamptz
        or (source->>'published_at')::date>(source->>'collected_at')::timestamptz::date
        or octet_length(retained->>'raw')>2000000 or octet_length(retained->>'text')>2000000
        or encode(sha256(convert_to(retained->>'raw','UTF8')),'hex') is distinct from source->>'raw_sha256'
        or encode(sha256(convert_to(retained->>'text','UTF8')),'hex') is distinct from source->>'text_sha256'
        or jsonb_typeof(c->'passages') is distinct from 'array' or jsonb_array_length(c->'passages') not between 1 and 10
      then raise exception 'PERSON_SOURCE_PROOF_REQUIRED'; end if;
      for passage in select value from jsonb_array_elements(c->'passages') loop
        if length(passage->>'quote') not between 3 and 4000 or position(passage->>'quote' in retained->>'text')=0
          then raise exception 'PERSON_QUOTE_PROOF_REQUIRED'; end if;
      end loop;
      if not exists(select 1 from jsonb_array_elements(c->'passages') where position(' '||public.entity_connection_name(person#>>'{entity,canonical_name}')||' ' in ' '||public.entity_connection_name(value->>'quote')||' ')>0)
        then raise exception 'PERSON_NAME_PROOF_REQUIRED'; end if;
      evidence:=evidence||jsonb_build_array(jsonb_build_object('source',source,'rawSha256',source->>'raw_sha256'));
    end loop;
    if person#>>'{review,candidateSha256}' is distinct from encode(sha256(convert_to(public.entity_publication_json(jsonb_build_object('row',person->'entity','evidence',evidence)),'UTF8')),'hex')
      then raise exception 'PERSON_REVIEW_BINDING_MISMATCH'; end if;
    for anchor in select value from jsonb_array_elements(person#>'{review,anchors}') loop
      if length(anchor->>'value') not between 5 and 120 or jsonb_typeof(anchor->'sourceIds') is distinct from 'array' or jsonb_array_length(anchor->'sourceIds')<2
        or (select count(distinct value) from jsonb_array_elements_text(anchor->'sourceIds'))<>jsonb_array_length(anchor->'sourceIds')
        or public.entity_connection_name(anchor->>'value')=any(array[public.entity_connection_name(person#>>'{entity,canonical_name}'),'south africa','government','minister','president','politician','witness','suspect','accused','journalist','activist'])
      then raise exception 'PERSON_CORRESPONDENCE_PROOF_REQUIRED'; end if;
      for source_id in select value from jsonb_array_elements_text(anchor->'sourceIds') loop
        if not exists(select 1 from jsonb_array_elements(person#>'{entity,checks}') ck, jsonb_array_elements(ck->'passages') q
          where ck->>'source_id'=source_id and position(' '||public.entity_connection_name(anchor->>'value')||' ' in ' '||public.entity_connection_name(q->>'quote')||' ')>0
            and position(' '||public.entity_connection_name(person#>>'{entity,canonical_name}')||' ' in ' '||public.entity_connection_name(q->>'quote')||' ')>0)
        then raise exception 'PERSON_CORRESPONDENCE_PROOF_REQUIRED'; end if;
      end loop;
    end loop;
    if jsonb_typeof(coalesce(person#>'{review,aliases}','[]'::jsonb)) is distinct from 'array'
      or jsonb_array_length(coalesce(person#>'{review,aliases}','[]'::jsonb))>10
      or (select count(distinct public.entity_connection_name(value->>'value'))
        from jsonb_array_elements(coalesce(person#>'{review,aliases}','[]'::jsonb)))
        <>jsonb_array_length(coalesce(person#>'{review,aliases}','[]'::jsonb))
    then raise exception 'PERSON_ALIAS_PROOF_REQUIRED'; end if;
    for alias in select value from jsonb_array_elements(coalesce(person#>'{review,aliases}','[]'::jsonb)) loop
      if length(alias->>'value') not between 3 and 256
        or position(' ' in public.entity_connection_name(alias->>'value'))=0
        or public.entity_connection_name(alias->>'value')=public.entity_connection_name(person#>>'{entity,canonical_name}')
        or jsonb_typeof(alias->'sourceIds') is distinct from 'array' or jsonb_array_length(alias->'sourceIds') not between 2 and 10
        or (select count(distinct value) from jsonb_array_elements_text(alias->'sourceIds'))<>jsonb_array_length(alias->'sourceIds')
        or (select count(distinct src#>>'{source,editorial_group}') from jsonb_array_elements(person->'sources') src
          where src#>>'{source,source_id}' in (select value from jsonb_array_elements_text(alias->'sourceIds')))<2
      then raise exception 'PERSON_ALIAS_PROOF_REQUIRED'; end if;
      for source_id in select value from jsonb_array_elements_text(alias->'sourceIds') loop
        if not exists(select 1 from jsonb_array_elements(person#>'{entity,checks}') ck, jsonb_array_elements(ck->'passages') q
          where ck->>'source_id'=source_id
            and position(' '||public.entity_connection_name(alias->>'value')||' ' in ' '||public.entity_connection_name(q->>'quote')||' ')>0
            and position(' '||public.entity_connection_name(person#>>'{entity,canonical_name}')||' ' in ' '||public.entity_connection_name(q->>'quote')||' ')>0)
        then raise exception 'PERSON_ALIAS_PROOF_REQUIRED'; end if;
      end loop;
    end loop;
  end loop;
end;
$$;
revoke all on function public.person_identity_primary_evidence(jsonb), public.person_identity_publisher(text), public.validate_person_identity_archive(jsonb) from public,anon,authenticated;
grant execute on function public.person_identity_primary_evidence(jsonb), public.person_identity_publisher(text), public.validate_person_identity_archive(jsonb) to service_role;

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
      and reg is distinct from 'za-non-parliament-institutions' and reg is distinct from 'za-verified-organizations' and reg is distinct from 'za-verified-people'
    or observed is null or observed > now() + interval '1 minute'
    or jsonb_typeof(p_names) is distinct from 'array' or jsonb_array_length(p_names) not between 1 and 1000
    or jsonb_array_length(p_names) is distinct from jsonb_array_length(p_collection#>'{snapshot,records}')
    or encode(sha256(convert_to(p_collection->>'raw','UTF8')), 'hex') is distinct from p_collection#>>'{snapshot,sourceSha256}'
    then raise exception 'INVALID_REGISTER_COLLECTION'; end if;
  if reg='za-verified-people' then
    perform public.validate_person_identity_archive((p_collection->>'raw')::jsonb);
    if version is distinct from encode(sha256(convert_to(public.entity_publication_json(p_collection->'snapshot'),'UTF8')),'hex')
      or p_collection#>>'{receipt,sourceSha256}' is distinct from p_collection#>>'{snapshot,sourceSha256}'
      or p_collection#>>'{receipt,registerId}' is distinct from reg
      or p_collection#>>'{snapshot,sourceUrl}' is distinct from 'urn:openpulse:person-archive'
      or p_collection#>>'{snapshot,parserVersion}' is distinct from 'person-identity-archive-v1'
      or p_collection#>'{receipt,revoked}' is distinct from 'false'::jsonb
      or p_collection#>>'{receipt,asOf}' is distinct from p_collection#>>'{snapshot,asOf}'
      or p_collection#>>'{receipt,retrievedAt}' is distinct from p_collection#>>'{snapshot,retrievedAt}'
    then raise exception 'INVALID_PERSON_COLLECTION'; end if;
  end if;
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
  -- Person heads advance only inside receipt-backed publication; this function archives the batch.
  if reg='za-verified-people' then
    return jsonb_build_object('version',version,'records',jsonb_array_length(p_names),'advanced',false);
  end if;
  insert into public.entity_register_heads(register_id,version_id,observed_at) values(reg,version,observed)
    on conflict(register_id) do update set version_id=excluded.version_id,observed_at=excluded.observed_at
    where not entity_register_heads.revoked and entity_register_heads.observed_at < excluded.observed_at;
  get diagnostics advanced = row_count;
  return jsonb_build_object('version',version,'records',jsonb_array_length(p_names),'advanced',advanced=1);
end;
$$;


create or replace function public.validate_entity_authority_binding(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v jsonb; r jsonb; e public.entities; proof jsonb; head_valid boolean;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>7
    or p->>'registerId' is distinct from 'za-parliament-members'
      and p->>'registerId' is distinct from 'za-non-parliament-institutions' and p->>'registerId' is distinct from 'za-verified-organizations' and p->>'registerId' is distinct from 'za-verified-people'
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
  if p->>'registerId'='za-verified-people' then
    select public.person_identity_primary_evidence(value) into proof
      from jsonb_array_elements((v->>'raw')::jsonb->'people')
      where value#>>'{review,canonicalId}'=p->>'entityId';
    if proof is null or p->>'authorityId' is distinct from 'person:'||(p->>'entityId')
      then raise exception 'PERSON_SOURCE_REQUIRED'; end if;
    select exists(select 1 from public.entity_register_heads h
      join public.entity_publication_receipts receipt on receipt.publication_revision=h.publication_revision
      where h.register_id='za-verified-people' and h.version_id=p->>'versionId' and not h.revoked
        and h.observed_at<=now() and h.observed_at>now()-interval '7 days'
        and receipt.manifest->>'registerId'='za-verified-people' and receipt.manifest->>'versionId'=h.version_id)
      into head_valid;
    if not head_valid then
      select exists(select 1 from public.readable_person_binding_versions() b
        join public.entity_register_versions archived on archived.id=b.version_id
        where b.identity_key=p->>'identityKey' and b.version_id=p->>'versionId'
          and archived.observed_at<=now() and archived.observed_at>now()-interval '7 days') into head_valid;
    end if;
  else
    select exists(select 1 from public.entity_register_heads h where h.register_id=p->>'registerId'
      and h.version_id=p->>'versionId' and not h.revoked and h.observed_at<=now()
      and h.observed_at>now()-interval '7 days') into head_valid;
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
    or not head_valid
  then raise exception 'CANONICAL_AUTHORITY_PROOF_REQUIRED'; end if;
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
      or public.entity_connection_name(e.metadata->>'alias')=public.entity_connection_name(p_name)
      or exists(select 1 from jsonb_array_elements_text(case when jsonb_typeof(e.metadata->'aliases')='array' then e.metadata->'aliases' else '[]'::jsonb end) a(value) where public.entity_connection_name(a.value)=public.entity_connection_name(p_name))
      or exists(select 1 from institution_names n where n.name=public.entity_connection_name(e.name)
        or n.name=public.entity_connection_name(e.metadata->>'alias')
        or exists(select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(e.metadata->'aliases')='array' then e.metadata->'aliases' else '[]'::jsonb end
        ) a(value) where public.entity_connection_name(a.value)=n.name)))
  order by e.id limit 51;
$$;


create function public.validate_person_evidence_connection(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare o jsonb; v jsonb; r jsonb; s jsonb; first_char integer; last_char integer; offset_chars integer; normalized_context text; matches integer;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>17
    or p->>'id' is distinct from public.entity_connection_pair_hash(p->>'observationId',p->>'identityKey')
    or p->>'allocationReason' is distinct from 'source_verified_person_context'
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
  if v#>>'{snapshot,registerId}' is distinct from 'za-verified-people' then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  select value into r from jsonb_array_elements((v->>'raw')::jsonb->'people')
    where public.entity_connection_pair_hash('za-verified-people','person:'||(value#>>'{review,canonicalId}'))=p->>'identityKey';
  if r is null or public.entity_connection_name(r#>>'{entity,canonical_name}') is distinct from public.entity_connection_name(o->>'name')
    or (o->>'publishedAt')::timestamptz>now()
    or not exists(select 1 from public.entity_authority_bindings b
      join public.readable_person_binding_versions() current on current.identity_key=b.identity_key
      join public.entity_register_versions archived on archived.id=current.version_id
      join public.entities e on e.id=b.entity_id
      where b.identity_key=p->>'identityKey' and b.entity_id=(r#>>'{review,canonicalId}')::uuid
        and e.type::text='person' and e.name=r#>>'{entity,canonical_name}' and e.metadata->'authorityKeys' ? (p->>'identityKey')
        and current.version_id=p->>'allocationVersionId' and archived.observed_at<=now() and archived.observed_at>now()-interval '7 days')
    or (select count(distinct surface.identity_key) from public.readable_person_name_surfaces() surface
      where surface.normalized_name=public.entity_connection_name(o->>'name'))<>1
    or not exists(select 1 from jsonb_array_elements(r#>'{review,anchors}') a
      where position(' '||public.entity_connection_name(a->>'value')||' ' in ' '||public.entity_connection_name(o->>'text')||' ')>0)
    or first_char>0 and substring(o->>'text' from first_char for 1) ~ '[[:alnum:]_]'
    or substring(o->>'text' from last_char+1 for 1) ~ '[[:alnum:]_]'
    or substring(o->>'text' from last_char+1) ~ '^[[:space:]]+[[:upper:]][[:alpha:]''’\-]+'
    or substring(o->>'text' from greatest(1,first_char-159) for first_char-greatest(0,first_char-160)) ~* '(Geography|Municipality|Municipal name)[[:space:]]*[:=][^|;\n]*$'
    or substring(o->>'text' from last_char+1 for 80) ~ '^[[:space:]]+((Local|District|Metropolitan)[[:space:]]+)?(Municipality|School|University|Foundation)\M'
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
    if new.body->>'allocationReason'='source_verified_person_context' then
      perform public.validate_person_evidence_connection(new.body);
    elsif new.body->>'allocationReason'='source_verified_institution_context' then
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
        if item->>'allocationReason'='source_verified_person_context' then perform public.validate_person_evidence_connection(item);
        elsif item->>'allocationReason'='source_verified_organization_context' then perform public.validate_organization_evidence_connection(item);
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

create function public.guard_person_name_surface()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare expected jsonb; archived jsonb;
begin
  if tg_op<>'INSERT' then raise exception 'IMMUTABLE_PERSON_NAME_SURFACE'; end if;
  select (v.collection->>'raw')::jsonb into archived from public.entity_publication_binding_versions b
    join public.entity_register_versions v on v.id=b.version_id
    join public.entity_publication_receipts r on r.id=b.publication_hash
    where b.publication_hash=new.publication_hash and b.identity_key=new.identity_key
      and b.version_id=new.version_id and r.publication_revision is not null
      and r.manifest->>'registerId'='za-verified-people' and b.body->>'entityId'=new.record_id::text;
  select value into expected from jsonb_array_elements(public.person_identity_name_surfaces(archived))
    where value->>'identityKey'=new.identity_key and value->>'normalizedName'=new.normalized_name;
  if expected is null or expected->>'recordId' is distinct from new.record_id::text
    or expected->>'value' is distinct from new.name or expected->>'kind' is distinct from new.surface_kind
    or expected->'sourceIds' is distinct from new.source_ids
  then raise exception 'PERSON_NAME_SURFACE_PROOF_REQUIRED'; end if;
  return new;
end;
$$;
create trigger entity_person_name_surfaces_immutable before insert or update or delete on public.entity_person_name_surfaces
  for each row execute function public.guard_person_name_surface();

create function public.guard_person_publication_complete()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if new.publication_revision is null then return new; end if;
  if new.manifest->>'registerId' is distinct from 'za-verified-people'
    or jsonb_typeof(new.manifest->'identities') is distinct from 'array'
    or (select count(*) from public.entity_publication_binding_versions where publication_hash=new.id)
      <>jsonb_array_length(new.manifest->'identities')
    or new.bindings_inserted+new.bindings_reused<>jsonb_array_length(new.manifest->'identities')
    or exists(select 1 from jsonb_array_elements_text(new.manifest->'identities') k(value)
      where not exists(select 1 from public.entity_publication_binding_versions b
        where b.publication_hash=new.id and b.identity_key=k.value and b.version_id=new.manifest->>'versionId')
        or (select count(*) from public.entity_person_name_surfaces s
          where s.publication_hash=new.id and s.identity_key=k.value and s.surface_kind='canonical')<>1)
    or (select count(*) from public.entity_person_name_surfaces where publication_hash=new.id)
      is distinct from (select jsonb_array_length(public.person_identity_name_surfaces((v.collection->>'raw')::jsonb))
        from public.entity_register_versions v where v.id=new.manifest->>'versionId')
  then raise exception 'PERSON_PUBLICATION_INCOMPLETE'; end if;
  return new;
end;
$$;
create constraint trigger entity_person_publication_complete after insert on public.entity_publication_receipts
  deferrable initially deferred for each row execute function public.guard_person_publication_complete();

-- Candidate detection reads typed fields only. A candidate is not an accepted identity.
create function public.has_person_read_candidates(p_names text[] default array[]::text[],p_words text[] default array[]::text[],
  p_identity text default null,p_entity_ids text[] default array[]::text[])
returns boolean language sql stable security invoker set search_path=pg_catalog,public as $$
  select exists(select 1 from public.entity_person_name_surfaces s
    where s.normalized_name=any(p_names) or s.identity_key=p_identity or s.record_id::text=any(p_entity_ids)
      or cardinality(p_words)>0 and string_to_array(s.normalized_name,' ') @> p_words)
    or exists(select 1 from public.entity_authority_bindings b
      where b.register_id='za-verified-people' and (b.identity_key=p_identity or b.entity_id::text=any(p_entity_ids)))
    or exists(select 1 from public.entities e where e.type::text='person' and
      (e.id::text=any(p_entity_ids) or public.entity_connection_name(e.name)=any(p_names)
        or cardinality(p_words)>0 and string_to_array(public.entity_connection_name(e.name),' ') @> p_words));
$$;

create function public.find_nonperson_entity_register_names(p_names text[],p_identity text default null)
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select n.identity_key,n.record_id,n.normalized_name,n.version_id from public.entity_register_names n
    join public.entity_register_heads h on h.version_id=n.version_id
    where h.register_id<>'za-verified-people' and not h.revoked and cardinality(p_names)<=512
      and (n.normalized_name=any(p_names) or n.identity_key=p_identity)
    order by n.normalized_name,n.identity_key limit 51;
$$;

create function public.find_person_entity_register_names(p_names text[],p_identity text default null)
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select s.identity_key,s.record_id::text,s.normalized_name,s.version_id from public.readable_person_name_surfaces() s
    where cardinality(p_names)<=512 and (s.normalized_name=any(p_names) or s.identity_key=p_identity and s.surface_kind='canonical')
    order by s.normalized_name,s.identity_key limit 51;
$$;

-- Application composition keeps the non-person read outside this guarded person unit.
create function public.find_person_entity_register_names_result(p_names text[],p_identity text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text;
begin
  begin
    if public.has_person_read_candidates(p_names,array[]::text[],p_identity,array[]::text[]) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','find_person_entity_register_names_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows
          from public.find_person_entity_register_names(p_names,p_identity) r;
        -- A requested invalid identity must remain visible beyond the bounded readiness page.
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','find_person_entity_register_names_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and (state.identity_key=p_identity
              or exists(select 1 from public.entity_person_name_surfaces surface where surface.identity_key=state.identity_key
                and surface.normalized_name=any(p_names))
              or exists(select 1 from public.entities owner
                where public.entity_connection_pair_hash('za-verified-people','person:'||owner.id::text)=state.identity_key
                  and public.entity_connection_name(owner.name)=any(p_names)))
          order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'reader','find_person_entity_register_names_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

-- Compatibility callers remain strict; application readers compose the split RPCs.
create or replace function public.find_entity_register_names(p_names text[],p_identity text default null)
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare nonperson_rows jsonb; person_result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into nonperson_rows
    from public.find_nonperson_entity_register_names(p_names,p_identity) r;
  person_result:=public.find_person_entity_register_names_result(p_names,p_identity);
  if person_result->'diagnostic'<>'null'::jsonb then
    raise exception using errcode=person_result#>>'{diagnostic,sqlstate}',message=person_result#>>'{diagnostic,message}';
  end if;
  return query select r.identity_key,r.record_id,r.normalized_name,r.version_id
    from jsonb_to_recordset(nonperson_rows||(person_result->'rows')) r(identity_key text,record_id text,normalized_name text,version_id text)
    order by r.normalized_name,r.identity_key limit 51;
end;
$$;

create function public.search_nonperson_entity_directory(p_words text[])
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with names as (
    select n.identity_key,n.record_id,n.normalized_name,n.version_id,0 priority from public.entity_register_names n
      join public.entity_register_heads h on h.version_id=n.version_id
      where h.register_id<>'za-verified-people' and not h.revoked
  ), matches as (
    select distinct on (n.identity_key) n.* from names n
      where cardinality(p_words) between 1 and 8
        and not exists(select 1 from unnest(p_words) w where w is null or length(w) not between 1 and 80)
        and exists(select 1 from unnest(p_words) w where length(w)>=2)
        and string_to_array(n.normalized_name,' ') @> p_words
      order by n.identity_key,n.priority,n.normalized_name
  )
  select m.identity_key,m.record_id,m.normalized_name,m.version_id from matches m
    order by m.normalized_name,m.identity_key limit 10;
$$;

create function public.search_person_entity_directory(p_words text[])
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  with matches as (
    select distinct on (s.identity_key) s.* from public.readable_person_name_surfaces() s
    where cardinality(p_words) between 1 and 8
      and not exists(select 1 from unnest(p_words) w where w is null or length(w) not between 1 and 80)
      and exists(select 1 from unnest(p_words) w where length(w)>=2)
      and string_to_array(s.normalized_name,' ') @> p_words
    order by s.identity_key,case when s.surface_kind='canonical' then 0 else 1 end,s.normalized_name
  ) select s.identity_key,s.record_id::text,s.normalized_name,s.version_id from matches s
    order by s.normalized_name,s.identity_key limit 10;
$$;

create function public.search_person_entity_directory_result(p_words text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text;
begin
  begin
    if public.has_person_read_candidates(array[]::text[],p_words,null,array[]::text[]) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','search_person_entity_directory_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows from public.search_person_entity_directory(p_words) r;
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','search_person_entity_directory_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and (exists(select 1 from public.entity_person_name_surfaces surface where surface.identity_key=state.identity_key
                and cardinality(p_words)>0 and string_to_array(surface.normalized_name,' ') @> p_words)
              or exists(select 1 from public.entities owner
                where public.entity_connection_pair_hash('za-verified-people','person:'||owner.id::text)=state.identity_key
                  and cardinality(p_words)>0 and string_to_array(public.entity_connection_name(owner.name),' ') @> p_words))
          order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'reader','search_person_entity_directory_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

create or replace function public.search_entity_directory(p_words text[])
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare nonperson_rows jsonb; person_result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into nonperson_rows from public.search_nonperson_entity_directory(p_words) r;
  person_result:=public.search_person_entity_directory_result(p_words);
  if person_result->'diagnostic'<>'null'::jsonb then
    raise exception using errcode=person_result#>>'{diagnostic,sqlstate}',message=person_result#>>'{diagnostic,message}';
  end if;
  return query select r.identity_key,r.record_id,r.normalized_name,r.version_id
    from jsonb_to_recordset(nonperson_rows||(person_result->'rows')) r(identity_key text,record_id text,normalized_name text,version_id text)
    order by r.normalized_name,r.identity_key limit 10;
end;
$$;

create function public.list_published_person_identities(p_after text default null,p_limit integer default 100,p_revision text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare revision bigint; result jsonb;
begin
  if p_limit not between 1 and 100 or p_after is not null and p_after!~'^[a-f0-9]{64}$'
    or p_revision is not null and p_revision!~'^[1-9][0-9]{0,18}$' then raise exception 'INVALID_PERSON_PUBLICATION_PAGE'; end if;
  revision:=public.person_publication_revision();
  if p_revision is not null and p_revision::bigint is distinct from revision then raise exception 'PERSON_PUBLICATION_CHANGED'; end if;
  if exists(select 1 from public.current_person_binding_versions() b
    left join public.entities e on e.id=(b.body->>'entityId')::uuid
    left join public.entity_register_names n on n.version_id=b.version_id and n.identity_key=b.identity_key
    where e.id is null or e.type::text<>'person' or n.record_id is distinct from e.id::text
      or not coalesce(e.metadata->'authorityKeys' ? b.identity_key,false)
      or public.entity_connection_name(e.name) is distinct from n.normalized_name
      or (select count(*) from public.entity_person_name_surfaces s
        where s.publication_hash=b.publication_hash and s.identity_key=b.identity_key and s.surface_kind='canonical')<>1)
  then raise exception 'PERSON_CURRENT_BINDING_INVALID'; end if;
  with scanned as materialized (
    select b.*,n.record_id,n.normalized_name,e.id,e.name,e.type,e.metadata from public.current_person_binding_versions() b
      join public.entity_register_names n on n.version_id=b.version_id and n.identity_key=b.identity_key
      join public.entities e on e.id=(b.body->>'entityId')::uuid
      where p_after is null or b.identity_key>p_after order by b.identity_key limit p_limit+1
  ), page as (select * from scanned order by identity_key limit p_limit)
  select jsonb_build_object('version','person-publication-page-v1','revision',revision::text,
    'nextCursor',case when (select count(*) from scanned)>p_limit then (select max(identity_key) from page) else null end,
    'rows',coalesce((select jsonb_agg(jsonb_build_object('identity_key',identity_key,'record_id',record_id,
      'normalized_name',normalized_name,'version_id',version_id,'publication_hash',publication_hash,
      'publication_revision',publication_revision::text,'owner',jsonb_build_object('id',id,'name',name,'type',type::text,
        'authority_keys',coalesce(metadata->'authorityKeys','[]'::jsonb))) order by identity_key) from page),'[]'::jsonb)) into result;
  return result;
end;
$$;

create function public.list_readable_person_identities(p_after text default null,p_limit integer default 100,p_revision text default null,
  p_identity_key text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare readiness jsonb; result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 100 or p_after is not null and p_after!~'^[a-f0-9]{64}$'
    or p_revision is not null and p_revision!~'^[1-9][0-9]{0,18}$'
    or p_identity_key is not null and p_identity_key!~'^[a-f0-9]{64}$' then raise exception 'INVALID_PERSON_PUBLICATION_PAGE'; end if;
  readiness:=public.person_publication_readiness();
  if p_revision is not null and p_revision is distinct from readiness->>'revision' then raise exception 'PERSON_PUBLICATION_CHANGED'; end if;
  if readiness->>'state'<>'ready' then
    return jsonb_build_object('version','person-publication-page-v1','revision',null,'nextCursor',null,'rows','[]'::jsonb,'readiness',readiness);
  end if;
  with scanned as materialized (
    select s.*,n.normalized_name,e.name,e.type,e.metadata
    from public.person_read_identity_states() s
      join public.entity_register_names n on n.version_id=s.version_id and n.identity_key=s.identity_key
      join public.entities e on e.id=s.record_id
    where s.read_state in ('ready','stale') and (p_after is null or s.identity_key>p_after)
      and (p_identity_key is null or s.identity_key=p_identity_key)
    order by s.identity_key limit p_limit+1
  ), page as (select * from scanned order by identity_key limit p_limit)
  select jsonb_build_object('version','person-publication-page-v1','revision',readiness->'revision','readiness',readiness,
    'nextCursor',case when (select count(*) from scanned)>p_limit then (select max(identity_key) from page) else null end,
    'rows',coalesce((select jsonb_agg(jsonb_build_object('identity_key',identity_key,'record_id',record_id,
      'normalized_name',normalized_name,'version_id',version_id,'publication_hash',publication_hash,
      'publication_revision',publication_revision::text,'accepted_at',accepted_at,
      'owner',jsonb_build_object('id',record_id,'name',name,'type',type::text,
        'authority_keys',coalesce(metadata->'authorityKeys','[]'::jsonb))) order by identity_key) from page),'[]'::jsonb)) into result;
  return result;
end;
$$;

create function public.lookup_nonperson_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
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
      and exists(select 1 from public.entity_register_heads h
        join public.entity_register_names n on n.version_id=h.version_id and n.identity_key=c.identity_key
        where h.register_id=b.register_id and not h.revoked and h.observed_at<=now() and h.observed_at>now()-interval '7 days')
      and (p_cursor is null or c.published_at<cursor_date or c.published_at=cursor_date and c.id>cursor_id)
    order by c.published_at desc,c.id limit p_limit+1;
end;
$$;

create function public.lookup_person_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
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
      and exists(select 1 from public.readable_person_binding_versions() current
        join public.entity_register_versions v on v.id=current.version_id
        where current.identity_key=c.identity_key and v.observed_at<=now() and v.observed_at>now()-interval '7 days')
      and (select count(distinct s.identity_key) from public.readable_person_name_surfaces() s
        where s.normalized_name=public.entity_connection_name(c.body->>'name'))=1
      and (p_cursor is null or c.published_at<cursor_date or c.published_at=cursor_date and c.id>cursor_id)
    order by c.published_at desc,c.id limit p_limit+1;
end;
$$;

create function public.lookup_person_entity_evidence_result(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text;
begin
  begin
    if exists(select 1 from unnest(p_identity_keys) key
      where public.has_person_read_candidates(array[]::text[],array[]::text[],key,array[]::text[])) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','lookup_person_entity_evidence_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows
          from public.lookup_person_entity_evidence(p_identity_keys,p_limit,p_cursor) r;
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','lookup_person_entity_evidence_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and state.identity_key=any(p_identity_keys) order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'reader','lookup_person_entity_evidence_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

create or replace function public.lookup_entity_evidence(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns table(id text,body jsonb,payload jsonb,published_at timestamptz)
language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare nonperson_rows jsonb; person_result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into nonperson_rows
    from public.lookup_nonperson_entity_evidence(p_identity_keys,p_limit,p_cursor) r;
  person_result:=public.lookup_person_entity_evidence_result(p_identity_keys,p_limit,p_cursor);
  if person_result->'diagnostic'<>'null'::jsonb then
    raise exception using errcode=person_result#>>'{diagnostic,sqlstate}',message=person_result#>>'{diagnostic,message}';
  end if;
  return query select r.id,r.body,r.payload,r.published_at
    from jsonb_to_recordset(nonperson_rows||(person_result->'rows')) r(id text,body jsonb,payload jsonb,published_at timestamptz)
    order by r.published_at desc,r.id limit p_limit+1;
end;
$$;

-- Bound preview reads to their delivered page and preserve one row for pagination.
-- Every head, canonical owner and source is still read in the same fresh statement.
create function public.load_nonperson_entity_query_context_v2(p_names text[],p_words text[],p_archive_versions text[],p_entity_ids text[])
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
  ), selected_references as materialized (
    select n.identity_key,n.record_id,n.normalized_name,n.version_id,h.register_id from public.entity_register_names n
      join selected_heads h on h.version_id=n.version_id
  ), canonical_requests as materialized (
    select distinct on (n.identity_key) n.identity_key,canonical.normalized_name from matches n
      join public.entity_register_names canonical on canonical.identity_key=n.identity_key and canonical.version_id=n.version_id
      order by n.identity_key
  ), bindings as materialized (
    select b.identity_key,b.entity_id,b.register_id,b.body from public.entity_authority_bindings b
      where b.register_id<>'za-verified-people' and b.entity_id in (select m.entity_id from matches m)
  ), evidence as materialized (
    select found.*,persisted.identity_key,authority.register_id
    from (select entity_id,array_agg(identity_key) keys from bindings group by entity_id) owner
    cross join lateral public.lookup_nonperson_entity_evidence(owner.keys,case when cardinality(p_entity_ids)>1 then 2 when cardinality(p_entity_ids)=1 then 5 else 15 end,null) found
    join public.entity_evidence_connections persisted on persisted.id=found.id
    join public.entity_authority_bindings authority on authority.identity_key=persisted.identity_key
  ), source_keys as materialized (
    select distinct body->>'sourceIdentity' source_identity,split_part(body->>'sourceRecordId',':',1) source_record_id from evidence
  )
  select jsonb_build_object('version','entity-query-context-v1','observedAt',statement_timestamp(),
    'personReadiness',jsonb_build_object('state','not_requested','revision',null,'reason',null),
    'references',coalesce((select jsonb_agg(to_jsonb(n) order by n.normalized_name,n.identity_key) from selected_references n),'[]'::jsonb),
    'heads',coalesce((select jsonb_agg(to_jsonb(h)) from selected_heads h),'[]'::jsonb),
    'archives',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'collection',v.collection)) from public.entity_register_versions v
      where v.id in (select h.version_id from selected_heads h)
        and not v.id=any(coalesce(p_archive_versions,array[]::text[]))),'[]'::jsonb),
    'canonicals',coalesce((select jsonb_agg(jsonb_build_object('identityKey',m.identity_key,'rows',
      (select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from public.find_entity_canonical_identities(m.identity_key,m.normalized_name) c)))
      from canonical_requests m),'[]'::jsonb),
    'bindings',coalesce((select jsonb_agg(jsonb_build_object('body',b.body,'identity_key',b.identity_key,'register_id',b.register_id)) from bindings b),'[]'::jsonb),
    'evidence',coalesce((select jsonb_agg(to_jsonb(e)) from evidence e),'[]'::jsonb),
    'sources',coalesce((select jsonb_agg(jsonb_build_object('source_identity',s.source_identity,'source_record_id',s.source_record_id,
      'record',public.entity_connection_source(s.source_identity,s.source_record_id))) from source_keys s),'[]'::jsonb)) into result;
  if octet_length(result::text)>16000000 then raise exception 'QUERY_CONTEXT_TOO_LARGE'; end if;
  if jsonb_array_length(result->'archives')>54 or jsonb_array_length(result->'canonicals')>51
    then raise exception 'PERSON_QUERY_CONTEXT_LIMIT'; end if;
  return result;
end;
$$;

create function public.load_person_entity_query_context_v2(p_names text[],p_words text[],p_archive_versions text[],p_entity_ids text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb; readiness jsonb;
begin
  if coalesce(cardinality(p_archive_versions),0)>8 or coalesce(cardinality(p_entity_ids),0)>10
    or exists(select 1 from unnest(p_archive_versions) v where v is null or v !~ '^[a-f0-9]{64}$')
    or exists(select 1 from unnest(p_entity_ids) e where e is null or e !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
    or coalesce(cardinality(p_names),0)>512 or coalesce(cardinality(p_words),0)>64
    or exists(select 1 from unnest(p_names) n where n is null or length(n) not between 1 and 512)
    or exists(select 1 from unnest(p_words) w where w is null or length(w) not between 1 and 80)
  then raise exception 'INVALID_QUERY_CONTEXT_REQUEST'; end if;
  readiness:=public.person_publication_readiness();
  with person_bindings as materialized (
    select * from public.readable_person_binding_versions()
  ), person_names as materialized (
    select s.* from public.entity_person_name_surfaces s join person_bindings b
      on b.publication_hash=s.publication_hash and b.identity_key=s.identity_key
  ), matches as materialized (
    select s.identity_key,s.record_id::text,s.normalized_name,s.version_id,s.record_id entity_id from person_names s
      where s.record_id::text=any(p_entity_ids) or s.normalized_name=any(p_names)
      order by s.normalized_name,s.identity_key limit 51
  ), selected_names as materialized (
    select s.normalized_name from person_names s where s.identity_key in (select m.identity_key from matches m)
  ), person_references as materialized (
    select s.identity_key,s.record_id::text,s.normalized_name,s.version_id,'za-verified-people'::text register_id
    from person_names s where s.identity_key in (select m.identity_key from matches m)
      or s.normalized_name in (select n.normalized_name from selected_names n)
  ), selected_head as materialized (
    select h.register_id,h.version_id,h.revoked,h.publication_revision::text publication_revision
    from public.entity_register_heads h where h.register_id='za-verified-people' and not h.revoked
      and exists(select 1 from person_references)
  ), canonical_requests as materialized (
    select distinct on (n.identity_key) n.identity_key,canonical.normalized_name from person_references n
      join public.entity_register_names canonical on canonical.identity_key=n.identity_key and canonical.version_id=n.version_id
      order by n.identity_key
  ), bindings as materialized (
    select b.identity_key,(b.body->>'entityId')::uuid entity_id,'za-verified-people'::text register_id,b.body from person_bindings b
      where b.identity_key in (select r.identity_key from person_references r)
  ), evidence as materialized (
    select found.*,persisted.identity_key,authority.register_id
    from (select entity_id,array_agg(identity_key) keys from bindings group by entity_id) owner
    cross join lateral public.lookup_person_entity_evidence(owner.keys,
      case when cardinality(p_entity_ids)>1 then 2 when cardinality(p_entity_ids)=1 then 5 else 15 end,null) found
    join public.entity_evidence_connections persisted on persisted.id=found.id
    join public.entity_authority_bindings authority on authority.identity_key=persisted.identity_key
  ), source_keys as materialized (
    select distinct body->>'sourceIdentity' source_identity,split_part(body->>'sourceRecordId',':',1) source_record_id from evidence
  ) select jsonb_build_object('version','entity-query-context-v1','observedAt',statement_timestamp(),'personReadiness',readiness,
    'references',coalesce((select jsonb_agg(to_jsonb(r) order by r.normalized_name,r.identity_key) from person_references r),'[]'::jsonb),
    'heads',coalesce((select jsonb_agg(to_jsonb(h)) from selected_head h),'[]'::jsonb),
    'archives',coalesce((select jsonb_agg(jsonb_build_object('id',v.id,'collection',v.collection)) from public.entity_register_versions v
      where v.id in (select r.version_id from person_references r) and not v.id=any(coalesce(p_archive_versions,array[]::text[]))),'[]'::jsonb),
    'canonicals',coalesce((select jsonb_agg(jsonb_build_object('identityKey',r.identity_key,'rows',
      (select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from public.find_entity_canonical_identities(r.identity_key,r.normalized_name) c)))
      from canonical_requests r),'[]'::jsonb),
    'bindings',coalesce((select jsonb_agg(jsonb_build_object('body',b.body,'identity_key',b.identity_key,'register_id',b.register_id)) from bindings b),'[]'::jsonb),
    'evidence',coalesce((select jsonb_agg(to_jsonb(e)) from evidence e),'[]'::jsonb),
    'sources',coalesce((select jsonb_agg(jsonb_build_object('source_identity',s.source_identity,'source_record_id',s.source_record_id,
      'record',public.entity_connection_source(s.source_identity,s.source_record_id))) from source_keys s),'[]'::jsonb)) into result;
  if octet_length(result::text)>16000000 then raise exception 'QUERY_CONTEXT_TOO_LARGE'; end if;
  if jsonb_array_length(result->'archives')>54 or jsonb_array_length(result->'canonicals')>51
    then raise exception 'PERSON_QUERY_CONTEXT_LIMIT'; end if;
  return result;
end;
$$;

create or replace function public.load_entity_query_context_v2(p_names text[],p_words text[],p_archive_versions text[],p_entity_ids text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb; nonperson_result jsonb; person_result jsonb; section text; failure_state text; failure_message text;
begin
  nonperson_result:=public.load_nonperson_entity_query_context_v2(p_names,p_words,p_archive_versions,p_entity_ids);
  result:=nonperson_result;
  begin
    if public.has_person_read_candidates(p_names,array[]::text[],null,p_entity_ids) then
      person_result:=public.load_person_entity_query_context_v2(p_names,p_words,p_archive_versions,p_entity_ids);
      foreach section in array array['references','heads','archives','canonicals','bindings','evidence','sources'] loop
        result:=jsonb_set(result,array[section],(result->section)||(person_result->section));
      end loop;
      result:=jsonb_set(result,'{personReadiness}',person_result->'personReadiness');
      if octet_length(result::text)>16000000 then raise exception 'QUERY_CONTEXT_TOO_LARGE'; end if;
      if jsonb_array_length(result->'archives')>54 or jsonb_array_length(result->'canonicals')>51
        then raise exception 'PERSON_QUERY_CONTEXT_LIMIT'; end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    result:=jsonb_set(nonperson_result,'{personReadiness}',jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message)));
    raise log 'PERSON_READ_FAILED: %',jsonb_build_object('reader','load_entity_query_context_v2','sqlstate',failure_state,'message',failure_message);
  end;
  return result;
end;
$$;
revoke all on function public.load_entity_query_context_v2(text[],text[],text[],text[]) from public,anon,authenticated;
grant execute on function public.load_entity_query_context_v2(text[],text[],text[],text[]) to service_role;

create function public.publish_person_identities(p_request jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare pub_hash text:=p_request->>'publicationHash';req_hash text;prior_hash text;version text:=p_request->>'versionId';
  archive jsonb;person jsonb;item jsonb;expected jsonb;e public.entities;key text;prior_binding jsonb;
  collision_snapshot jsonb;previous_revision bigint;revision bigint;receipt_revision bigint;surfaces jsonb;
  inserted integer:=0;bound integer:=0;reused integer:=0;observed timestamptz;
begin
  if jsonb_typeof(p_request) is distinct from 'object' or octet_length(p_request::text)>32000000
    or coalesce(pub_hash,'')!~'^[a-f0-9]{64}$' or coalesce(version,'')!~'^[a-f0-9]{64}$'
    or p_request->>'registerId' is distinct from 'za-verified-people' or jsonb_typeof(p_request->'corrections') is distinct from 'array'
    or jsonb_array_length(p_request->'corrections') not between 1 and 50
    or pub_hash is distinct from encode(sha256(convert_to(public.entity_publication_json(p_request-'publicationHash'),'UTF8')),'hex')
    or p_request#>>'{collection,snapshot,registerId}' is distinct from 'za-verified-people'
    or p_request#>>'{collection,receipt,snapshotSha256}' is distinct from version
  then raise exception 'INVALID_PERSON_PUBLICATION'; end if;
  perform pg_advisory_xact_lock(hashtextextended('za-verified-people',0));
  req_hash:=encode(sha256(convert_to(p_request::text,'UTF8')),'hex');
  -- A retry returns its original receipt before source freshness or expected-state checks.
  select request_sha256,publication_revision into prior_hash,receipt_revision from public.entity_publication_receipts where id=pub_hash;
  if found then
    if prior_hash is distinct from req_hash then raise exception 'PUBLICATION_REPLAY_CONFLICT'; end if;
    if receipt_revision is null then raise exception 'PERSON_LEGACY_RECONCILIATION_REQUIRED'; end if;
    return jsonb_build_object('publicationHash',pub_hash,'publicationRevision',receipt_revision::text,'replayed',true);
  end if;
  perform public.person_publication_revision();
  if exists(select 1 from public.entity_register_heads where register_id='za-verified-people' and revoked)
    then raise exception 'PERSON_REGISTER_REVOKED'; end if;
  archive:=(p_request#>>'{collection,raw}')::jsonb;
  perform public.validate_person_identity_archive(archive);
  if jsonb_array_length(archive->'people') is distinct from jsonb_array_length(p_request->'corrections')
    or (select count(distinct value->>'entityId') from jsonb_array_elements(p_request->'corrections'))<>jsonb_array_length(archive->'people')
    or jsonb_array_length(p_request->'names') is distinct from jsonb_array_length(archive->'people')
    or p_request->'nameSurfaces' is distinct from public.person_identity_name_surfaces(archive)
    or p_request->'manifest' is distinct from jsonb_build_object('version','person-publication-v2','registerId','za-verified-people',
      'versionId',version,'identities',(select jsonb_agg(value#>'{binding,identityKey}' order by n)
        from jsonb_array_elements(p_request->'corrections') with ordinality c(value,n)))
  then raise exception 'PERSON_PUBLICATION_COUNT_MISMATCH'; end if;
  surfaces:=p_request->'nameSurfaces';
  if exists(select 1 from jsonb_array_elements(surfaces) s group by s->>'normalizedName'
      having count(distinct s->>'identityKey')>1)
    then raise exception 'PERSON_BATCH_SURFACE_REVIEW_REQUIRED'; end if;
  select min((source#>>'{source,collected_at}')::timestamptz) into observed
    from jsonb_array_elements(archive->'people') p, jsonb_array_elements(p->'sources') source;
  if (p_request#>>'{collection,snapshot,asOf}')::timestamptz is distinct from observed
    or (p_request#>>'{collection,snapshot,retrievedAt}')::timestamptz is distinct from observed
  then raise exception 'PERSON_COLLECTION_CLOCK_MISMATCH'; end if;
  lock table public.entities in share row exclusive mode;
  -- Validate every frozen canonical and revision before allocating a revision or changing any rows.
  for item in select value from jsonb_array_elements(p_request->'corrections') order by value->>'entityId' loop
    select value into person from jsonb_array_elements(archive->'people') where value#>>'{review,canonicalId}'=item->>'entityId';
    expected:=person#>'{review,expected}';key:=public.entity_connection_pair_hash('za-verified-people','person:'||(item->>'entityId'));
    if person is null or item->'expected' is distinct from expected or item#>>'{binding,entityId}' is distinct from item->>'entityId'
      or item#>>'{binding,identityKey}' is distinct from key or item#>>'{binding,versionId}' is distinct from version
      or item->'expectedRevision' is distinct from coalesce(person#>'{review,expectedPublicationRevision}','null'::jsonb)
      or (item->>'expectedRevision' is not null and item->>'expectedRevision'!~'^[1-9][0-9]{0,18}$')
      or person#>>'{entity,canonical_id}' is not null and person#>>'{entity,canonical_id}' is distinct from item->>'entityId'
      or not exists(select 1 from jsonb_array_elements(p_request->'names') n where n->>'identityKey'=key and n->>'recordId'=item->>'entityId'
        and n->>'normalizedName'=public.entity_connection_name(person#>>'{entity,canonical_name}'))
      or not exists(select 1 from jsonb_array_elements(p_request#>'{collection,snapshot,records}') r where r->>'recordId'=item->>'entityId'
        and r->>'authorityId'='person:'||(item->>'entityId') and r->>'name'=person#>>'{entity,canonical_name}' and r->>'type'='person' and r->'role'='null'::jsonb)
    then raise exception 'PERSON_PUBLICATION_PROOF_MISMATCH'; end if;
    select max(r.publication_revision) into previous_revision from public.entity_publication_binding_versions b
      join public.entity_publication_receipts r on r.id=b.publication_hash
      where b.identity_key=key and r.manifest->>'registerId'='za-verified-people' and r.publication_revision is not null;
    if previous_revision::text is distinct from item->>'expectedRevision'
      then raise exception 'PERSON_STALE_PUBLICATION'; end if;
    select * into e from public.entities where id=(item->>'entityId')::uuid for update;
    if expected='null'::jsonb then
      if e.id is not null then raise exception 'CANONICAL_ID_CONFLICT'; end if;
    elsif e.id is null or jsonb_build_object('id',e.id,'name',e.name,'type',e.type::text,'metadata',e.metadata) is distinct from expected
      or e.type::text<>'person' or e.name is distinct from person#>>'{entity,canonical_name}'
    then raise exception 'CANONICAL_STATE_CHANGED'; end if;
    select coalesce(jsonb_agg(jsonb_build_object('id',other.id,'name',other.name,'type',other.type::text,'metadata',other.metadata)
      order by other.id::text),'[]'::jsonb) into collision_snapshot from public.entities other
      where other.id<>(item->>'entityId')::uuid and exists(select 1 from jsonb_array_elements(surfaces) ns
        where ns->>'identityKey'=key and (public.entity_connection_name(other.name)=ns->>'normalizedName'
          or public.entity_connection_name(other.metadata->>'alias')=ns->>'normalizedName'
          or exists(select 1 from jsonb_array_elements_text(case when jsonb_typeof(other.metadata->'aliases')='array'
            then other.metadata->'aliases' else '[]'::jsonb end) a(value) where public.entity_connection_name(a.value)=ns->>'normalizedName')
          or exists(select 1 from public.current_person_name_surfaces() old
            where old.record_id=other.id and old.normalized_name=ns->>'normalizedName')));
    if collision_snapshot is distinct from (select coalesce(jsonb_agg(value order by value->>'id'),'[]'::jsonb)
      from jsonb_array_elements(coalesce(person#>'{review,distinctFrom}','[]'::jsonb)))
      or jsonb_array_length(collision_snapshot)>50
      then raise exception 'PERSON_NAME_REQUIRES_RESOLUTION'; end if;
    if exists(select 1 from public.current_person_name_surfaces() old where old.identity_key=key
      and not exists(select 1 from jsonb_array_elements(surfaces) ns where ns->>'identityKey'=key
        and ns->>'kind'=old.surface_kind and ns->>'normalizedName'=old.normalized_name and ns->>'value'=old.name))
      then raise exception 'PERSON_SURFACE_CORRECTION_REQUIRED'; end if;
    if e.metadata->'authorityKeys' is not null and jsonb_typeof(e.metadata->'authorityKeys')<>'array'
      or e.metadata->'aliases' is not null and jsonb_typeof(e.metadata->'aliases')<>'array'
      then raise exception 'CANONICAL_METADATA_INVALID'; end if;
    select body into prior_binding from public.entity_authority_bindings where identity_key=key;
    if found then
      if prior_binding->>'entityId' is distinct from item->>'entityId' or prior_binding->>'registerId' is distinct from 'za-verified-people'
        or prior_binding->>'authorityId' is distinct from 'person:'||(item->>'entityId') then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
      reused:=reused+1;
    else bound:=bound+1;end if;
    if expected='null'::jsonb then inserted:=inserted+1;end if;
  end loop;
  -- Sequence gaps after a rollback are harmless. Source clocks never order publication.
  revision:=nextval('public.person_publication_revision_seq');
  if revision<=coalesce(public.person_publication_revision(),0) then raise exception 'PERSON_PUBLICATION_REVISION_NOT_ADVANCING'; end if;
  perform public.store_entity_register(p_request->'collection',p_request->'names');
  insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted,publication_revision)
    values(pub_hash,req_hash,p_request->'manifest',inserted,bound,reused,0,revision);
  insert into public.entity_register_heads(register_id,version_id,observed_at,publication_revision)
    values('za-verified-people',version,observed,revision)
    on conflict(register_id) do update set version_id=excluded.version_id,observed_at=excluded.observed_at,
      publication_revision=excluded.publication_revision
      where not entity_register_heads.revoked and entity_register_heads.publication_revision<excluded.publication_revision;
  if not found then raise exception 'PERSON_PUBLICATION_HEAD_CONFLICT'; end if;
  for item in select value from jsonb_array_elements(p_request->'corrections') order by value->>'entityId' loop
    select value into person from jsonb_array_elements(archive->'people') where value#>>'{review,canonicalId}'=item->>'entityId';
    expected:=person#>'{review,expected}';key:=item#>>'{binding,identityKey}';
    if expected='null'::jsonb then
      insert into public.entities(id,name,slug,type,metadata,keywords) values((item->>'entityId')::uuid,person#>>'{entity,canonical_name}',
        'verified-'||(item->>'entityId'),'person','{}',array[person#>>'{entity,canonical_name}']);
    end if;
    update public.entities set metadata=coalesce(metadata,'{}')||jsonb_build_object('authorityKeys',
      (select jsonb_agg(distinct value) from jsonb_array_elements(coalesce(metadata->'authorityKeys','[]')||jsonb_build_array(key))))
      ||case when jsonb_array_length(coalesce(person#>'{review,aliases}','[]'::jsonb))=0 then '{}'::jsonb else jsonb_build_object('aliases',
        (select jsonb_agg(distinct value order by value) from jsonb_array_elements(coalesce(metadata->'aliases','[]'::jsonb)
          ||(select jsonb_agg(value->'value') from jsonb_array_elements(person#>'{review,aliases}'))))) end
      where id=(item->>'entityId')::uuid;
    perform public.validate_entity_authority_binding(item->'binding');
    select body into prior_binding from public.entity_authority_bindings where identity_key=key;
    if found then
      if prior_binding->>'entityId' is distinct from item->>'entityId' or prior_binding->>'registerId' is distinct from 'za-verified-people'
        or prior_binding->>'authorityId' is distinct from 'person:'||(item->>'entityId') then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
    else perform public.store_authority_binding(item->'binding');end if;
    insert into public.entity_publication_binding_versions(publication_hash,identity_key,version_id,body) values(pub_hash,key,version,item->'binding');
  end loop;
  insert into public.entity_person_name_surfaces(publication_hash,identity_key,version_id,record_id,name,normalized_name,surface_kind,source_ids)
    select pub_hash,s->>'identityKey',version,(s->>'recordId')::uuid,s->>'value',s->>'normalizedName',s->>'kind',s->'sourceIds'
      from jsonb_array_elements(surfaces) s;
  return jsonb_build_object('publicationHash',pub_hash,'publicationRevision',revision::text,'replayed',false,
    'entitiesInserted',inserted,'bindingsInserted',bound,'bindingsReused',reused);
end;
$$;
revoke all on function public.publish_person_identities(jsonb), public.validate_person_evidence_connection(jsonb) from public,anon,authenticated;
grant execute on function public.publish_person_identities(jsonb), public.validate_person_evidence_connection(jsonb) to service_role;

revoke all on function public.person_publication_revision(),public.current_person_binding_versions(),public.current_person_name_surfaces(),
  public.person_identity_name_surfaces(jsonb),public.guard_person_name_surface(),public.guard_person_publication_complete(),
  public.list_published_person_identities(text,integer,text) from public,anon,authenticated;
grant execute on function public.person_publication_revision(),public.current_person_binding_versions(),public.current_person_name_surfaces(),
  public.person_identity_name_surfaces(jsonb),public.guard_person_name_surface(),public.guard_person_publication_complete(),
  public.list_published_person_identities(text,integer,text) to service_role;

revoke all on function public.person_publication_readiness(text,integer),public.readable_person_binding_versions(),public.readable_person_name_surfaces(),
  public.list_readable_person_identities(text,integer,text,text),public.person_read_head_revision(),public.person_read_identity_states() from public,anon,authenticated;
grant execute on function public.person_publication_readiness(text,integer),public.readable_person_binding_versions(),public.readable_person_name_surfaces(),
  public.list_readable_person_identities(text,integer,text,text),public.person_read_head_revision(),public.person_read_identity_states() to service_role;

revoke all on function public.person_read_head_state(),public.person_read_manifest_diagnostics(),
  public.person_publication_register_diagnostics(text,integer),public.person_publication_readiness_status(text,integer),
  public.has_person_read_candidates(text[],text[],text,text[]),
  public.find_nonperson_entity_register_names(text[],text),public.find_person_entity_register_names(text[],text),
  public.find_person_entity_register_names_result(text[],text),
  public.search_nonperson_entity_directory(text[]),public.search_person_entity_directory(text[]),
  public.search_person_entity_directory_result(text[]),
  public.lookup_nonperson_entity_evidence(text[],integer,text),public.lookup_person_entity_evidence(text[],integer,text),
  public.lookup_person_entity_evidence_result(text[],integer,text),
  public.load_nonperson_entity_query_context_v2(text[],text[],text[],text[]),
  public.load_person_entity_query_context_v2(text[],text[],text[],text[]) from public,anon,authenticated;
grant execute on function public.person_read_head_state(),public.person_read_manifest_diagnostics(),
  public.person_publication_register_diagnostics(text,integer),public.person_publication_readiness_status(text,integer),
  public.has_person_read_candidates(text[],text[],text,text[]),
  public.find_nonperson_entity_register_names(text[],text),public.find_person_entity_register_names(text[],text),
  public.find_person_entity_register_names_result(text[],text),
  public.search_nonperson_entity_directory(text[]),public.search_person_entity_directory(text[]),
  public.search_person_entity_directory_result(text[]),
  public.lookup_nonperson_entity_evidence(text[],integer,text),public.lookup_person_entity_evidence(text[],integer,text),
  public.lookup_person_entity_evidence_result(text[],integer,text),
  public.load_nonperson_entity_query_context_v2(text[],text[],text[],text[]),
  public.load_person_entity_query_context_v2(text[],text[],text[],text[]) to service_role;

commit;
