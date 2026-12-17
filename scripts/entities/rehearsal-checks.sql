-- Post-migration checks on openpulse_rehearsal (milestone 1, Tasks 2-4). Everything runs in
-- one transaction that is rolled back at the end, so the checks leave no rows behind.
-- Any failed assertion raises CHECK_FAIL and stops the script.
begin;
set local statement_timeout = '300s';

-- BEGIN M45 checks. Keep earlier milestone checks usable on pre-M4 snapshots.
do $$
declare
  obj record; actor text; allowed boolean; fn record;
  timer oid; writer oid; writes oid[]; tables_seen int:=0;
begin
  if current_database()<>'openpulse_rehearsal' and
    current_setting('openpulse.check_m45',true) is distinct from 'on' then return; end if;
  timer:='public.m4_admit(jsonb,boolean)'::regprocedure;
  writer:='openpulse_m5_backfill'::regrole;
  writes:=array['public.m5_stage(jsonb)'::regprocedure::oid,'public.m5_recheck(text,jsonb)'::regprocedure::oid,
    'public.m5_sample(text,jsonb)'::regprocedure::oid];
  if exists(select from pg_roles where rolname in ('openpulse_m4_admission','openpulse_m5_backfill')
    and (rolcanlogin or rolinherit or rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls))
    then raise exception 'CHECK_FAIL M45 role attributes'; end if;
  for obj in
    select c.oid,c.relname,c.relkind,c.relrowsecurity,n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where (n.nspname='public' and c.relname ~ '^entity_m[45]_'
      or n.nspname='entity_publication_internal' and c.relname ~ '^m[45]_') and c.relkind in ('r','p','v','m')
  loop
    if obj.relkind in ('r','p') then
      tables_seen:=tables_seen+1;
      if not obj.relrowsecurity then raise exception 'CHECK_FAIL M45 RLS %',obj.relname; end if;
    end if;
    foreach actor in array array['anon','authenticated','service_role','openpulse_m4_admission',
        'openpulse_m5_backfill','openpulse_discovery_worker'] loop
      allowed:=actor='service_role' and obj.nspname='public' and obj.relname=any(array[
        'entity_m4_queue','entity_m4_decisions','entity_m4_retired','entity_m4_changes','entity_m4_groups',
        'entity_m4_seen','entity_m4_unmatched','entity_m4_overflow','entity_m4_shortlist_rejections',
        'entity_m4_current','entity_m4_effective_owners']);
      if has_table_privilege(actor,obj.oid,'select') is distinct from allowed
        or has_table_privilege(actor,obj.oid,'insert,update,delete,truncate,references,trigger,maintain')
        or has_any_column_privilege(actor,obj.oid,'insert,update,references')
        or (not allowed and has_any_column_privilege(actor,obj.oid,'select'))
        then raise exception 'CHECK_FAIL M45 relation grant % %',actor,obj.relname; end if;
    end loop;
  end loop;
  if tables_seen<>17 then raise exception 'CHECK_FAIL M45 table count %',tables_seen; end if;
  for fn in
    select p.oid,p.proname,p.proacl,p.proowner,n.nspname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','entity_publication_internal') and p.proname ~ '^m[45]_'
  loop
    foreach actor in array array['anon','authenticated','service_role','openpulse_m4_admission',
        'openpulse_m5_backfill','openpulse_discovery_worker'] loop
      allowed:=case when fn.oid=timer then actor='openpulse_m4_admission'
        when fn.oid=any(writes) then actor='openpulse_m5_backfill'
        else fn.nspname='public' and actor='service_role' end;
      if has_function_privilege(actor,fn.oid,'execute') is distinct from allowed
        then raise exception 'CHECK_FAIL M45 function grant % %',actor,fn.proname; end if;
    end loop;
    if fn.oid=any(writes) and exists(select from aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) a
        where a.grantee not in (fn.proowner,writer) or a.grantee=writer and a.is_grantable)
      then raise exception 'CHECK_FAIL M5 unexpected executor'; end if;
  end loop;
  if exists(select from pg_proc p where p.proname ~ '^m3_' and p.pronamespace in
      ('public'::regnamespace,'entity_publication_internal'::regnamespace)
      and has_function_privilege('openpulse_m4_admission',p.oid,'execute'))
    then raise exception 'CHECK_FAIL M4 discovery access'; end if;
  begin
    perform public.m4_admit(null::jsonb,false);
    raise exception 'CHECK_FAIL M4 scheduled false accepted';
  exception when raise_exception then
    if sqlerrm<>'M4_TIMER_ONLY' then raise; end if;
  end;
  raise notice 'M45 rehearsal checks passed';
end $$;
-- END M45 checks

-- Milestone 2 catalogs. Only the owner can pin evidence and append revocations.
-- The service role publishes through the RPC and can read committed versions.
do $$
declare
  t regclass;
  f record;
begin
  foreach t in array array['public.entity_m2_publication_approvals'::regclass,
    'public.entity_m2_publication_revocations'::regclass, 'public.entity_m2_fact_versions'::regclass,
    'public.entity_m2_fact_heads'::regclass]
  loop
    if not (select relrowsecurity from pg_catalog.pg_class where oid = t)
      or has_table_privilege('anon', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_table_privilege('authenticated', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_table_privilege('service_role', t, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_table_privilege('service_role', t, 'SELECT') is distinct from
        (t in ('public.entity_m2_fact_versions'::regclass, 'public.entity_m2_fact_heads'::regclass))
      then raise exception 'CHECK_FAIL M2 relation access %', t; end if;
  end loop;
  if has_schema_privilege('anon', 'entity_publication_internal', 'USAGE,CREATE')
    or has_schema_privilege('authenticated', 'entity_publication_internal', 'USAGE,CREATE')
    or has_schema_privilege('service_role', 'entity_publication_internal', 'CREATE')
    or not has_schema_privilege('service_role', 'entity_publication_internal', 'USAGE')
    then raise exception 'CHECK_FAIL M2 internal schema access'; end if;
  for f in select
    to_regprocedure(signature) as fn, executable, definer, search_path
    from (values
      ('public.publish_entity_publication(jsonb)', true, false, 'pg_catalog, public'),
      ('public.get_publication_receipt(text)', true, false, 'pg_catalog, public'),
      ('entity_publication_internal.publish_entity_publication(jsonb)', true, false, 'pg_catalog, public'),
      ('entity_publication_internal.publish_m2(jsonb)', true, true, 'pg_catalog, pg_temp'),
      ('entity_publication_internal.m2_census()', false, false, 'pg_catalog'),
      ('entity_publication_internal.hash_json(jsonb)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_record_key(jsonb,text,uuid,text)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_capture(jsonb,jsonb,text,text[],timestamp with time zone,boolean)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_owner(jsonb,jsonb,text,text,boolean,jsonb,text)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_candidate(text,text)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_given_candidate(text,text)', false, false, 'pg_catalog'),
      ('entity_publication_internal.m2_held_source(jsonb)', false, false, 'pg_catalog'),
      ('entity_publication_internal.guard_m2_receipt()', false, false, 'pg_catalog')
    ) expected(signature, executable, definer, search_path)
  loop
    if f.fn is null or has_function_privilege('anon', f.fn, 'EXECUTE')
      or has_function_privilege('authenticated', f.fn, 'EXECUTE')
      or has_function_privilege('service_role', f.fn, 'EXECUTE') is distinct from f.executable
      or not exists(select 1 from pg_catalog.pg_proc where oid = f.fn and prosecdef = f.definer
        and proconfig = array['search_path=' || f.search_path])
      then raise exception 'CHECK_FAIL M2 function access or search path %', f.fn; end if;
  end loop;
  raise notice 'milestone 2 publication catalogs passed';
end;
$$;

do $$
declare
  m1 uuid; m2 uuid; m3 uuid; person uuid; conn text; src text; n int; expected int; r jsonb; anchor jsonb;
  accepted_receipts bigint; accepted_identities bigint; latest_revision bigint;
begin
  -- Matter anchors must cite a held source row whose text matches the hash (20261107110000),
  -- so the checks anchor on a real knowledge chunk, hashed exactly as store_matter checks it.
  select k.id::text into src from public.knowledge_chunks k where k.content <> '' order by k.id limit 1;
  if src is null then raise exception 'CHECK_FAIL no knowledge chunk to anchor the matter checks on'; end if;
  anchor := jsonb_build_object('issuing_authority', 'rehearsal-check', 'jurisdiction', 'national',
    'record_type', 'tender', 'reference', 'RFQ 12/2025', 'source_identity', 'knowledge_chunks',
    'source_record_id', src,
    'source_sha256', encode(sha256(convert_to(public.entity_held_source_text('knowledge_chunks', src), 'UTF8')), 'hex'));

  -- Task 2: the person publication functions exist and answer read-only.
  if to_regprocedure('public.publish_person_identities(jsonb)') is null then raise exception 'CHECK_FAIL task1 functions missing'; end if;
  -- The readiness reader must answer with the state the database implies, not just any state.
  -- With accepted person publications (numbered za-verified-people receipts) it must be ready,
  -- at the latest revision, with no identity or register diagnostics, accepting every
  -- identity those receipts carry. With none, nothing is published and the state is absent.
  r := public.person_publication_readiness(null, 5);
  if r is null or jsonb_typeof(r) <> 'object' then
    raise exception 'CHECK_FAIL task2 readiness returned no object: %', left(coalesce(r::text, 'null'), 200);
  end if;
  select count(*), max(x.publication_revision) into accepted_receipts, latest_revision
    from public.entity_publication_receipts x
    where x.manifest->>'registerId' = 'za-verified-people' and x.publication_revision is not null;
  select count(distinct v.identity_key) into accepted_identities
    from public.entity_publication_binding_versions v
    join public.entity_publication_receipts x on x.id = v.publication_hash
    where x.manifest->>'registerId' = 'za-verified-people' and x.publication_revision is not null;
  -- An identity proof becomes stale 7 days after its register observation. Production refreshes
  -- them; a rehearsal copy is a snapshot nobody refreshes, so its proofs age into staleness
  -- without any migration fault. Only the rehearsal runner sets openpulse.check_target, and only
  -- there are diagnostics tolerated, and only when every one is time-based staleness: no legacy
  -- or invalid identity and no register diagnostic. Production stays strict.
  if coalesce((r->>'diagnosticCount')::bigint, -1) <> 0 or coalesce((r->>'registerDiagnosticCount')::bigint, -1) <> 0 then
    if current_setting('openpulse.check_target', true) is not distinct from 'rehearsal'
      and coalesce((r->>'registerDiagnosticCount')::bigint, -1) = 0
      and not exists (select 1 from public.person_read_identity_states() s where s.read_state not in ('ready', 'stale')) then
      raise notice 'task2 readiness: % identity proofs older than 7 days on the rehearsal snapshot; tolerated on rehearsal only',
        (r->>'diagnosticCount');
    else
      raise exception 'CHECK_FAIL task2 readiness has diagnostics: %', left(r::text, 300);
    end if;
  end if;
  if accepted_receipts = 0 then
    if r->>'state' is distinct from 'absent' then
      raise exception 'CHECK_FAIL task2 readiness state % with no accepted publication, expected absent', coalesce(r->>'state', 'null');
    end if;
  elsif r->>'state' is distinct from 'ready' or r->>'revision' is distinct from latest_revision::text
    or (r->>'acceptedCount')::bigint is distinct from accepted_identities then
    raise exception 'CHECK_FAIL task2 readiness %, expected ready at revision % accepting % identities from % receipts',
      left(r::text, 300), latest_revision, accepted_identities, accepted_receipts;
  end if;
  raise notice 'task2 readiness: %', left(r::text, 300);

  -- Task 4: the backfill left no link without dependency rows.
  select count(*) into n from public.entity_links_missing_dependencies;
  if n <> 0 then raise exception 'CHECK_FAIL % links without dependency rows', n; end if;
  select count(*) into n from public.entity_dependencies;
  raise notice 'task4 dependency rows after backfill: %', n;

  -- Task 3: an anchor belongs to one matter; another authority's identical number is separate.
  m1 := public.store_matter(jsonb_build_object('name', 'Rehearsal check matter', 'anchors', jsonb_build_array(anchor)));
  begin
    m2 := public.store_matter(jsonb_build_object('name', 'Rehearsal second matter',
      'anchors', jsonb_build_array(anchor || jsonb_build_object('reference', 'rfq-12-2025'))));
    raise exception 'CHECK_FAIL owned anchor was accepted';
  exception when others then
    if sqlerrm <> 'MATTER_ANCHOR_OWNED' then raise; end if;
  end;
  m3 := public.store_matter(jsonb_build_object('name', 'Rehearsal other authority',
    'anchors', jsonb_build_array(anchor || jsonb_build_object('issuing_authority', 'rehearsal-check-other'))));
  if m3 = m1 then raise exception 'CHECK_FAIL cross-authority matter merged'; end if;
  if public.store_matter(jsonb_build_object('matter_id', m1, 'anchors', jsonb_build_array(anchor))) <> m1 then
    raise exception 'CHECK_FAIL replay returned another matter'; end if;
  raise notice 'task3 matters: owned anchor refused, cross-authority separate, replay stable';

  -- Review fixes: an anchor whose hash does not match its source is refused, and every
  -- anchor records its source and matter dependency rows.
  begin
    perform public.store_matter(jsonb_build_object('name', 'Rehearsal bad anchor hash',
      'anchors', jsonb_build_array(anchor || jsonb_build_object('reference', 'RFQ 99/2025', 'source_sha256', repeat('b', 64)))));
    raise exception 'CHECK_FAIL wrong anchor hash was accepted';
  exception when others then
    if sqlerrm <> 'MATTER_ANCHOR_SOURCE_MISMATCH' then raise; end if;
  end;
  select count(*) into n from public.entity_dependencies d
    where (d.dependent_kind = 'matter_anchor'
        and d.dependent_id = public.entity_matter_anchor_key(m1, 'rehearsal-check', 'national', 'tender', 'RFQ-12-2025')
        and d.depends_on_kind = 'source_record' and d.depends_on_id = public.entity_source_record_key('knowledge_chunks', src))
      or (d.dependent_kind = 'matter' and d.dependent_id = m1::text and d.depends_on_kind = 'matter_anchor'
        and d.depends_on_id = public.entity_matter_anchor_key(m1, 'rehearsal-check', 'national', 'tender', 'RFQ-12-2025'));
  if n <> 2 then raise exception 'CHECK_FAIL anchor has % dependency rows, expected 2', n; end if;
  select count(*) into n from public.entity_links_missing_dependencies;
  if n <> 0 then raise exception 'CHECK_FAIL % links without dependency rows after the matter checks', n; end if;
  raise notice 'matter guards: wrong anchor hash refused, anchor dependencies 2, gap view empty';

  -- Task 3 + 4: a participant on a real person and a real held article records three
  -- dependency rows; a wrong hash is refused (store_matter checks hash and span).
  select id into person from public.entities where type = 'person' order by id limit 1;
  select a.id::text into conn from public.articles a
    where a.platform = 'rss' and char_length(coalesce(a.content, '')) > 20 order by a.id limit 1;
  if person is not null and conn is not null then
    begin
      perform public.store_matter(jsonb_build_object('matter_id', m1, 'anchors', jsonb_build_array(anchor),
        'participants', jsonb_build_array(jsonb_build_object('entity_id', person, 'role', 'witness', 'level', 'confirmed',
          'source_identity', 'articles', 'source_record_id', conn, 'source_sha256', repeat('b', 64),
          'span_start', 0, 'span_end', 10))));
      raise exception 'CHECK_FAIL wrong participant hash was accepted';
    exception when others then
      if sqlerrm <> 'MATTER_PARTICIPANT_SOURCE_MISMATCH' then raise; end if;
    end;
    perform public.store_matter(jsonb_build_object('matter_id', m1, 'anchors', jsonb_build_array(anchor),
      'participants', jsonb_build_array(jsonb_build_object('entity_id', person, 'role', 'witness', 'level', 'confirmed',
        'source_identity', 'articles', 'source_record_id', conn,
        'source_sha256', encode(sha256(convert_to(public.entity_held_source_text('articles', conn), 'UTF8')), 'hex'),
        'span_start', 0, 'span_end', 10))));
    select count(*) into n from public.entity_dependencies where dependent_kind = 'matter_participant'
      and dependent_id = public.entity_matter_participant_key(m1, person, 'witness', conn);
    if n <> 3 then raise exception 'CHECK_FAIL participant has % dependency rows, expected 3', n; end if;
    raise notice 'task4 participant dependencies: 3; wrong hash refused';
  else
    raise notice 'task4 participant check skipped: no person or rss article on rehearsal';
  end if;
  conn := null;

  -- Fixes: every binding version has its publication dependency, and every connection
  -- has the shared source key.
  select count(*) into n from public.entity_publication_binding_versions v where not exists (
    select 1 from public.entity_dependencies d where d.dependent_kind = 'authority_binding'
      and d.dependent_id = v.identity_key and d.depends_on_kind = 'publication' and d.depends_on_id = v.version_id);
  if n <> 0 then raise exception 'CHECK_FAIL % binding versions without a publication dependency', n; end if;
  select count(*) into n from public.entity_evidence_connections c where not exists (
    select 1 from public.entity_dependencies d where d.dependent_kind = 'evidence_connection' and d.dependent_id = c.id
      and d.depends_on_kind = 'source_record'
      and d.depends_on_id = public.entity_source_record_key(c.source_identity, c.source_record_id));
  if n <> 0 then raise exception 'CHECK_FAIL % connections without the shared source key', n; end if;
  raise notice 'fixes: binding versions and connection source keys complete';

  -- service_role does not bypass RLS on Azure: every RLS table it is granted must have a
  -- policy for it, or its reads return nothing and its writes fail.
  -- The oid form of has_table_privilege cannot fail on a name from another schema (7 Nov:
  -- the text form errored on openpulse_ops.entity_alias_correction before the schema filter).
  select count(*) into n from pg_class c join pg_namespace s on s.oid = c.relnamespace
  where s.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
    and has_table_privilege('service_role', c.oid, 'select')
    and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
      and (p.roles && array['service_role','public']::name[]));
  if n <> 0 then raise exception 'CHECK_FAIL % service_role tables without a policy', n; end if;
  raise notice 'every service_role RLS table has a policy';

  -- Task 4: retracting a real connection keeps the row and queues exactly its complete
  -- dependant set, as entity_dependents_complete walks it (no depth or row cap), each once.
  select c.id into conn from public.entity_evidence_connections c
    where not exists (select 1 from public.entity_evidence_retractions x where x.connection_id = c.id)
    order by c.id limit 1;
  if conn is not null then
    if exists (select 1 from public.entity_reevaluation_queue q
        where q.triggered_by_kind = 'evidence_connection' and q.triggered_by_id = conn) then
      raise exception 'CHECK_FAIL unretracted connection % already has queue entries', conn; end if;
    create temp table rehearsal_expected_dependants on commit drop as
      select t.dependent_kind, t.dependent_id from public.entity_dependents_complete('evidence_connection', conn) t;
    select count(*) into expected from rehearsal_expected_dependants;
    n := public.retract_evidence_connection(conn, 'rehearsal check');
    if n <> expected then raise exception 'CHECK_FAIL retraction queued %, expected %', n, expected; end if;
    select count(*) into n from (
      (select e.dependent_kind, e.dependent_id from rehearsal_expected_dependants e
        except select q.dependent_kind, q.dependent_id from public.entity_reevaluation_queue q
          where q.triggered_by_kind = 'evidence_connection' and q.triggered_by_id = conn)
      union all
      (select q.dependent_kind, q.dependent_id from public.entity_reevaluation_queue q
          where q.triggered_by_kind = 'evidence_connection' and q.triggered_by_id = conn
        except select e.dependent_kind, e.dependent_id from rehearsal_expected_dependants e)) diff;
    if n <> 0 then raise exception 'CHECK_FAIL queued set differs from the complete dependant set by % entries', n; end if;
    select count(*) into n from public.entity_reevaluation_queue q
      where q.triggered_by_kind = 'evidence_connection' and q.triggered_by_id = conn;
    if n <> expected then raise exception 'CHECK_FAIL % queue entries for %, expected %', n, conn, expected; end if;
    if not exists (select 1 from public.entity_evidence_connections where id = conn) then
      raise exception 'CHECK_FAIL retracted connection was removed'; end if;
    if public.retract_evidence_connection(conn, 'again') <> 0 then raise exception 'CHECK_FAIL repeat retraction queued rows'; end if;
    raise notice 'task4 retraction: connection kept, exactly its % complete dependants queued, repeat queued 0', expected;
  else
    raise notice 'task4 retraction check skipped: no unretracted evidence connection on rehearsal';
  end if;

  -- Task 4: both evidence lookups exclude retracted connections.
  if position('entity_evidence_retractions' in pg_get_functiondef('public.lookup_person_entity_evidence(text[],integer,text)'::regprocedure)) = 0
    or position('entity_evidence_retractions' in pg_get_functiondef('public.lookup_nonperson_entity_evidence(text[],integer,text)'::regprocedure)) = 0 then
    raise exception 'CHECK_FAIL an evidence lookup does not exclude retractions'; end if;
  raise notice 'task4 evidence lookups exclude retracted connections';

  -- Dependency rows are append-only.
  if exists (select 1 from public.entity_dependencies) then
    begin
      delete from public.entity_dependencies;
      raise exception 'CHECK_FAIL dependency delete allowed';
    exception when others then
      if sqlerrm <> 'ENTITY_DEPENDENCIES_APPEND_ONLY' then raise; end if;
    end;
  end if;

  -- Application role boundary.
  if has_table_privilege('service_role', 'public.entity_matter_anchors', 'update')
    or has_table_privilege('service_role', 'public.entity_dependencies', 'delete')
    or has_function_privilege('anon', 'public.store_matter(jsonb)', 'execute')
    or has_function_privilege('anon', 'public.retract_evidence_connection(text,text)', 'execute') then
    raise exception 'CHECK_FAIL privilege boundary'; end if;
  raise notice 'all rehearsal checks passed';
end $$;

rollback;
