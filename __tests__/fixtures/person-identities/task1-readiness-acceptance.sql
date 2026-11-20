-- NOT RUN. Explicit scenario-write approval and a harness-verified networkless clone are required.
-- Never execute against the frozen baseline. The harness must verify its dump hash and clone isolation,
-- set openpulse.task1_readiness_authorized='isolated-readiness-compatibility',
-- set openpulse.task1_clone_database to the clone's exact database name, and set
-- openpulse.task1_frozen_dump_sha256 to the approved hash below before loading this file.
-- S1 inserts unresolved synthetic history only: no binding, binding version, accepted mention or accepted identity.
-- All changes roll back. On the first error, ON_ERROR_STOP must close the connection and roll back.
-- SQL compatibility is checked here; direct, snapshot, request and verified-evidence application paths
-- require their separate authorised reader capture. This fixture does not prove those paths passed.
-- Optional mixed mode: openpulse.task1_mixed_controls is {"y":{"canonicalId":...,"aliases":[...],
-- "connectionIds":[...]},"z":{"canonicalId":...,"aliases":[...],"connectionIds":[...]}}.
-- The future harness must publish Y/Z and their evidence through real writers before this run,
-- on a separate authorised clone. Missing accepted rows or a not-yet-stale Z is BLOCKED, never a pass.
-- No accepted Y/Z rows, source dates or acceptance timestamps are manufactured by this fixture.
begin;

do $$
begin
  if current_setting('openpulse.task1_readiness_authorized',true) is distinct from 'isolated-readiness-compatibility'
    or current_database() is distinct from current_setting('openpulse.task1_clone_database',true)
    or current_database() in ('regenerated_phase37_20261018','acceptance_adc80578dbfa486290c383d8bffecc9f')
    or current_setting('openpulse.task1_frozen_dump_sha256',true) is distinct from
      '64a7139ef414023459aa5d5da4a12c7698207d98665508ea20330219372cc0b1'
    or session_user<>'postgres'
  then raise exception 'AUTHORIZED_ISOLATED_READINESS_CLONE_REQUIRED'; end if;
  if nullif(current_setting('openpulse.task1_mixed_controls',true),'') is null and (
    (select count(*) from public.entities)<>180
    or (select count(*) from public.entities where type::text='person')<>143
    or (select count(*) from public.entity_authority_bindings)<>19
    or (select count(*) from public.entity_publication_receipts)<>2
    or (select count(*) from public.entity_publication_binding_versions)<>0
    or (select count(*) from public.entity_evidence_connections)<>179
    or (select count(*) from public.entity_discovery_observations)<>228
    or exists(select 1 from public.entity_authority_bindings where register_id='za-verified-people')
    or exists(select 1 from public.entity_register_heads where register_id='za-verified-people'))
  then raise exception 'REGENERATED_COHORT_BASELINE_REQUIRED'; end if;
end;
$$;

create temporary table task1_readiness_cohort on commit drop as
select b.identity_key,b.entity_id,n.normalized_name
from public.entity_authority_bindings b
join public.entity_register_heads h on h.register_id=b.register_id
join public.entity_register_names n on n.version_id=h.version_id and n.identity_key=b.identity_key
where b.register_id in ('za-non-parliament-institutions','za-verified-organizations');
create temporary table task1_readiness_outputs (
  state text not null,reader text not null,identity_key text not null,args jsonb not null,output jsonb not null,
  primary key(state,reader,identity_key)
) on commit drop;
create temporary table task1_readiness_original_counts on commit drop as
select (select count(*) from public.entities) entities,
  (select count(*) from public.entity_publication_receipts) receipts,
  (select count(*) from public.entity_authority_bindings) bindings,
  (select count(*) from public.entity_publication_binding_versions) binding_versions,
  (select count(*) from public.entity_evidence_connections) connections,
  (select count(*) from public.entity_discovery_observations) observations;
grant select on task1_readiness_cohort to service_role;
grant select on task1_readiness_original_counts to service_role;
grant select,insert on task1_readiness_outputs to service_role;

do $$
declare
  scenario_state text; identity record; pair record; field text; status jsonb; page jsonb; control record;
  controls jsonb:=nullif(current_setting('openpulse.task1_mixed_controls',true),'')::jsonb;
  control_id uuid; control_key text; accepted_at timestamptz; proof_observed_at timestamptz;
  control_page jsonb; baseline_revision text; diagnostic_total integer; control_evidence jsonb;
  rejected boolean; error_message text; expected_ids jsonb; actual_ids jsonb;
  orphan_key text; orphan_receipt text:=repeat('f',64);
  orphan_person uuid:='e7100000-0000-4000-8000-000000000001';
  expected_error text:='PERSON_LEGACY_RECONCILIATION_REQUIRED';
begin
  orphan_key:=public.entity_connection_pair_hash('za-verified-people','person:'||orphan_person::text);
  if (select count(*) from task1_readiness_cohort)<>19
    or (select count(distinct identity_key) from task1_readiness_cohort)<>19
    or exists(select 1 from public.entities where id=orphan_person)
    or exists(select 1 from public.entity_publication_receipts where id=orphan_receipt)
    or exists(select 1 from public.entity_authority_bindings where identity_key=orphan_key)
  then raise exception 'READINESS_SCENARIO_BASELINE_OR_IDENTIFIER_CONFLICT'; end if;

  if controls is not null then
    if jsonb_typeof(controls) is distinct from 'object' or (select count(*) from jsonb_object_keys(controls))<>2
      or not (controls ? 'y' and controls ? 'z')
      or controls#>>'{y,canonicalId}' is not distinct from controls#>>'{z,canonicalId}'
      or (select count(*) from public.readable_person_binding_versions())<>2
    then raise exception 'BLOCKED_REAL_WRITER_MIXED_CONTROLS_REQUIRED'; end if;
    for control in select key label,value specification from jsonb_each(controls) order by key loop
      control_id:=(control.specification->>'canonicalId')::uuid;
      control_key:=public.entity_connection_pair_hash('za-verified-people','person:'||control_id::text);
      select r.created_at,v.observed_at into accepted_at,proof_observed_at
        from public.readable_person_binding_versions() b
        join public.entity_publication_receipts r on r.id=b.publication_hash
        join public.entity_register_versions v on v.id=b.version_id
        where b.identity_key=control_key and b.body->>'entityId'=control_id::text
          and r.publication_revision is not null and r.manifest->>'registerId'='za-verified-people';
      if accepted_at is null or proof_observed_at is null or accepted_at<proof_observed_at
        or accepted_at>=proof_observed_at+interval '7 days'
        or control_id=orphan_person or jsonb_typeof(control.specification->'aliases') is distinct from 'array'
        or jsonb_array_length(control.specification->'aliases')<1
        or jsonb_typeof(control.specification->'connectionIds') is distinct from 'array'
        or jsonb_array_length(control.specification->'connectionIds')<1
      then raise exception 'BLOCKED_NUMBERED_ACCEPTANCE_AND_REAL_WRITER_EVIDENCE_REQUIRED: %',control.label; end if;
      if control.label='y' and proof_observed_at<=now()-interval '7 days'
        or control.label='z' and proof_observed_at>now()-interval '7 days'
      then raise exception 'BLOCKED_Y_FRESH_Z_STALE_PROOF_PRECONDITION: %',control.label; end if;
      if exists(select 1 from jsonb_array_elements_text(control.specification->'connectionIds') expected(id)
        where not exists(select 1 from public.entity_evidence_connections c where c.id=expected.id and c.identity_key=control_key))
      then raise exception 'BLOCKED_PERSISTED_CONTROL_CONNECTION_MISSING: %',control.label; end if;
    end loop;
  end if;

  foreach scenario_state in array array['S0','S1'] loop
    if scenario_state='S1' then
      execute 'reset role';
      insert into public.entities(id,name,slug,type,metadata,active)
        values(orphan_person,'Readiness Synthetic Unreviewed Person','task1-readiness-unreviewed','person',
          jsonb_build_object('syntheticTask','phase37-task1-readiness','reviewed',false),true);
      insert into public.entity_publication_receipts
        (id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted,publication_revision)
        values(orphan_receipt,repeat('d',64),jsonb_build_object('version','synthetic-unreconciled-person-history-v1',
          'registerId','za-verified-people','identities',jsonb_build_array(orphan_key)),0,0,0,0,null);
    end if;
    execute 'set local role service_role';
    status:=public.person_publication_readiness();
    if scenario_state='S0' then baseline_revision:=status->>'revision'; end if;
    diagnostic_total:=(case when controls is null then 0 else 1 end)+(case when scenario_state='S0' then 0 else 1 end);
    if status->>'state' is distinct from (case when controls is null then 'absent' else 'ready' end)
      or status->>'revision' is distinct from baseline_revision or status->'reason' is distinct from 'null'::jsonb
      or controls is null and baseline_revision is not null or controls is not null and baseline_revision is null
      or controls is not null and (status->>'acceptedCount')::integer is distinct from 2
      or coalesce((status->>'diagnosticCount')::integer,0)<>diagnostic_total
      or jsonb_array_length(coalesce(status->'diagnostics','[]'::jsonb))<>diagnostic_total
      or coalesce(status->'nextDiagnosticCursor','null'::jsonb)<>'null'::jsonb
    then raise exception 'PERSON_READINESS_STATUS_MISMATCH: %: %',scenario_state,status; end if;
    if scenario_state='S1' and not exists(select 1 from jsonb_array_elements(status->'diagnostics') d
      where d->>'identityKey'=orphan_key and d->>'canonicalId'=orphan_person::text
        and d->>'reason'='PERSON_LEGACY_RECONCILIATION_REQUIRED')
    then raise exception 'LEGACY_DIAGNOSTIC_MUST_IDENTIFY_ONLY_X'; end if;
    page:=public.list_readable_person_identities(null,100,null);
    if page->>'version' is distinct from 'person-publication-page-v1'
      or page->>'revision' is distinct from baseline_revision or page->'nextCursor' is distinct from 'null'::jsonb
      or jsonb_array_length(page->'rows')<>(case when controls is null then 0 else 2 end)
      or page->'readiness' is distinct from status
      or (select count(*) from jsonb_object_keys(page))<>5
      or controls is null and (exists(select 1 from public.readable_person_binding_versions())
        or exists(select 1 from public.readable_person_name_surfaces()))
    then raise exception 'UNAVAILABLE_PERSON_POPULATION_MUST_BE_EMPTY: %',scenario_state; end if;
    insert into task1_readiness_outputs values(scenario_state,'person_readiness','', '{}'::jsonb,status),
      (scenario_state,'readable_person_page','',jsonb_build_object('after',null,'limit',100,'revision',null),page);
    if controls is not null then
      for control in select key label,value specification from jsonb_each(controls) order by key loop
        control_id:=(control.specification->>'canonicalId')::uuid;
        control_key:=public.entity_connection_pair_hash('za-verified-people','person:'||control_id::text);
        control_page:=public.list_readable_person_identities(null,100,baseline_revision,control_key);
        if jsonb_array_length(control_page->'rows')<>1
          or control_page#>>'{rows,0,record_id}' is distinct from control_id::text
          or control_page#>>'{rows,0,owner,id}' is distinct from control_id::text
          or control_page#>>'{rows,0,identity_key}' is distinct from control_key
          or control_page#>>'{rows,0,accepted_at}' is null
          or (control_page#>>'{rows,0,accepted_at}')::timestamptz is distinct from (
            select r.created_at from public.readable_person_binding_versions() b
            join public.entity_publication_receipts r on r.id=b.publication_hash
            where b.identity_key=control_key and b.body->>'entityId'=control_id::text)
          or control_page->>'revision' is distinct from baseline_revision
        then raise exception 'ACCEPTED_CONTROL_MUST_REMAIN_ENUMERABLE: %: %',scenario_state,control.label; end if;
        if control.label='z' and not exists(select 1 from jsonb_array_elements(status->'diagnostics') d
          where d->>'identityKey'=control_key and d->>'canonicalId'=control_id::text
            and d->>'reason'='PERSON_IDENTITY_PROOF_STALE')
          or control.label='y' and exists(select 1 from jsonb_array_elements(coalesce(status->'diagnostics','[]'::jsonb)) d
            where d->>'identityKey'=control_key)
        then raise exception 'DIAGNOSTIC_MUST_NAME_ONLY_AFFECTED_IDENTITY: %: %',scenario_state,control.label; end if;
        if (select count(*) from public.find_entity_register_names(array[]::text[],control_key))<>1
          or exists(select 1 from jsonb_array_elements_text(control.specification->'aliases') alias(name)
            where not exists(select 1 from public.find_entity_register_names(array[public.entity_connection_name(alias.name)],null) r
              where r.identity_key=control_key and r.record_id=control_id::text))
        then raise exception 'ACCEPTED_CONTROL_NAMES_OR_ALIASES_MISSING: %: %',scenario_state,control.label; end if;
        select coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb) into control_evidence
          from public.lookup_entity_evidence(array[control_key],50,null) with ordinality r;
        if control.label='y' and jsonb_array_length(control_evidence)=0
          or control.label='y' and exists(select 1 from jsonb_array_elements_text(control.specification->'connectionIds') expected(id)
            where not exists(select 1 from jsonb_array_elements(control_evidence) r where r->>'id'=expected.id))
          or control.label='z' and control_evidence<>'[]'::jsonb
        then raise exception 'PERSON_EVIDENCE_FRESHNESS_BOUNDARY_CHANGED: %: %',scenario_state,control.label; end if;
        insert into task1_readiness_outputs values(scenario_state,'person_targeted_page',control_key,
          jsonb_build_object('identityKey',control_key,'expectedControl',control.label),control_page),
          (scenario_state,'person_direct_sql_evidence',control_key,jsonb_build_object('identityKey',control_key),control_evidence);
        insert into task1_readiness_outputs values(scenario_state,'person_query_context_v2',control_key,
          jsonb_build_object('entityId',control_id),public.load_entity_query_context_v2(array[]::text[],array[]::text[],
            array[]::text[],array[control_id::text]));
      end loop;
    end if;
    if scenario_state='S1' then
      control_page:=public.list_readable_person_identities(null,100,baseline_revision,orphan_key);
      if control_page->'rows' is distinct from '[]'::jsonb
        or exists(select 1 from public.readable_person_binding_versions() b where b.identity_key=orphan_key)
        or exists(select 1 from public.readable_person_name_surfaces() s where s.identity_key=orphan_key)
        or jsonb_array_length(public.find_person_entity_register_names_result(array['readiness synthetic unreviewed person'],orphan_key)->'rows')<>0
        or jsonb_array_length(public.search_person_entity_directory_result(array['readiness','synthetic','unreviewed','person'])->'rows')<>0
        or jsonb_array_length(public.lookup_person_entity_evidence_result(array[orphan_key],50,null)->'rows')<>0
      then raise exception 'UNREVIEWED_X_MUST_NOT_ENTER_ACCEPTED_READS'; end if;
      control_page:=public.search_person_entity_directory_result(array['readiness','synthetic','unreviewed','person']);
      if control_page#>>'{diagnostic,sqlstate}' is distinct from 'P0001'
        or position(orphan_key in coalesce(control_page#>>'{diagnostic,message}',''))=0
      then raise exception 'UNREVIEWED_X_DIRECTORY_DIAGNOSTIC_MUST_REACH_CALLER'; end if;
      insert into task1_readiness_outputs values(scenario_state,'unreviewed_targeted_page',orphan_key,
        jsonb_build_object('identityKey',orphan_key,'canonicalId',orphan_person),control_page);
    end if;
    insert into task1_readiness_outputs values(scenario_state,'original_persisted_rows','',
      jsonb_build_object('excludedSyntheticPerson',orphan_person,'excludedSyntheticReceipt',orphan_receipt),
      jsonb_build_object(
        'entities',(select jsonb_agg(to_jsonb(r) order by r.id) from public.entities r where r.id<>orphan_person),
        'receipts',(select jsonb_agg(to_jsonb(r) order by r.id) from public.entity_publication_receipts r where r.id<>orphan_receipt),
        'bindings',(select jsonb_agg(to_jsonb(r) order by r.identity_key) from public.entity_authority_bindings r),
        'bindingVersions',coalesce((select jsonb_agg(to_jsonb(r) order by r.publication_hash,r.identity_key)
          from public.entity_publication_binding_versions r),'[]'::jsonb),
        'heads',(select jsonb_agg(to_jsonb(r) order by r.register_id) from public.entity_register_heads r),
        'registerVersions',(select jsonb_agg(to_jsonb(r) order by r.id) from public.entity_register_versions r),
        'names',(select jsonb_agg(to_jsonb(r) order by r.version_id,r.identity_key) from public.entity_register_names r),
        'connections',(select jsonb_agg(to_jsonb(r) order by r.id) from public.entity_evidence_connections r),
        'observations',(select jsonb_agg(to_jsonb(r) order by r.id) from public.entity_discovery_observations r),
        'articles',(select jsonb_agg(to_jsonb(r) order by r.id) from public.articles r),
        'pmg',(select jsonb_agg(to_jsonb(r) order by r.id) from public.pmg_content r),
        'documents',(select jsonb_agg(to_jsonb(r) order by r.id) from public.knowledge_chunks r)));

    -- Ordinality records delivered row order; it is capture metadata, not a reader-output field.
    for identity in select * from task1_readiness_cohort order by identity_key loop
      insert into task1_readiness_outputs
      select scenario_state,'canonical_lookup',identity.identity_key,
        jsonb_build_object('identityKey',identity.identity_key,'name',identity.normalized_name),
        coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb)
        from public.find_entity_canonical_identities(identity.identity_key,identity.normalized_name) with ordinality r;
      insert into task1_readiness_outputs
      select scenario_state,'key_register_lookup',identity.identity_key,
        jsonb_build_object('names',jsonb_build_array(),'identity',identity.identity_key),
        coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb)
        from public.find_entity_register_names(array[]::text[],identity.identity_key) with ordinality r;
      insert into task1_readiness_outputs
      select scenario_state,'surface_register_lookup',identity.identity_key,
        jsonb_build_object('names',jsonb_build_array(identity.normalized_name),'identity',null),
        coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb)
        from public.find_entity_register_names(array[identity.normalized_name],null) with ordinality r;
      insert into task1_readiness_outputs
      select scenario_state,'directory_lookup',identity.identity_key,
        jsonb_build_object('words',to_jsonb(string_to_array(identity.normalized_name,' '))),
        coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb)
        from public.search_entity_directory(string_to_array(identity.normalized_name,' ')) with ordinality r;
      insert into task1_readiness_outputs
      select scenario_state,'direct_sql_evidence',identity.identity_key,
        jsonb_build_object('identityKeys',jsonb_build_array(identity.identity_key),'limit',50,'cursor',null),
        coalesce(jsonb_agg(to_jsonb(r)-'ordinality' order by r.ordinality),'[]'::jsonb)
        from public.lookup_entity_evidence(array[identity.identity_key],50,null) with ordinality r;
      insert into task1_readiness_outputs values(scenario_state,'query_context_v2',identity.identity_key,
        jsonb_build_object('names',jsonb_build_array(identity.normalized_name),
          'words',to_jsonb(string_to_array(identity.normalized_name,' ')),
          'archiveVersions',jsonb_build_array(),'entityIds',jsonb_build_array(identity.entity_id::text)),
        public.load_entity_query_context_v2(array[identity.normalized_name],
          string_to_array(identity.normalized_name,' '),array[]::text[],array[identity.entity_id::text]));
    end loop;

    -- Positive identity reads must contain every original owner in both states.
    if exists(select 1 from task1_readiness_outputs o join task1_readiness_cohort c using(identity_key)
      where o.state=scenario_state and (
        o.reader='canonical_lookup' and (jsonb_array_length(o.output)<>1 or o.output#>>'{0,id}'<>c.entity_id::text)
        or o.reader='key_register_lookup' and (jsonb_array_length(o.output)<>1 or o.output#>>'{0,identity_key}'<>c.identity_key)
        or o.reader in ('surface_register_lookup','directory_lookup') and not exists(
          select 1 from jsonb_array_elements(o.output) r where r->>'identity_key'=c.identity_key)))
    then raise exception 'EXISTING_COHORT_IDENTITY_READ_MISSING: %',scenario_state; end if;

    if scenario_state='S1' then
      rejected:=false;
      begin
        perform public.person_publication_revision();
      exception when sqlstate 'P0001' then
        get stacked diagnostics error_message=MESSAGE_TEXT;
        if error_message<>expected_error then raise; end if;
        rejected:=true;
      end;
      if not rejected then raise exception 'STRICT_REVISION_MUST_REJECT_UNRECONCILED_HISTORY'; end if;
      rejected:=false;
      begin
        perform public.list_published_person_identities(null,100,null);
      exception when sqlstate 'P0001' then
        get stacked diagnostics error_message=MESSAGE_TEXT;
        if error_message<>expected_error then raise; end if;
        rejected:=true;
      end;
      if not rejected then raise exception 'STRICT_PERSON_ENUMERATION_MUST_REJECT_UNRECONCILED_HISTORY'; end if;
      insert into task1_readiness_outputs values(scenario_state,'strict_revision_rejection','', '{}'::jsonb,
        jsonb_build_object('sqlstate','P0001','message',expected_error)),
        (scenario_state,'strict_enumeration_rejection','', '{}'::jsonb,jsonb_build_object('sqlstate','P0001','message',expected_error));
    end if;
  end loop;

  if (select output::text from task1_readiness_outputs where state='S0' and reader='original_persisted_rows')
    is distinct from (select output::text from task1_readiness_outputs where state='S1' and reader='original_persisted_rows')
  then raise exception 'ORIGINAL_PERSISTED_ROWS_CHANGED_BY_INTERRUPTING_HISTORY'; end if;

  -- Each comparison retains raw outputs. The only expected context difference is reported separately.
  for pair in select a.reader,a.identity_key,a.output before_output,b.output after_output
    from task1_readiness_outputs a join task1_readiness_outputs b using(reader,identity_key)
    where a.state='S0' and b.state='S1' and a.identity_key<>'' order by a.reader,a.identity_key loop
    if pair.reader in ('query_context_v2','person_query_context_v2','person_targeted_page') then
      if (select jsonb_agg(key order by key) from jsonb_object_keys(pair.before_output) fields(key))
        is distinct from (select jsonb_agg(key order by key) from jsonb_object_keys(pair.after_output) fields(key))
      then raise exception 'QUERY_CONTEXT_FIELD_SET_CHANGED'; end if;
      for field in select jsonb_object_keys(pair.before_output) loop
        if field in ('personReadiness','readiness') then
          if pair.reader='query_context_v2' and field='personReadiness' then
            if pair.before_output->field is distinct from pair.after_output->field
              or pair.before_output#>>'{personReadiness,state}' is distinct from 'not_requested'
            then raise exception 'NON_PERSON_CONTEXT_READINESS_CHANGED'; end if;
          elsif pair.before_output->field is distinct from
              (select output from task1_readiness_outputs where state='S0' and reader='person_readiness')
            or pair.after_output->field is distinct from
              (select output from task1_readiness_outputs where state='S1' and reader='person_readiness')
          then raise exception 'QUERY_CONTEXT_READINESS_DIFFERENCE_UNEXPECTED'; end if;
        elsif (pair.before_output->field)::text is distinct from (pair.after_output->field)::text then
          raise exception 'NON_PERSON_QUERY_CONTEXT_CHANGED: %: %',pair.identity_key,field;
        end if;
      end loop;
      if pair.reader='person_targeted_page' and not (pair.before_output ? 'readiness')
        or pair.reader<>'person_targeted_page' and not (pair.before_output ? 'personReadiness')
      then raise exception 'QUERY_CONTEXT_PERSON_READINESS_MISSING'; end if;
    elsif pair.before_output::text is distinct from pair.after_output::text then
      raise exception 'NON_PERSON_READER_CHANGED: %: %',pair.reader,pair.identity_key;
    end if;
  end loop;

  expected_ids:=jsonb_build_array(
    '295c839c0f7c4a4d16aead9f9a3320002ce279373e0312dced3ec8159d8af9cd',
    '94ce4bc8693171c937e5a44710e0fbdd9a763616aa8863880fea364867c759b4',
    'eb5ee26327b52e0077831f754335b3f076960f31f8f5163dedaa8f6b3cb17266',
    'ff0d91c80b469efdf184194514377160aa01f756f923f658b56abfcd84b668fe');
  foreach scenario_state in array array['S0','S1'] loop
    select jsonb_agg(r->>'id' order by r->>'id') into actual_ids
      from task1_readiness_outputs o cross join lateral jsonb_array_elements(o.output) r
      where o.state=scenario_state and o.reader='direct_sql_evidence'
        and o.identity_key='b4291cded72ab726f545254c1a7530be6a4dcd3b2eee93197406df5953e4dd28';
    if actual_ids is distinct from expected_ids or exists(
      select 1 from task1_readiness_outputs o cross join lateral jsonb_array_elements(o.output) r
      where o.state=scenario_state and o.reader='direct_sql_evidence'
        and o.identity_key='b4291cded72ab726f545254c1a7530be6a4dcd3b2eee93197406df5953e4dd28'
        and (split_part(r#>>'{body,sourceRecordId}',':',1) is distinct from '07f5f943-df64-4594-994d-d9e58861fdab'
          or r#>>'{body,sourceSha256}' is distinct from 'c04c1a0a3d5387a3335184d572b9bee955c7b933ed1887a6d5c8af259281055f'))
    then raise exception 'EFF_FOUR_ORIGINAL_CONNECTIONS_CHANGED: %',scenario_state; end if;
  end loop;
  execute 'reset role';
  if (select count(*) from public.entities)<>(select entities+1 from task1_readiness_original_counts)
    or (select count(*) from public.entity_publication_receipts)<>(select receipts+1 from task1_readiness_original_counts)
    or (select count(*) from public.entity_authority_bindings)<>(select bindings from task1_readiness_original_counts)
    or (select count(*) from public.entity_publication_binding_versions)<>(select binding_versions from task1_readiness_original_counts)
    or (select count(*) from public.entity_evidence_connections)<>(select connections from task1_readiness_original_counts)
    or (select count(*) from public.entity_discovery_observations)<>(select observations from task1_readiness_original_counts)
  then raise exception 'SYNTHETIC_READINESS_STATE_WROTE_UNEXPECTED_RECORDS'; end if;
end;
$$;

-- Persist this result outside the repository when authorised. Status changes remain visible in raw outputs.
select state,reader,identity_key,args,output,
  encode(sha256(convert_to(output::text,'UTF8')),'hex') output_sha256
from task1_readiness_outputs order by reader,identity_key,state;
rollback;

-- Positive baseline-mode post-rollback checks: 180 / 2 / 19 / 0 / 179, no synthetic X row or receipt.
-- Mixed mode must match its separately frozen real-writer setup counts, not the 180-row reference directly.
begin read only;
select current_database() development_database,
  case when nullif(current_setting('openpulse.task1_mixed_controls',true),'') is null then 'baseline' else 'mixed' end scenario_mode,
  (select count(*) from public.entities) canonical_records,
  (select count(*) from public.entity_publication_receipts) receipts,
  (select count(*) from public.entity_authority_bindings) bindings,
  (select count(*) from public.entity_publication_binding_versions) binding_versions,
  (select count(*) from public.entity_evidence_connections) connections,
  not exists(select 1 from public.entities where id='e7100000-0000-4000-8000-000000000001') synthetic_person_absent,
  not exists(select 1 from public.entity_publication_receipts where id=repeat('f',64)) synthetic_receipt_absent;
rollback;

-- Global-head controls are separate future authorised scenarios on the prepared mixed clone, each rolled back.
-- G1: remove only the synthetic person head; expected person_read_head_revision() P0001
-- PERSON_PUBLICATION_HEAD_MISSING, readiness unreconciled/null revision, no accepted person rows.
-- G2: set only that head's publication_revision to null; expected P0001 PERSON_PUBLICATION_HEAD_MISMATCH
-- (not PERSON_LEGACY_RECONCILIATION_REQUIRED), readiness unreconciled/null revision, no accepted person rows.
-- For each, recapture all cohort SQL and application readers: original rows/values and EFF IDs must match;
-- retain the raw changed readiness field separately. Restore the exact head and compare it before continuing.
-- Never seed or rewrite accepted bindings, receipts, source dates or retained evidence to produce these states.
-- Near/unexpected error controls require separate approval to temporarily fault the real
-- person_read_head_revision() dependency on a clone: P0001/PERSON_PUBLICATION_HEAD_MISMATCH_NEAR,
-- XX000/PERSON_PUBLICATION_HEAD_MISMATCH, and P0001/UNEXPECTED_STORAGE_FAILURE.
-- person_publication_readiness() must propagate each exact SQLSTATE/message without returning a readiness value.
-- Capture original pg_get_functiondef/ACL, roll back each fault, and verify exact restoration; do not mirror
-- the classifier in a temporary function. No such function replacement or fault invocation has run here.
