-- Milestone 2 publication. Install the path without admitting any package.
-- Request manifest keys: version, packageSha256, parentPackageSha256, evidenceSha256.
-- evidence_json is canonical {validation, matterSources}. validation is the offline
-- M2 validation evidence. matterSources maps an admitted matter claim hash to a
-- held chunk proof and separately approved participant proofs.
-- The owner pins these exact inputs only after revalidating the chosen parent subset.
-- Apply, receipt recovery, and evidence registration have separate privileges.
begin;

create schema entity_publication_internal;
revoke all on schema entity_publication_internal from public, anon, authenticated, service_role;
grant usage on schema entity_publication_internal to service_role;

-- An independent verifier pins the exact subset, parent payload and evidence before
-- publication. The database owner can register that approval or append a revocation.
-- The publication caller cannot approve a request or remove a revocation.
create table public.entity_m2_publication_approvals (
  package_sha256 text primary key check (package_sha256 ~ '^[a-f0-9]{64}$'),
  parent_package_sha256 text not null check (parent_package_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_sha256 text not null check (evidence_sha256 ~ '^[a-f0-9]{64}$')
);
create table public.entity_m2_publication_revocations (
  kind text not null check (kind in ('package', 'capture', 'decision')),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  primary key (kind, sha256)
);

alter table public.entity_publication_receipts add column m2_result jsonb
  check ((m2_result is not null) = coalesce(manifest->>'version' = 'entity-publication-m2-v1', false));

create table public.entity_m2_fact_versions (
  record_key text not null check (record_key ~ '^[a-f0-9]{64}$'),
  version_sha256 text not null unique check (version_sha256 ~ '^[a-f0-9]{64}$'),
  kind text not null check (kind in ('roster_link', 'roster_departure', 'cabinet_entry', 'office_fact',
    'commission_body', 'commission_office_holder', 'commission_participant', 'matter_candidate', 'correction')),
  publication_hash text not null references public.entity_publication_receipts(id) deferrable initially deferred,
  canonical_id uuid references public.entities(id),
  body_id uuid references public.entities(id),
  capture_sha256 text not null check (capture_sha256 ~ '^[a-f0-9]{64}$'),
  decision_sha256 text not null check (decision_sha256 ~ '^[a-f0-9]{64}$'),
  office_status text check (office_status in ('acting', 'suspended', 'in_office', 'ended')),
  effective_date date,
  departure_date date,
  review_until date,
  claim jsonb not null,
  prior_version_sha256 text,
  replacement_version_sha256 text,
  primary key (record_key, version_sha256),
  foreign key (record_key, prior_version_sha256) references public.entity_m2_fact_versions(record_key, version_sha256),
  foreign key (record_key, replacement_version_sha256) references public.entity_m2_fact_versions(record_key, version_sha256),
  check ((kind = 'correction') = (prior_version_sha256 is not null)),
  check (replacement_version_sha256 is null or kind = 'correction'),
  check (effective_date is null or departure_date is null or effective_date <= departure_date)
);
create index entity_m2_fact_versions_receipt_idx on public.entity_m2_fact_versions(publication_hash);

create table public.entity_m2_fact_heads (
  record_key text primary key,
  version_sha256 text not null,
  foreign key (record_key, version_sha256) references public.entity_m2_fact_versions(record_key, version_sha256)
);

do $$
declare t text;
begin
  foreach t in array array['entity_m2_publication_approvals', 'entity_m2_publication_revocations',
    'entity_m2_fact_versions', 'entity_m2_fact_heads'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
    if t <> 'entity_m2_fact_heads' then
      execute format('create trigger %I before update or delete on public.%I
        for each row execute function public.guard_entity_publication()', t || '_immutable', t);
    end if;
  end loop;
end;
$$;
grant select on public.entity_m2_fact_versions, public.entity_m2_fact_heads to service_role;
create policy entity_m2_fact_versions_service_read on public.entity_m2_fact_versions for select to service_role using (true);
create policy entity_m2_fact_heads_service_read on public.entity_m2_fact_heads for select to service_role using (true);

alter table public.entity_dependencies drop constraint entity_dependencies_depends_on_kind_check,
  add constraint entity_dependencies_depends_on_kind_check check (depends_on_kind in ('entity',
    'authority_binding','evidence_connection','matter','matter_anchor','source_record','publication','fact'));

create function entity_publication_internal.hash_json(p jsonb)
returns text language sql immutable strict set search_path = pg_catalog as $$
  select encode(sha256(convert_to(public.entity_publication_json(p), 'UTF8')), 'hex')
$$;

-- Same projection and ordering as scripts/m2-canonical-snapshot.sql, including the live
-- M2 revision heads. Caps include one sentinel row so overflow cannot look like a match.
create function entity_publication_internal.m2_census()
returns jsonb language sql stable set search_path = pg_catalog as $$
  with snapshot_entities as (
    select e.id, jsonb_build_object('id', e.id, 'name', e.name, 'type', e.type,
      'aliases', coalesce((
        select jsonb_agg(a.name order by a.name collate "C")
        from (
          select btrim(v #>> '{}') as name
          from jsonb_array_elements(case jsonb_typeof(e.metadata->'aliases')
            when 'array' then e.metadata->'aliases'
            when 'string' then jsonb_build_array(e.metadata->'aliases') else '[]'::jsonb end) v
          where jsonb_typeof(v) = 'string'
          union
          select btrim(v #>> '{}')
          from jsonb_array_elements(case jsonb_typeof(e.metadata->'alias')
            when 'array' then e.metadata->'alias'
            when 'string' then jsonb_build_array(e.metadata->'alias') else '[]'::jsonb end) v
          where jsonb_typeof(v) = 'string'
          union
          select btrim(s.name) from public.entity_person_name_surfaces s where s.record_id = e.id
        ) a where a.name <> ''
      ), '[]'::jsonb),
      'authorityKeys', coalesce((
        select jsonb_agg(k.key order by k.key collate "C") from (
          select jsonb_array_elements_text(coalesce(nullif(e.metadata->'authorityKeys','null'), '[]'::jsonb)) as key
          union select b.identity_key from public.entity_authority_bindings b where b.entity_id = e.id
        ) k
      ), '[]'::jsonb)
    ) item from (select * from public.entities order by id limit 10001) e
  ), snapshot_anchors as (
    select issuing_authority, jurisdiction, record_type, normalized_reference,
      jsonb_build_object('issuingAuthority', issuing_authority, 'jurisdiction', jurisdiction,
        'recordType', record_type, 'reference', reference, 'canonicalId', entity_id) item
    from public.entity_matter_anchors order by issuing_authority, jurisdiction, record_type, normalized_reference limit 10001
  )
  select jsonb_build_object(
    'entities', coalesce((select jsonb_agg(item order by id) from snapshot_entities), '[]'::jsonb),
    'anchors', coalesce((select jsonb_agg(item order by issuing_authority, jurisdiction, record_type, normalized_reference)
      from snapshot_anchors), '[]'::jsonb),
    'revisions', coalesce((select jsonb_agg(jsonb_build_object('recordKey', record_key, 'versionSha256', version_sha256)
      order by record_key) from (select * from public.entity_m2_fact_heads order by record_key limit 20001) h), '[]'::jsonb)
  )
$$;

create function entity_publication_internal.m2_record_key(p jsonb, p_claim text, p_owner uuid default null, p_body_key text default null)
returns text language sql immutable set search_path = pg_catalog as $$
  select case p->>'kind'
    when 'roster_link' then entity_publication_internal.hash_json(jsonb_build_array(p->>'kind', p#>>'{data,identity,authorityKey}'))
    when 'roster_departure' then entity_publication_internal.hash_json(jsonb_build_array(p->>'kind', p#>>'{data,authorityKey}', p#>>'{source,captureSha256}'))
    when 'cabinet_entry' then entity_publication_internal.hash_json(jsonb_build_array(p->>'kind',
      coalesce(p#>>'{data,parliamentKey}', p#>>'{source,locator}'), p#>>'{data,listedOffice}', p#>>'{data,portfolio}'))
    when 'office_fact' then entity_publication_internal.hash_json(jsonb_build_array(p->>'kind', p#>'{data,identity}', p#>>'{data,office}'))
    when 'commission_office_holder' then entity_publication_internal.hash_json(jsonb_build_array(p_body_key, p_owner, p->>'kind'))
    when 'commission_participant' then entity_publication_internal.hash_json(jsonb_build_array(p_body_key, p_owner, p->>'kind'))
    when 'matter_candidate' then entity_publication_internal.hash_json(jsonb_build_array(
      lower(btrim(p#>>'{data,anchor,issuingAuthority}')), lower(btrim(p#>>'{data,anchor,jurisdiction}')),
      lower(btrim(p#>>'{data,anchor,recordType}')), public.normalize_matter_reference(p#>>'{data,anchor,reference}')))
    when 'correction' then p#>>'{data,target,recordKey}'
    else p_claim
  end
$$;

create function entity_publication_internal.m2_capture(p_captures jsonb, p_source jsonb, p_claim text,
  p_kinds text[], p_checked_at timestamptz, p_fresh boolean)
returns void language plpgsql stable set search_path = pg_catalog as $$
declare
  captured_at timestamptz := (p_source->>'capturedAt')::timestamptz;
  capture_hash text := p_source->>'captureSha256';
  receipt jsonb;
begin
  if captured_at is null or captured_at > p_checked_at or coalesce(capture_hash, '') !~ '^[a-f0-9]{64}$'
    or coalesce(p_source->>'url', '') !~ '^https://[^/@#]+(/|$)' then raise exception 'M2_CAPTURE_INVALID'; end if;
  if p_fresh and captured_at <= p_checked_at - interval '168 hours' then raise exception 'M2_CAPTURE_STALE'; end if;
  select value into receipt from jsonb_array_elements(p_captures)
  where value->>'url' = p_source->>'url' and value->>'captureSha256' = capture_hash
    and value->>'capturedAt' = p_source->>'capturedAt';
  if receipt is null or (receipt->>'kind' = any(p_kinds)) is not true or (receipt->'claims' ? p_claim) is not true
    then raise exception 'M2_CAPTURE_UNVERIFIED'; end if;
  if receipt->'revoked' is distinct from 'false'::jsonb or p_source->'revoked' = 'true'::jsonb
    or exists(select 1 from public.entity_m2_publication_revocations where kind = 'capture' and sha256 = capture_hash)
    then raise exception 'M2_CAPTURE_REVOKED'; end if;
end
$$;

-- Take a row lock on the same supported source that store_matter reads. The
-- independently pinned captured-file hash and the held text hash are distinct.
create function entity_publication_internal.m2_held_source(p jsonb)
returns boolean language plpgsql set search_path = pg_catalog as $$
declare
  source_table text := p->>'source_identity';
  source_id uuid := (p->>'source_record_id')::uuid;
  source_hash text := p->>'source_sha256';
begin
  if coalesce(source_hash, '') !~ '^[a-f0-9]{64}$' then return false; end if;
  case source_table
    when 'knowledge_chunks' then perform 1 from public.knowledge_chunks where id = source_id for share nowait;
    when 'articles' then perform 1 from public.articles where id = source_id for share nowait;
    when 'pmg_content' then perform 1 from public.pmg_content where id = source_id for share nowait;
    else return false;
  end case;
  return found and encode(sha256(convert_to(public.entity_held_source_text(source_table, source_id::text), 'UTF8')), 'hex')
    is not distinct from source_hash;
end
$$;

-- Keep the candidate predicate in step with lib/entities/m2-person-name.ts.
-- The one-edit branch compares the suffix after the first mismatch.
create function entity_publication_internal.m2_given_candidate(p_left text, p_right text)
returns boolean language sql immutable strict set search_path = pg_catalog as $$
  with ordered as (
    select case when length(p_left) <= length(p_right) then p_left else p_right end as shorter,
           case when length(p_left) <= length(p_right) then p_right else p_left end as longer
  ), lengths as (
    select *, length(shorter) as a, length(longer) as b from ordered
  ), mismatch as (
    select lengths.*, (select min(n) from generate_series(1, a) n
      where substr(shorter, n, 1) <> substr(longer, n, 1)) as pos from lengths
  )
  select p_left = p_right or (a >= 4 and left(shorter, 4) = left(longer, 4))
    or (b - a <= 1 and case when pos is null then b = a + 1
      else substr(shorter, pos + (a = b)::integer) = substr(longer, pos + 1) end)
  from mismatch
$$;

create function entity_publication_internal.m2_candidate(p_name text, p_other text)
returns boolean language plpgsql immutable strict set search_path = pg_catalog as $$
declare
  a text[] := string_to_array(public.entity_connection_name(p_name), ' ');
  b text[] := string_to_array(public.entity_connection_name(p_other), ' ');
  a_end int := cardinality(a);
  b_end int := cardinality(b);
  a_surname int;
  b_surname int;
  particles text[] := array['van', 'von', 'der', 'den', 'de', 'du', 'le', 'la', 'del', 'da', 'di'];
  suffixes text[] := array['sc', 'kc', 'qc'];
begin
  if a_end > 2 and a[a_end] = any(suffixes) then a_end := a_end - 1; end if;
  if b_end > 2 and b[b_end] = any(suffixes) then b_end := b_end - 1; end if;
  a_surname := a_end;
  b_surname := b_end;
  while a_surname > 2 and a[a_surname - 1] = any(particles) loop a_surname := a_surname - 1; end loop;
  while b_surname > 2 and b[b_surname - 1] = any(particles) loop b_surname := b_surname - 1; end loop;
  if array_to_string(a[a_surname:a_end], ' ') is distinct from array_to_string(b[b_surname:b_end], ' ')
    then return false; end if;
  return exists(select 1 from unnest(a[1:a_surname-1]) given
    cross join unnest(b[1:b_surname-1]) candidate
    where entity_publication_internal.m2_given_candidate(given, candidate));
end
$$;

-- Resolve an authority or explicit identity against the locked census. A name
-- collision can block creation. It can never create a binding on its own.
create function entity_publication_internal.m2_owner(p_census jsonb, p_identity jsonb, p_name text,
  p_type text, p_allow_new boolean, p_reuse jsonb default null, p_alternate_name text default null)
returns uuid language plpgsql stable set search_path = pg_catalog as $$
declare
  authority text := p_identity->>'authorityKey';
  requested uuid := (p_identity->>'canonicalId')::uuid;
  bound uuid;
  owner uuid;
  named uuid[];
begin
  select (value->>'id')::uuid into bound from jsonb_array_elements(p_census) where value->'authorityKeys' ? authority;
  select array_agg((value->>'id')::uuid) into named from jsonb_array_elements(p_census) e
    where exists(select 1 from jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
      where public.entity_connection_name(n) = public.entity_connection_name(p_name));
  if p_reuse is not null then
    owner := (p_reuse->>'entityId')::uuid;
    if authority is null or bound is not null or (requested is not null and requested <> owner)
      or not exists(select 1 from jsonb_array_elements(p_census) e
        cross join jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
        where e.value->>'id' = owner::text and e.value->>'type' = 'person' and e.value->'authorityKeys' = '[]'::jsonb
          and (entity_publication_internal.m2_candidate(p_name, n)
            or entity_publication_internal.m2_candidate(p_alternate_name, n)))
      then raise exception 'M2_CANONICAL_REUSE_MISMATCH'; end if;
    return owner;
  end if;
  owner := coalesce(requested, bound);
  if owner is not null then
    if not exists(select 1 from jsonb_array_elements(p_census) where value->>'id' = owner::text and value->>'type' = p_type)
      or not coalesce(owner = any(named), false) or (bound is not null and bound <> owner)
      or (bound is null and (cardinality(named) <> 1 or (p_allow_new and p_type = 'person')))
      then raise exception 'M2_CANONICAL_CONFLICT'; end if;
    return owner;
  end if;
  if not p_allow_new or authority is null then raise exception 'M2_IDENTITY_MISSING'; end if;
  if p_type = 'person' and exists(select 1 from jsonb_array_elements(p_census) e
    cross join jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
    where e.value->>'type' = 'person' and (entity_publication_internal.m2_candidate(p_name, n)
      or entity_publication_internal.m2_candidate(p_alternate_name, n)))
    then raise exception 'CANONICAL_NAME_CANDIDATE'; end if;
  owner := public.entity_publication_uuid(authority);
  if named is not null or exists(select 1 from jsonb_array_elements(p_census) where value->>'id' = owner::text)
    then raise exception 'M2_CANONICAL_CONFLICT'; end if;
  return owner;
end
$$;

alter function public.publish_entity_publication(jsonb) set schema entity_publication_internal;

create or replace function public.get_publication_receipt(p_publication_hash text)
returns jsonb language plpgsql stable security invoker set search_path = pg_catalog, public as $$
begin
  if p_publication_hash is null or p_publication_hash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_PUBLICATION_HASH'; end if;
  return (select case when m2_result is not null then
    jsonb_build_object('id', id, 'publicationHash', id, 'manifest', manifest, 'version', 'entity-publication-m2-v1',
      'requestSha256', request_sha256, 'result', m2_result, 'createdAt', created_at, 'replayed', true)
    else jsonb_build_object('id',id,'publicationHash',id,'manifest',manifest,
      'entitiesInserted',entities_inserted,'bindingsInserted',bindings_inserted,'bindingsReused',bindings_reused,
      'connectionsInserted',connections_inserted,'createdAt',created_at,'replayed',true) end
    from public.entity_publication_receipts where id = p_publication_hash);
end;
$$;

create function entity_publication_internal.publish_m2(p jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  manifest jsonb := p->'manifest';
  package_hash text := manifest->>'packageSha256';
  payload jsonb;
  evidence jsonb;
  census jsonb;
  census_hash text;
  request_hash text;
  prior_hash text;
  prior_m2 boolean;
  approval public.entity_m2_publication_approvals;
  checked_at timestamptz;
  today date;
  rows jsonb;
  captures jsonb;
  decisions jsonb;
  item jsonb;
  data jsonb;
  source jsonb;
  review jsonb;
  decision jsonb;
  source_claim jsonb;
  claim text;
  capture_claim text;
  key text;
  anchor_lock bigint;
  kind text;
  authority text;
  entity_type text;
  name text;
  owner uuid;
  body_id uuid;
  anchor jsonb;
  proof jsonb;
  refs jsonb;
  link jsonb;
  label jsonb;
  roster jsonb := '{}'::jsonb;
  planned jsonb := '{}'::jsonb;
  planned_names text[] := '{}';
  bodies jsonb := '{}'::jsonb;
  body_key text;
  person_decision jsonb;
  reviewed_roster_reuse boolean;
  official_alias text;
  cabinet_people uuid[] := '{}';
  cabinet_profiles text[] := '{}';
  entries jsonb := '[]'::jsonb;
  current_version text;
  old_fact public.entity_m2_fact_versions;
  replacement jsonb;
  new_version text;
  head public.entity_register_heads;
  register_row jsonb;
  register_record jsonb;
  binding jsonb;
  owner_row jsonb;
  reused boolean;
  corrected boolean;
  inserted_entities integer := 0;
  inserted_bindings integer := 0;
  reused_bindings integer := 0;
  fanout integer;
  affected integer;
  queued integer := 0;
  result jsonb;
begin
  if jsonb_typeof(p) is distinct from 'object' or octet_length(p::text) > 16777216
    or not (p ?& array['manifest', 'package_json', 'evidence_json', 'expected_canonical_json'])
    or (select count(*) from jsonb_object_keys(p)) <> 4
    or jsonb_typeof(manifest) is distinct from 'object'
    or (select count(*) from jsonb_object_keys(manifest)) <> 4
    or manifest->>'version' is distinct from 'entity-publication-m2-v1'
    or coalesce(package_hash, '') !~ '^[a-f0-9]{64}$'
    or coalesce(manifest->>'parentPackageSha256', '') !~ '^[a-f0-9]{64}$'
    or coalesce(manifest->>'evidenceSha256', '') !~ '^[a-f0-9]{64}$'
    or jsonb_typeof(p->'package_json') is distinct from 'string'
    or jsonb_typeof(p->'evidence_json') is distinct from 'string'
    or jsonb_typeof(p->'expected_canonical_json') is distinct from 'string'
  then raise exception 'M2_INVALID_REQUEST'; end if;

  payload := (p->>'package_json')::jsonb;
  evidence := (p->>'evidence_json')::jsonb;
  census := (p->>'expected_canonical_json')::jsonb;
  census_hash := entity_publication_internal.hash_json(census);
  if encode(sha256(convert_to(p->>'package_json', 'UTF8')), 'hex') is distinct from package_hash
    or encode(sha256(convert_to(p->>'evidence_json', 'UTF8')), 'hex') is distinct from manifest->>'evidenceSha256'
    or payload->>'version' is distinct from manifest->>'version'
    or payload->>'canonicalSnapshotSha256' is distinct from census_hash
    or evidence#>'{validation,canonical}' is distinct from census
    or p->>'package_json' is distinct from public.entity_publication_json(payload)
    or p->>'evidence_json' is distinct from public.entity_publication_json(evidence)
    or p->>'expected_canonical_json' is distinct from public.entity_publication_json(census)
  then raise exception 'M2_REQUEST_HASH_MISMATCH'; end if;

  -- M1 and the Parliament collector take this same lock before any canonical writes.
  -- READ COMMITTED lets a waiter see the receipt or changed census after the lock.
  if current_setting('transaction_isolation') <> 'read committed' then raise exception 'M2_READ_COMMITTED_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtextextended('za-parliament-members', 0));
  request_hash := entity_publication_internal.hash_json(p);
  select request_sha256, m2_result is not null into prior_hash, prior_m2
    from public.entity_publication_receipts where id = package_hash;
  if found then
    if not prior_m2 or prior_hash is distinct from request_hash then raise exception 'PUBLICATION_REPLAY_CONFLICT'; end if;
    return public.get_publication_receipt(package_hash);
  end if;

  rows := payload->'rows';
  captures := evidence#>'{validation,captures}';
  decisions := evidence#>'{validation,founderDecisions}';
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) not between 1 and 2000
    or jsonb_typeof(captures) is distinct from 'array' or jsonb_array_length(captures) > 1000
    or jsonb_typeof(decisions) is distinct from 'array' or jsonb_array_length(decisions) > 2000
    or jsonb_array_length(coalesce(evidence#>'{validation,identityReuse}', '[]'::jsonb)) > 1000
    or jsonb_typeof(census->'entities') is distinct from 'array' or jsonb_array_length(census->'entities') > 10000
    or jsonb_typeof(census->'anchors') is distinct from 'array' or jsonb_array_length(census->'anchors') > 10000
    or jsonb_typeof(census->'revisions') is distinct from 'array' or jsonb_array_length(census->'revisions') > 20000
  then raise exception 'M2_REQUEST_BOUNDS'; end if;
  if exists(select 1 from jsonb_array_elements(captures) c
      where jsonb_typeof(c->'claims') is distinct from 'array' or jsonb_array_length(c->'claims') > 2000)
    or exists(select 1 from jsonb_array_elements(captures) c
      group by c->>'url', c->>'captureSha256', c->>'capturedAt' having count(*) > 1)
    or exists(select 1 from jsonb_array_elements(decisions) d group by d->>'decisionSha256' having count(*) > 1)
    or exists(select 1 from jsonb_array_elements(coalesce(evidence#>'{validation,identityReuse}', '[]'::jsonb)) d
      group by d->>'claimSha256' having count(*) > 1)
    then raise exception 'M2_EVIDENCE_AMBIGUOUS'; end if;

  -- Lock order: publication advisory, approvals/revocations, sorted anchor advisory
  -- keys (store_matter takes them before touching entities), then census tables in
  -- the order below. NOWAIT on census tables avoids a lock inversion with outside
  -- identity/matter writers holding row or table locks in their own order.
  -- Authority keys are acquired in order during apply. If a direct authority writer
  -- already holds a key while waiting on a census table, fail with lock_not_available.
  lock table public.entity_m2_publication_approvals, public.entity_m2_publication_revocations in share mode;
  select * into approval from public.entity_m2_publication_approvals where package_sha256 = package_hash;
  if not found or approval.parent_package_sha256 is distinct from manifest->>'parentPackageSha256'
    or approval.evidence_sha256 is distinct from manifest->>'evidenceSha256'
    then raise exception 'M2_APPROVAL_MISSING'; end if;
  if exists(select 1 from public.entity_m2_publication_revocations where entity_m2_publication_revocations.kind = 'package'
    and sha256 in (package_hash, approval.parent_package_sha256)) then raise exception 'M2_RECEIPT_REVOKED'; end if;

  for anchor_lock in select distinct hashtextextended(concat_ws(chr(31),
    lower(btrim(value#>>'{data,anchor,issuingAuthority}')), lower(btrim(value#>>'{data,anchor,jurisdiction}')),
    lower(btrim(value#>>'{data,anchor,recordType}')), public.normalize_matter_reference(value#>>'{data,anchor,reference}')), 3707)
    from jsonb_array_elements(rows) where value->>'kind' = 'matter_candidate' and jsonb_typeof(value#>'{data,anchor}') = 'object'
    order by 1
  loop
    if not pg_try_advisory_xact_lock(anchor_lock) then raise exception 'M2_ANCHOR_BUSY' using errcode = '55P03'; end if;
  end loop;
  lock table public.entities, public.entity_person_name_surfaces, public.entity_authority_bindings,
    public.entity_matter_anchors, public.entity_matter_participants, public.entity_m2_fact_heads in share row exclusive mode nowait;
  lock table public.entity_register_heads, public.entity_register_names, public.entity_register_versions in share mode nowait;
  if census is distinct from entity_publication_internal.m2_census() then raise exception 'M2_CANONICAL_CHANGED'; end if;
  if exists(select 1 from jsonb_array_elements(census->'entities') e
      cross join jsonb_array_elements_text(e.value->'authorityKeys') k group by k having count(*) > 1)
    then raise exception 'M2_CANONICAL_CONFLICT'; end if;

  if exists(select 1 from jsonb_array_elements(rows) where value->>'kind' in ('roster_link', 'roster_departure')) then
    select * into head from public.entity_register_heads where register_id = 'za-parliament-members';
    select collection into register_row from public.entity_register_versions where id = head.version_id;
  end if;
  -- The graph lock uses the existing table-before-advisory order. Authority and
  -- held-source locks taken later use NOWAIT.
  perform public.entity_graph_lock();
  checked_at := clock_timestamp();
  today := (checked_at at time zone 'Africa/Johannesburg')::date;

  -- Validate source and founder provenance and resolve every canonical owner before
  -- writes. Roster and body prerequisites are visited before dependent claims.
  for item in select value from jsonb_array_elements(rows) with ordinality r(value, n)
    order by case value->>'kind' when 'roster_link' then 0 when 'commission_body' then 1
      when 'cabinet_entry' then 2 when 'matter_candidate' then 4 when 'correction' then 5 else 3 end, n
  loop
    kind := item->>'kind';
    data := item->'data';
    source := item->'source';
    review := item->'founderReview';
    refs := item->'dependencies';
    claim := entity_publication_internal.hash_json(item - 'founderReview');
    key := entity_publication_internal.m2_record_key(item, claim);
    owner := null;
    name := null;
    entity_type := null;
    proof := null;
    body_id := (data->>'body')::uuid;
    authority := data#>>'{identity,authorityKey}';
    link := null;
    body_key := bodies->>body_id::text;
    reviewed_roster_reuse := false;
    if coalesce(kind, '') not in ('roster_link', 'roster_departure', 'cabinet_entry', 'office_fact', 'commission_body',
      'commission_office_holder', 'commission_participant', 'matter_candidate', 'correction')
      or jsonb_typeof(data) is distinct from 'object' or jsonb_typeof(refs) is distinct from 'array'
      or jsonb_array_length(refs) > 50 or nullif(btrim(source->>'locator'), '') is null
      or source->'revoked' is distinct from 'false'::jsonb
      then raise exception 'M2_ROW_REFUSED'; end if;
    if (data->>'departureDate')::date < (data->>'effectiveDate')::date then raise exception 'M2_TERM_INVALID'; end if;
    if (select count(distinct r->>'recordKey') from jsonb_array_elements(refs) r) <> jsonb_array_length(refs)
      or exists(select 1 from jsonb_array_elements(refs) r
        where not exists(select 1 from public.entity_m2_fact_heads h join public.entity_m2_fact_versions f
          using (record_key, version_sha256) where h.record_key = r->>'recordKey' and h.version_sha256 = r->>'versionSha256'
          and f.kind <> 'correction'
          and not exists(select 1 from public.entity_m2_publication_revocations v
            join public.entity_publication_receipts pr on pr.id = f.publication_hash
            where (v.kind = 'package' and v.sha256 in (pr.id, pr.manifest->>'parentPackageSha256'))
              or (v.kind = 'capture' and v.sha256 = f.capture_sha256)
              or (v.kind = 'decision' and v.sha256 = f.decision_sha256))))
      then raise exception 'M2_DEPENDENCY_MISMATCH'; end if;

    select value into decision from jsonb_array_elements(decisions)
    where value->>'decisionSha256' = review->>'decisionSha256';
    if decision is null or decision->>'claimSha256' is distinct from claim
      or decision->>'reviewedOn' is distinct from review->>'reviewedOn'
      or (review->>'reviewedOn')::date > today
      or (review->>'reviewedOn')::date < ((source->>'capturedAt')::timestamptz at time zone 'Africa/Johannesburg')::date
      or exists(select 1 from public.entity_m2_publication_revocations v where v.kind = 'decision' and v.sha256 = review->>'decisionSha256')
      then raise exception 'M2_REVIEW_UNVERIFIED'; end if;
    person_decision := decision->'personIdentity';
    if person_decision is not null and (
      kind not in ('commission_office_holder', 'commission_participant', 'office_fact')
      or coalesce(person_decision->>'kind', '') not in ('new_person', 'existing_person', 'roster_member')
      or (kind = 'office_fact' and person_decision->>'kind' <> 'existing_person')
      or person_decision->'identity' is distinct from data->'identity'
      or person_decision->>'claimSha256' is distinct from claim
      or person_decision->>'canonicalSnapshotSha256' is distinct from census_hash
      or person_decision->>'reviewedBy' is distinct from 'founder'
      or (person_decision->>'reviewedOn')::date > today
      or (kind <> 'office_fact' and person_decision->>'reviewedOn' is distinct from review->>'reviewedOn')
      or (person_decision->>'kind' = 'existing_person' and (data#>>'{identity,canonicalId}' is null or authority is not null))
      or (person_decision->>'kind' <> 'existing_person' and (data#>>'{identity,canonicalId}' is not null or authority is null))
      or entity_publication_internal.hash_json(jsonb_build_object('claimSha256', claim,
        'reviewedOn', review->>'reviewedOn', 'personIdentity', person_decision)) is distinct from review->>'decisionSha256'
    ) then raise exception 'M2_PERSON_DECISION_MISMATCH'; end if;
    capture_claim := claim;
    if kind = 'cabinet_entry' then
      source_claim := data - 'founderLabel';
      if data->>'matchType' = 'founder' then
        source_claim := (source_claim - 'canonicalId') || '{"matchType":null,"parliamentKey":null}'::jsonb;
      end if;
      capture_claim := entity_publication_internal.hash_json((item - 'founderReview') || jsonb_build_object('data', source_claim));
      if source->>'url' is distinct from 'https://www.gov.za/about-government/contact-directory/profile'
        then raise exception 'M2_CAPTURE_SOURCE_MISMATCH'; end if;
    elsif kind in ('roster_link', 'roster_departure') and source->>'url' is distinct from 'https://www.parliament.gov.za/group-details'
      then raise exception 'M2_CAPTURE_SOURCE_MISMATCH';
    end if;
    perform entity_publication_internal.m2_capture(captures, source, capture_claim,
      case when kind in ('roster_link', 'roster_departure', 'cabinet_entry') then array['directory']
        when kind = 'matter_candidate' then array['authoritative_matter_anchor']
        when kind = 'commission_body' and data ? 'proclamationChain' then array['official_record', 'authoritative_matter_anchor']
        else array['official_record'] end, checked_at, kind in ('roster_link', 'roster_departure', 'cabinet_entry'));

    if kind in ('roster_link', 'roster_departure') and (head.revoked is distinct from false
      or head.observed_at > checked_at or head.observed_at <= checked_at - interval '168 hours'
      or head.observed_at is distinct from (source->>'capturedAt')::timestamptz
      or register_row#>>'{snapshot,sourceSha256}' is distinct from source->>'captureSha256'
      or register_row#>'{receipt,revoked}' is distinct from 'false'::jsonb)
      then raise exception 'M2_REGISTER_CHANGED'; end if;

    case kind
      when 'roster_link' then
        name := data->>'officialName';
        entity_type := 'person';
        if coalesce(authority, '') !~ '^[a-f0-9]{64}$' or roster ? authority
          or coalesce(data->>'matchTier', '') not in ('exact', 'A', 'B')
          or (data->>'matchTier' = 'exact' and public.entity_connection_name(name) is distinct from public.entity_connection_name(data->>'rosterName'))
          then raise exception 'M2_ROSTER_CONFLICT'; end if;
        select value into proof from jsonb_array_elements(coalesce(evidence#>'{validation,identityReuse}', '[]'::jsonb))
          where value->>'claimSha256' = claim;
        if proof is not null and (proof->>'authorityKey' is distinct from authority
          or proof->>'canonicalSnapshotSha256' is distinct from census_hash or proof->>'reviewedBy' is distinct from 'founder'
          or (proof->>'reviewedOn')::date not between ((source->>'capturedAt')::timestamptz at time zone 'Africa/Johannesburg')::date and today)
          then raise exception 'M2_CANONICAL_REUSE_MISMATCH'; end if;
        reviewed_roster_reuse := proof is not null;
        owner := entity_publication_internal.m2_owner(census->'entities', data->'identity', name, entity_type, true, proof, data->>'rosterName');
        if exists(select 1 from jsonb_each(roster) r where r.value->>'owner' = owner::text)
          then raise exception 'M2_ROSTER_CONFLICT'; end if;
        select r.value into register_record from jsonb_array_elements(register_row#>'{snapshot,records}') r
          join public.entity_register_names n on n.version_id = head.version_id and n.record_id = r.value->>'recordId'
          where n.identity_key = authority;
        if register_record is null or public.entity_connection_name(source->>'locator') is distinct from public.entity_connection_name(name)
          or register_record->>'type' is distinct from 'person' or public.entity_connection_name(register_record->>'name')
            is distinct from public.entity_connection_name(name) then raise exception 'M2_REGISTER_PROOF_REQUIRED'; end if;
        binding := jsonb_build_object('id', public.entity_connection_pair_hash(authority, owner::text),
          'identityKey', authority, 'entityId', owner, 'registerId', head.register_id,
          'authorityId', register_record->>'authorityId', 'versionId', head.version_id,
          'evidence', jsonb_build_object('existingEntityId', owner, 'snapshotSha256', head.version_id,
            'recordId', register_record->>'recordId', 'name', register_record->>'name', 'recordText', register_record->>'recordText',
            'sourceUrl', register_row#>>'{snapshot,sourceUrl}', 'sourceSha256', register_row#>>'{snapshot,sourceSha256}',
            'asOf', register_row#>>'{snapshot,asOf}'));
        roster := roster || jsonb_build_object(authority, jsonb_build_object('owner', owner, 'claim', claim, 'data', data));
        proof := binding;
      when 'roster_departure' then
        authority := data->>'authorityKey';
        if coalesce(authority, '') !~ '^[a-f0-9]{64}$' or data->>'status' is distinct from 'left_directory'
          or roster ? authority or exists(select 1 from public.entity_register_names
            where version_id = head.version_id and identity_key = authority)
          or (data#>>'{lastPresent,capturedAt}')::timestamptz >= (source->>'capturedAt')::timestamptz
          or data#>>'{lastPresent,captureSha256}' = source->>'captureSha256'
          then raise exception 'M2_DEPARTURE_CONFLICT'; end if;
        perform entity_publication_internal.m2_capture(captures, (data->'lastPresent') || jsonb_build_object('url', source->>'url'),
          claim, array['directory'], checked_at, false);
        select (value->>'id')::uuid into owner from jsonb_array_elements(census->'entities') where value->'authorityKeys' ? authority;
      when 'cabinet_entry' then
        authority := data->>'parliamentKey';
        name := data->>'name';
        entity_type := 'person';
        proof := decision->'cabinetIdentity';
        if data ? 'founderLabel' then
          label := decision->'cabinetLabel';
          if data->>'hold' is null or label is null or decision ? 'batch' or proof is not null
            or label->>'profile' is distinct from source->>'locator' or label->>'claimSha256' is distinct from capture_claim
            or label->>'reviewedBy' is distinct from 'founder'
            or label->>'reviewedOn' is distinct from review->>'reviewedOn'
            or entity_publication_internal.hash_json(label) is distinct from review->>'decisionSha256'
            or (label - 'profile' - 'claimSha256' - 'reviewedOn' - 'reviewedBy') is distinct from data->'founderLabel'
            then raise exception 'M2_CABINET_LABEL_HOLD'; end if;
          label := data->'founderLabel';
        else
          if data->>'hold' is not null or decision ? 'cabinetLabel' or data->>'office' is distinct from data->>'listedOffice'
            then raise exception 'M2_CABINET_LABEL_HOLD'; end if;
          label := data;
        end if;
        if coalesce(label->>'office', '') not in ('president', 'deputy_president', 'minister', 'deputy_minister')
          or (label->>'office' in ('minister', 'deputy_minister') and nullif(btrim(label->>'portfolio'), '') is null)
          then raise exception 'M2_CABINET_LABEL_HOLD'; end if;
        if data->>'matchType' = 'founder' then
          if proof is null or decision ? 'batch' or decision ? 'cabinetLabel'
            or proof->>'profile' is distinct from source->>'locator' or proof->>'claimSha256' is distinct from capture_claim
            or proof->>'reviewedBy' is distinct from 'founder'
            or proof->>'reviewedOn' is distinct from review->>'reviewedOn'
            or entity_publication_internal.hash_json(proof) is distinct from review->>'decisionSha256'
            then raise exception 'M2_CABINET_IDENTITY_GAP'; end if;
          if proof->>'kind' = 'member' then
            if authority is null or authority is distinct from proof->>'authorityKey' or data->>'canonicalId' is not null
              then raise exception 'M2_CABINET_IDENTITY_GAP'; end if;
          else
            owner := (data->>'canonicalId')::uuid;
            if owner is null or authority is not null or proof->>'canonicalSnapshotSha256' is distinct from census_hash
              or exists(select 1 from jsonb_each(roster) r where r.value->>'owner' = owner::text)
              then raise exception 'M2_CABINET_IDENTITY_GAP'; end if;
            if proof->>'kind' = 'new_person' then
              if owner::text is distinct from proof->>'proposedId' or owner is distinct from public.entity_publication_uuid(
                entity_publication_internal.hash_json(jsonb_build_array('m2-cabinet-profile', source->>'locator')))
                or exists(select 1 from jsonb_array_elements(census->'entities') where value->>'id' = owner::text)
                then raise exception 'M2_CABINET_NEW_PERSON_CONFLICT'; end if;
              if exists(select 1 from jsonb_array_elements(census->'entities') e
                cross join jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
                where e.value->>'type' = 'person' and entity_publication_internal.m2_candidate(name, n))
                then raise exception 'CANONICAL_NAME_CANDIDATE'; end if;
              if exists(select 1 from jsonb_array_elements(rows) r where r->>'kind' in ('roster_link', 'roster_departure')
                  and (entity_publication_internal.m2_candidate(name, r#>>'{data,officialName}')
                    or entity_publication_internal.m2_candidate(name, r#>>'{data,rosterName}')))
                then raise exception 'M2_CABINET_NEW_PERSON_CONFLICT'; end if;
            elsif proof->>'kind' is distinct from 'non_member' or owner::text is distinct from proof->>'entityId'
              or not exists(select 1 from jsonb_array_elements(census->'entities')
                where value->>'id' = owner::text and value->>'type' = 'person')
              then raise exception 'M2_CABINET_IDENTITY_GAP'; end if;
          end if;
        elsif proof is not null or coalesce(data->>'matchType', '') not in ('exact', 'reviewed')
          or authority is null or data->>'canonicalId' is not null then raise exception 'M2_CABINET_IDENTITY_GAP';
        end if;
        if authority is not null then
          link := roster->authority;
          owner := (link->>'owner')::uuid;
          if owner is null or (data->>'matchType' <> 'founder' and public.entity_connection_name(name) not in (
            public.entity_connection_name(link#>>'{data,officialName}'), public.entity_connection_name(link#>>'{data,rosterName}')))
            then raise exception 'M2_CABINET_IDENTITY_GAP'; end if;
        end if;
        if owner = any(cabinet_people) or (source->>'locator') = any(cabinet_profiles)
          then raise exception 'M2_CABINET_IDENTITY_DUPLICATE'; end if;
        cabinet_people := array_append(cabinet_people, owner);
        cabinet_profiles := array_append(cabinet_profiles, source->>'locator');
        -- A Cabinet label is a directory version, never an office status.
        if proof->>'kind' is distinct from 'new_person' then entity_type := null; end if;
      when 'office_fact' then
        if (data->>'reviewUntil')::date < today then raise exception 'M2_REVIEW_EXPIRED'; end if;
        if nullif(data->>'reviewUntil', '') is null or nullif(data->>'verifiedOn', '') is null
          or (data->>'verifiedOn')::date > today
          or coalesce((data->>'reverifiedOn')::date, (data->>'verifiedOn')::date) not between
            (data->>'verifiedOn')::date and (data->>'reviewUntil')::date
          or coalesce(data->>'reverifiedOn', data->>'verifiedOn') is distinct from review->>'reviewedOn'
          or (data->>'effectiveDate')::date > (data->>'verifiedOn')::date
          or coalesce(data->>'status', '') not in ('acting', 'suspended', 'in_office', 'ended')
          or (data->>'status' = 'ended') <> coalesce((data->>'departureDate')::date <= (data->>'verifiedOn')::date, false)
          then raise exception 'M2_REVIEW_INVALID'; end if;
        name := data->>'personName';
        if authority is not null and data#>>'{identity,canonicalId}' is null and not exists(
          select 1 from jsonb_array_elements(census->'entities') where value->'authorityKeys' ? authority) then
          link := roster->authority;
          owner := (link->>'owner')::uuid;
          if owner is null or public.entity_connection_name(name) not in (
            public.entity_connection_name(link#>>'{data,officialName}'), public.entity_connection_name(link#>>'{data,rosterName}'))
            then raise exception 'M2_IDENTITY_MISSING'; end if;
        else
          owner := entity_publication_internal.m2_owner(census->'entities', data->'identity', name, 'person', false);
        end if;
      when 'commission_body' then
        name := data->>'name';
        entity_type := 'institution';
        owner := entity_publication_internal.m2_owner(census->'entities', data->'identity', name, entity_type, true);
        if bodies ? owner::text then raise exception 'M2_COMMISSION_BODY_DUPLICATE'; end if;
        bodies := bodies || jsonb_build_object(owner::text, authority);
        if data ? 'proclamationChain' and jsonb_array_length(data#>'{proclamationChain,captured}') not between 1 and 10
          then raise exception 'M2_PROCLAMATION_INVALID'; end if;
        for proof in select value from jsonb_array_elements(coalesce(data#>'{proclamationChain,captured}', '[]'::jsonb)) loop
          perform entity_publication_internal.m2_capture(captures, proof, claim,
            array['official_record', 'authoritative_matter_anchor'], checked_at, false);
        end loop;
        proof := null;
      when 'commission_office_holder', 'commission_participant' then
        name := data->>'name';
        if body_key is null then raise exception 'M2_COMMISSION_BODY_REQUIRED'; end if;
        if person_decision->>'kind' = 'new_person' then
          if authority is distinct from entity_publication_internal.hash_json(jsonb_build_array(
            'm2-commission-person', body_key, public.entity_connection_name(name)))
            then raise exception 'M2_PERSON_DECISION_MISMATCH'; end if;
          entity_type := 'person';
          owner := entity_publication_internal.m2_owner(census->'entities', data->'identity', name, entity_type, true);
        elsif person_decision->>'kind' = 'roster_member' and not exists(
          select 1 from jsonb_array_elements(census->'entities') where value->'authorityKeys' ? authority
        ) then
          link := roster->authority;
          owner := (link->>'owner')::uuid;
          if owner is null or public.entity_connection_name(name) not in (
            public.entity_connection_name(link#>>'{data,officialName}'), public.entity_connection_name(link#>>'{data,rosterName}'))
            then raise exception 'M2_IDENTITY_MISSING'; end if;
        else
          owner := entity_publication_internal.m2_owner(census->'entities', data->'identity', name, 'person', false);
        end if;
        key := entity_publication_internal.m2_record_key(item, claim, owner, body_key);
      when 'matter_candidate' then
        anchor := data->'anchor';
        if data->>'hold' is not null or jsonb_typeof(anchor) is distinct from 'object'
          or coalesce(public.normalize_matter_reference(anchor->>'reference'), '') = ''
          or public.matter_question_anchor_problem(anchor->>'recordType', anchor->>'reference') is not null
          or nullif(btrim(anchor->>'issuingAuthority'), '') is null or nullif(btrim(anchor->>'jurisdiction'), '') is null
          or nullif(btrim(anchor->>'recordType'), '') is null then raise exception 'M2_MATTER_ANCHOR_REQUIRED'; end if;
        select entity_id into owner from public.entity_matter_anchors
          where issuing_authority = lower(btrim(anchor->>'issuingAuthority'))
            and jurisdiction = lower(btrim(anchor->>'jurisdiction')) and record_type = lower(btrim(anchor->>'recordType'))
            and normalized_reference = public.normalize_matter_reference(anchor->>'reference');
        if data->>'canonicalId' is not null and owner is distinct from (data->>'canonicalId')::uuid
          then raise exception 'M2_MATTER_OWNER_CONFLICT'; end if;
        owner := coalesce(owner, public.entity_publication_uuid(key));
        if not exists(select 1 from jsonb_array_elements(census->'anchors') where value->>'canonicalId' = owner::text) then
          entity_type := 'matter';
          name := data->>'title';
          if exists(select 1 from jsonb_array_elements(census->'entities') e
            cross join jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
            where e.value->>'id' = owner::text or public.entity_connection_name(n) = public.entity_connection_name(name))
            then raise exception 'M2_CANONICAL_CONFLICT'; end if;
        end if;
        proof := evidence->'matterSources'->claim;
        if jsonb_typeof(proof) is distinct from 'object' or proof->>'captureSha256' is distinct from source->>'captureSha256'
          or jsonb_typeof(proof->'participants') is distinct from 'array' or jsonb_array_length(proof->'participants') > 50
          or not entity_publication_internal.m2_held_source(proof)
          then raise exception 'M2_MATTER_SOURCE_REQUIRED'; end if;
      when 'correction' then
        if coalesce(data->>'action', '') not in ('retract', 'supersede') or nullif(btrim(data->>'reason'), '') is null
          then raise exception 'M2_CORRECTION_INVALID'; end if;
    end case;

    if (data ? 'body' and (body_id is null or not bodies ? body_id::text)) then raise exception 'M2_COMMISSION_BODY_REQUIRED'; end if;
    if entity_type is not null and not exists(select 1 from jsonb_array_elements(census->'entities') where value->>'id' = owner::text) then
      if owner is null or planned ? owner::text or coalesce(public.entity_connection_name(name), '') = ''
        or public.entity_connection_name(name) = any(planned_names) then raise exception 'M2_CANONICAL_CONFLICT'; end if;
      planned := planned || jsonb_build_object(owner::text, jsonb_build_object('name', name, 'type', entity_type,
        'authority', case when kind in ('roster_link', 'commission_body', 'commission_office_holder', 'commission_participant') then authority end));
      planned_names := array_append(planned_names, public.entity_connection_name(name));
    end if;
    entries := entries || jsonb_build_array(jsonb_build_object('row', item, 'claim', claim, 'key', key, 'owner', owner,
      'proof', proof, 'link', link->>'claim', 'reviewedRosterReuse', reviewed_roster_reuse));
  end loop;

  if exists(select 1 from jsonb_array_elements(entries) e
    group by e->>'key', (e#>>'{row,kind}' = 'correction') having count(*) > 1)
    then raise exception 'M2_DUPLICATE_RECORD'; end if;

  -- Validate head transitions and matter participant evidence before any inserts.
  for item in select value from jsonb_array_elements(entries) loop
    kind := item#>>'{row,kind}';
    key := item->>'key';
    claim := item->>'claim';
    data := item#>'{row,data}';
    select h.version_sha256 into current_version from public.entity_m2_fact_heads h where h.record_key = key;
    if current_version = claim and exists(select 1 from public.entity_m2_fact_versions f
      join public.entity_publication_receipts pr on pr.id = f.publication_hash
      join public.entity_m2_publication_revocations v
        on (v.kind = 'package' and v.sha256 in (pr.id, pr.manifest->>'parentPackageSha256'))
          or (v.kind = 'capture' and v.sha256 = f.capture_sha256)
          or (v.kind = 'decision' and v.sha256 = f.decision_sha256)
      where f.version_sha256 = current_version) then raise exception 'M2_RECEIPT_REVOKED'; end if;
    if kind = 'correction' then
      select * into old_fact from public.entity_m2_fact_versions f where f.record_key = key and f.version_sha256 = current_version;
      if not found or old_fact.kind = 'correction' or current_version is distinct from data#>>'{target,versionSha256}'
        or exists(select 1 from public.entity_m2_publication_revocations v
          join public.entity_publication_receipts pr on pr.id = old_fact.publication_hash
          where (v.kind = 'package' and v.sha256 in (pr.id, pr.manifest->>'parentPackageSha256'))
            or (v.kind = 'capture' and v.sha256 = old_fact.capture_sha256)
            or (v.kind = 'decision' and v.sha256 = old_fact.decision_sha256))
        then raise exception 'M2_CORRECTION_TARGET_CHANGED'; end if;
      select value into replacement from jsonb_array_elements(entries) where value->>'key' = key and value#>>'{row,kind}' <> 'correction';
      if data->>'action' = 'supersede' then
        if replacement is null or replacement->>'claim' = current_version
          or replacement->>'claim' is distinct from data->>'replacementClaimSha256'
          or replacement#>>'{row,kind}' is distinct from old_fact.kind
          or (replacement->>'owner')::uuid is distinct from old_fact.canonical_id
          or (replacement#>>'{row,data,body}')::uuid is distinct from old_fact.body_id
          then raise exception 'M2_CORRECTION_REPLACEMENT_REFUSED'; end if;
      elsif replacement is not null then raise exception 'M2_CORRECTION_REPLACEMENT_REFUSED'; end if;
    elsif current_version is not null and current_version <> claim
      and not exists(select 1 from jsonb_array_elements(entries) e where e->>'key' = key
        and e#>>'{row,kind}' = 'correction' and e#>>'{row,data,replacementClaimSha256}' = claim)
      then raise exception 'M2_EXPECTED_CORRECTION';
    end if;
    if kind = 'matter_candidate' then
      for proof in select value from jsonb_array_elements(item#>'{proof,participants}') loop
        select value into link from jsonb_array_elements(entries)
          where value->>'claim' = proof->>'claimSha256' and value#>>'{row,kind}' = 'commission_participant';
        if link is null or link->>'owner' is null
          or link#>>'{row,data,body}' is distinct from data->>'body'
          or proof->>'captureSha256' is distinct from link#>>'{row,source,captureSha256}'
          or coalesce(proof->>'role', '') not in ('witness','implicated_person','investigator','evidence_leader','complainant','respondent')
          or proof->>'level' is distinct from 'confirmed'
          then raise exception 'M2_PARTICIPANT_PROOF_REQUIRED'; end if;
        if not entity_publication_internal.m2_held_source(proof)
          or exists(select 1 from public.entity_matter_participants mp
            where mp.matter_id = (item->>'owner')::uuid and mp.entity_id = (link->>'owner')::uuid
              and mp.role = proof->>'role' and mp.source_record_id = proof->>'source_record_id'
              and (mp.level is distinct from proof->>'level' or mp.source_identity is distinct from proof->>'source_identity'
                or mp.source_sha256 is distinct from proof->>'source_sha256'
                or mp.span_start is distinct from (proof->>'span_start')::integer
                or mp.span_end is distinct from (proof->>'span_end')::integer))
          then raise exception 'M2_PARTICIPANT_PROOF_REQUIRED'; end if;
      end loop;
    end if;
  end loop;

  -- Pre-acquire every authority key before writing any bindings.
  for authority in select k from jsonb_object_keys(roster) k order by k loop
    if not pg_try_advisory_xact_lock(hashtextextended(authority, 1))
      then raise exception 'M2_AUTHORITY_BUSY' using errcode = '55P03'; end if;
  end loop;

  for owner, owner_row in select k::uuid, v from jsonb_each(planned) p(k, v) order by k loop
    insert into public.entities(id, name, slug, type, metadata, active)
      values (owner, owner_row->>'name', owner::text, (owner_row->>'type')::public.entity_type,
        case when owner_row->>'authority' is null then '{}'::jsonb
          else jsonb_build_object('authorityKeys', jsonb_build_array(owner_row->>'authority')) end, true);
    inserted_entities := inserted_entities + 1;
  end loop;

  -- Preserve the display name. Add the official name only after the reviewed
  -- variant has been resolved and the archived register record has been checked.
  for item in select value from jsonb_array_elements(entries)
    where value#>>'{row,kind}' = 'roster_link' order by value#>>'{proof,identityKey}'
  loop
    binding := item->'proof';
    authority := binding->>'identityKey';
    owner := (item->>'owner')::uuid;
    official_alias := binding#>>'{evidence,name}';
    reviewed_roster_reuse := (item->>'reviewedRosterReuse')::boolean;
    if exists(select 1 from public.entity_authority_bindings b where b.identity_key = authority
      and (b.entity_id <> owner or b.register_id <> binding->>'registerId' or b.authority_id <> binding->>'authorityId'))
      then raise exception 'CONFLICTING_AUTHORITY_BINDING'; end if;
    update public.entities e set metadata = coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('authorityKeys',
      coalesce(nullif(e.metadata->'authorityKeys', 'null'), '[]'::jsonb) || jsonb_build_array(authority))
      where e.id = owner and not coalesce(e.metadata->'authorityKeys' ? authority, false);
    if reviewed_roster_reuse then
      update public.entities e set metadata = e.metadata || jsonb_build_object('aliases',
        (case jsonb_typeof(e.metadata->'aliases') when 'array' then e.metadata->'aliases'
          when 'string' then jsonb_build_array(e.metadata->'aliases') else '[]'::jsonb end) || jsonb_build_array(official_alias))
        where e.id = owner and e.name <> official_alias and not coalesce(e.metadata->'aliases' ? official_alias, false);
    end if;
    -- The shared guard reads this exact binding marker only as the M2 definer owner.
    perform set_config('openpulse.m2_reviewed_binding', case when reviewed_roster_reuse
      then (binding->>'id') || ':' || (binding->>'versionId') else '' end, true);
    if exists(select 1 from public.entity_authority_bindings b where b.identity_key = authority) then
      reused_bindings := reused_bindings + 1;
    else
      perform public.store_authority_binding(binding);
      inserted_bindings := inserted_bindings + 1;
    end if;
    insert into public.entity_publication_binding_versions(publication_hash, identity_key, version_id, body)
      values (package_hash, authority, binding->>'versionId', binding);
    perform set_config('openpulse.m2_reviewed_binding', '', true);
  end loop;

  -- Store all new facts before advancing a correction head. Old versions remain
  -- addressable, including those that are later retracted.
  result := '{}'::jsonb;
  for item in select value from jsonb_array_elements(entries) order by (value#>>'{row,kind}' = 'correction') loop
    kind := item#>>'{row,kind}';
    data := item#>'{row,data}';
    source := item#>'{row,source}';
    review := item#>'{row,founderReview}';
    key := item->>'key';
    claim := item->>'claim';
    owner := (item->>'owner')::uuid;
    body_id := (data->>'body')::uuid;
    select h.version_sha256 into current_version from public.entity_m2_fact_heads h where h.record_key = key;
    corrected := kind = 'correction';
    reused := coalesce(claim = current_version, false);
    new_version := null;
    if corrected and data->>'action' = 'supersede' then new_version := data->>'replacementClaimSha256'; end if;
    if kind = 'matter_candidate' and not reused then
      anchor := data->'anchor';
      proof := item->'proof';
      select coalesce(jsonb_agg(participant
        || jsonb_build_object('entity_id', supported->>'owner')), '[]'::jsonb) into refs
      from jsonb_array_elements(proof->'participants') participant
      join jsonb_array_elements(entries) supported on supported->>'claim' = participant->>'claimSha256';
      perform public.store_matter(jsonb_build_object('matter_id', owner, 'anchors', jsonb_build_array(proof
        || jsonb_build_object('issuing_authority', anchor->>'issuingAuthority', 'jurisdiction', anchor->>'jurisdiction',
          'record_type', anchor->>'recordType', 'reference', anchor->>'reference')), 'participants', refs));
    end if;
    if not reused then
      insert into public.entity_m2_fact_versions(record_key, version_sha256, kind, publication_hash,
        canonical_id, body_id, capture_sha256, decision_sha256, office_status, effective_date, departure_date,
        review_until, claim, prior_version_sha256, replacement_version_sha256)
      values (key, claim, kind, package_hash, owner, body_id, source->>'captureSha256', review->>'decisionSha256',
        case when kind = 'office_fact' then data->>'status' end, (data->>'effectiveDate')::date,
        (data->>'departureDate')::date, (data->>'reviewUntil')::date, item->'row',
        case when corrected then current_version end, new_version);
    end if;
    insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
    select 'fact', claim, d.kind, d.id from (
      select 'entity' as kind, owner::text as id
      union all select 'entity', body_id::text
      union all select 'matter', case when kind = 'matter_candidate' then owner::text end
      union all select 'publication', package_hash
      union all select 'source_record', source->>'captureSha256'
      union all select 'source_record', data#>>'{lastPresent,captureSha256}' where kind = 'roster_departure'
      union all select 'source_record', value->>'captureSha256'
        from jsonb_array_elements(coalesce(data#>'{proclamationChain,captured}', '[]'::jsonb)) where kind = 'commission_body'
      union all select 'source_record', case when kind = 'matter_candidate' then
        concat_ws(':', item#>>'{proof,source_identity}', item#>>'{proof,source_record_id}') end
      union all select 'authority_binding', item#>>'{proof,identityKey}' where kind = 'roster_link'
      union all select 'fact', item->>'link'
      union all select 'fact', case when corrected then current_version end
      union all select 'fact', new_version
      union all select 'fact', value->>'versionSha256' from jsonb_array_elements(item#>'{row,dependencies}')
      union all select 'fact', value->>'claimSha256' from jsonb_array_elements(
        case when kind = 'matter_candidate' then item#>'{proof,participants}' else '[]'::jsonb end)
      union all select 'fact', e->>'claim' from jsonb_array_elements(entries) e
        where e#>>'{row,kind}' = 'commission_body' and e->>'owner' = body_id::text
    ) d where d.id is not null on conflict do nothing;

    if current_version is null then
      insert into public.entity_m2_fact_heads(record_key, version_sha256) values (key, claim);
    elsif corrected then
      update public.entity_m2_fact_heads h set version_sha256 = coalesce(new_version, claim)
        where h.record_key = key and h.version_sha256 = current_version;
      if not found then raise exception 'M2_CORRECTION_TARGET_CHANGED'; end if;
      -- Use the complete existing graph walk. Refuse over-budget fanout atomically.
      with dependents as materialized (
        select d.dependent_kind, d.dependent_id
        from public.entity_dependents_complete('fact', current_version) d
        where (d.dependent_kind, d.dependent_id) <> ('fact', claim)
        limit 10001
      ), enqueued as (
        insert into public.entity_reevaluation_queue(dependent_kind, dependent_id, reason, triggered_by_kind, triggered_by_id)
        select d.dependent_kind, d.dependent_id, data->>'reason', 'fact', current_version
        from dependents d on conflict do nothing returning 1
      )
      select (select count(*) from dependents), (select count(*) from enqueued) into fanout, affected;
      if fanout > 10000 or queued + affected > 10000 then raise exception 'M2_REEVALUATION_LIMIT'; end if;
      queued := queued + affected;
    end if;

    result := jsonb_set(result, array[kind], jsonb_build_object(
      'inserted', coalesce((result->kind->>'inserted')::integer, 0) + (not corrected and not reused)::integer,
      'reused', coalesce((result->kind->>'reused')::integer, 0) + reused::integer,
      'corrected', coalesce((result->kind->>'corrected')::integer, 0) + corrected::integer));
  end loop;

  insert into public.entity_publication_receipts(id, request_sha256, manifest, entities_inserted, bindings_inserted,
    bindings_reused, connections_inserted, m2_result)
  values (package_hash, request_hash, manifest, inserted_entities, inserted_bindings, reused_bindings, 0,
    jsonb_build_object('byKind', result, 'entitiesInserted', inserted_entities, 'bindingsInserted', inserted_bindings,
      'bindingsReused', reused_bindings, 'dependentsQueued', queued));
  return jsonb_set(public.get_publication_receipt(package_hash), '{replayed}', 'false');
end
$$;

-- Preserve the archived register, owner, source, and version checks of the shared
-- authority guard. Only the separately reviewed write can use the exact added alias.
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
    or (public.entity_connection_name(e.name) is distinct from public.entity_connection_name(r->>'name')
      and not coalesce(
        p->>'registerId' = 'za-parliament-members'
        and current_user = pg_get_userbyid((select proowner from pg_proc
          where oid = 'entity_publication_internal.publish_m2(jsonb)'::regprocedure))
        and current_setting('openpulse.m2_reviewed_binding', true) = (p->>'id') || ':' || (p->>'versionId')
        and e.metadata->'aliases' ? (r->>'name'), false))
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

-- M1 still inserts its receipts as service_role. An M2 receipt can be
-- inserted only under the publication function owner's effective role.
create function entity_publication_internal.guard_m2_receipt()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if new.m2_result is not null and current_user <> pg_get_userbyid((
    select proowner from pg_proc where oid = 'entity_publication_internal.publish_m2(jsonb)'::regprocedure
  )) then raise exception 'M2_RECEIPT_WRITE_FORBIDDEN'; end if;
  return new;
end
$$;

create trigger entity_m2_receipt_insert_guard before insert on public.entity_publication_receipts
  for each row when (new.m2_result is not null) execute function entity_publication_internal.guard_m2_receipt();

create function public.publish_entity_publication(p_request jsonb)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  if p_request#>>'{manifest,version}' = 'entity-publication-m2-v1' then
    return entity_publication_internal.publish_m2(p_request);
  end if;
  return entity_publication_internal.publish_entity_publication(p_request);
end
$$;

revoke all on all functions in schema entity_publication_internal from public, anon, authenticated, service_role;
grant execute on function entity_publication_internal.publish_m2(jsonb),
  entity_publication_internal.publish_entity_publication(jsonb) to service_role;
revoke all on function public.publish_entity_publication(jsonb), public.get_publication_receipt(text)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_entity_publication(jsonb), public.get_publication_receipt(text) to service_role;

commit;
