-- M4 follows M2, M3 and the institution heads extension.
begin;
set local lock_timeout = '15s';

alter table public.entity_dependencies
  drop constraint entity_dependencies_dependent_kind_check,
  add constraint entity_dependencies_dependent_kind_check check (dependent_kind in
    ('evidence_connection','authority_binding','matter_participant','matter_anchor','matter','fact',
     'relationship','answer_cache','brief','entity_page','summary','mention')),
  drop constraint entity_dependencies_depends_on_kind_check,
  add constraint entity_dependencies_depends_on_kind_check check (depends_on_kind in
    ('entity','authority_binding','evidence_connection','matter','matter_anchor','source_record',
     'publication','fact','mention','matter_participant','relationship'));

create table if not exists public.entity_m4_queue (
  id text primary key check (id ~ '^[a-f0-9]{64}$'),
  item jsonb not null,
  opened_at timestamptz not null default clock_timestamp(),
  last_receipt text,
  closed_at timestamptz
);
-- Only the independent owner may pin a signature-verified envelope.
create table if not exists entity_publication_internal.m4_approvals (
  digest text primary key check (digest ~ '^[a-f0-9]{64}$')
);
alter table entity_publication_internal.m4_approvals enable row level security;
revoke all on entity_publication_internal.m4_approvals from public,anon,authenticated,service_role;
create table if not exists public.entity_m4_decisions (
  digest text primary key references entity_publication_internal.m4_approvals,
  item_id text not null references public.entity_m4_queue,
  envelope jsonb not null,
  action text not null check (action in ('accept','reject','defer','split','merge','retract')),
  recorded_at timestamptz not null default clock_timestamp()
);
create index if not exists m4_decision_date on public.entity_m4_decisions(recorded_at);
create table if not exists public.entity_m4_retired (
  person uuid primary key references public.entities,
  receipt text not null unique references public.entity_m4_decisions
);
create table if not exists public.entity_m4_changes (
  sequence bigint generated always as identity primary key,
  receipt text not null references public.entity_m4_decisions,
  kind text not null,
  record_id text not null,
  old_person uuid not null references public.entities,
  new_person uuid references public.entities,
  evidence text not null check (btrim(evidence) <> ''),
  unique(receipt,kind,record_id)
);
create index if not exists m4_changes_record on public.entity_m4_changes(kind,record_id,sequence desc);
do $$
declare t text;
begin
  foreach t in array array['entity_m4_queue','entity_m4_decisions','entity_m4_retired','entity_m4_changes'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
    execute format('grant select on public.%I to service_role',t);
    execute format('drop policy if exists m4_read on public.%I',t);
    execute format('create policy m4_read on public.%I for select to service_role using (true)',t);
    if t <> 'entity_m4_queue' then
      execute format('drop trigger if exists m4_immutable on public.%I',t);
      execute format('create trigger m4_immutable before update or delete on public.%I
        for each row execute function public.guard_entity_publication()',t);
    end if;
  end loop;
end $$;

-- Immutable source rows remain evidence. Follow each corrected participant independently.
create or replace view public.entity_m4_current with (security_invoker=true) as
  select c.* from public.entity_m4_changes c
  where not exists (select from public.entity_m4_retired r where r.person=c.new_person);
revoke all on public.entity_m4_current from public,anon,authenticated;
grant select on public.entity_m4_current to service_role;

create or replace function public.m4_enqueue(p jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare k text := entity_publication_internal.hash_json(p);
begin
  if jsonb_typeof(p) is distinct from 'object' or octet_length(p::text)>16384
    or coalesce(p->>'origin','') not in ('ambiguous','parked','held_m2','name_candidate','identity','sample')
    or nullif(btrim(p->>'pointer'),'') is null or nullif(btrim(p->>'reason'),'') is null
    or jsonb_typeof(p->'candidates') is distinct from 'array' or jsonb_array_length(p->'candidates')>100
    or p::text ~ '(^|[^[:alnum:]])([0-9][[:space:].-]*){12}[0-9]([^[:alnum:]]|$)'
    or exists(select from jsonb_array_elements_text(p->'candidates') x
      where x is null or x !~ '^[a-f0-9-]{36}$')
    then raise exception 'M4_INVALID_ITEM'; end if;
  insert into public.entity_m4_queue(id,item) values(k,p) on conflict do nothing;
  return k;
end $$;

-- One dependency per occurrence, even when a compact entry groups repeated spans.
create or replace function entity_publication_internal.m4_index_job(j bigint) returns void
language plpgsql security definer set search_path='' as $$
declare q public.entity_discovery_v2_queue; m public.entity_discovery_v2_mentions;
  e jsonb; idx int := 0; pos int; ref text; pointer text; candidates text[]; origin text;
begin
  select * into strict q from public.entity_discovery_v2_queue where job_id=j;
  if q.state='parked' then
    perform public.m4_enqueue(jsonb_build_object('origin','parked','pointer',q.source||'/'||q.record_id,
      'reason',q.error_code,'candidates','[]'::jsonb));
    return;
  end if;
  select * into strict m from public.entity_discovery_v2_mentions where job_id=j;
  for e in select value from jsonb_array_elements(m.payload->'entries') loop
    idx := idx+1;
    if e->>1 <> '0' then continue; end if;
    if jsonb_array_length(e->5)%2 <> 0 then raise exception 'M4_BAD_SPAN'; end if;
    candidates := coalesce(string_to_array(e->>3,'|'),'{}');
    origin := case e->>2 when '1' then 'ambiguous' when '2' then 'name_candidate' when '3' then 'name_candidate' end;
    for pos in 0..jsonb_array_length(e->5)-1 by 2 loop
      ref := concat_ws(':',j,idx,pos/2);
      pointer := q.source||'/'||q.record_id||'#'||(e->5->>pos)||'-'||(e->5->>(pos+1));
      if e->>2='0' then
        insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
          values ('mention',ref,'entity',e->>3) on conflict do nothing;
      elsif origin is not null then
        perform public.m4_enqueue(jsonb_build_object('origin',origin,'pointer',pointer,'mention',ref,
          'surface',case when e->>0 ~ '([0-9][[:space:].-]*){13}' then '[withheld]' else e->>0 end,
          'reason',case e->>2 when '1' then 'Ambiguous' when '2' then 'Unresolved' else 'New candidate' end,
          'codes',e->4,'candidates',to_jsonb(candidates),
          'sourceSha256',m.payload->>'sourceSha256','revision',m.registry_revision));
      end if;
    end loop;
  end loop;
end $$;
create or replace function entity_publication_internal.m4_job_trigger() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform entity_publication_internal.m4_index_job(new.job_id);
  return null;
end $$;
drop trigger if exists m4_job on public.entity_discovery_v2_queue;
create trigger m4_job after insert or update of state on public.entity_discovery_v2_queue
  for each row when (new.state in ('saved','parked')) execute function entity_publication_internal.m4_job_trigger();

-- Explicit bounded catch-up for pre-installation terminal jobs.
create or replace function public.m4_index_after(p_after bigint) returns bigint
language plpgsql security definer set search_path='' as $$
declare j bigint; cursor_id bigint := p_after;
begin
  for j in select job_id from public.entity_discovery_v2_queue
    where job_id>p_after and state in ('saved','parked') order by job_id limit 100 loop
    perform entity_publication_internal.m4_index_job(j);
    cursor_id := j;
  end loop;
  return cursor_id;
end $$;

-- Reject stale writers after a split. Graph writers serialize with the complete walk.
create or replace function entity_publication_internal.m4_guard_dependency() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform public.entity_graph_lock();
  if exists(select from public.entity_m4_retired where person::text=new.depends_on_id)
    and not exists(select from public.entity_dependencies d where
      (d.dependent_kind,d.dependent_id,d.depends_on_kind,d.depends_on_id)=
      (new.dependent_kind,new.dependent_id,new.depends_on_kind,new.depends_on_id)) then
    raise exception 'M4_RETIRED_PERSON';
  end if;
  return new;
end $$;
drop trigger if exists m4_guard_dependency on public.entity_dependencies;
create trigger m4_guard_dependency before insert on public.entity_dependencies
  for each row when (new.depends_on_kind='entity') execute function entity_publication_internal.m4_guard_dependency();

create or replace function entity_publication_internal.m4_correct(d jsonb, receipt_id text) returns void
language plpgsql security definer set search_path='' as $$
declare
  root uuid := (d->>'person')::uuid;
  mode text := d->>'action';
  targets uuid[] := '{}';
  dest uuid;
  target jsonb;
  plan jsonb := d->'changes';
  expected int;
  recorded int;
begin
  -- Same table-before-graph order as M2. A competing publication must retry.
  lock table public.entities in share row exclusive mode nowait;
  perform public.entity_graph_lock();
  if not exists(select from public.entities where id=root and active and type='person')
    or exists(select from public.entity_m4_retired where person=root)
    then raise exception 'M4_IDENTITY_STALE'; end if;
  if jsonb_typeof(d->'targets') is distinct from 'array'
    or jsonb_array_length(d->'targets') <> (case mode when 'split' then 2 when 'merge' then 1 else 0 end)
    or jsonb_typeof(plan) is distinct from 'array' or jsonb_array_length(plan)>10000
    then raise exception 'M4_BAD_PLAN'; end if;
  for target in select value from jsonb_array_elements(d->'targets') loop
    dest := (target->>'id')::uuid;
    if dest is null or dest=root or dest=any(targets) or exists(select from public.entity_m4_retired where person=dest)
      then raise exception 'M4_BAD_TARGET'; end if;
    if target ? 'name' then
      if mode <> 'split' or nullif(btrim(target->>'name'),'') is null or length(target->>'name')>256
        or exists(select from jsonb_array_elements(entity_publication_internal.m2_census()->'entities') e
          cross join jsonb_array_elements_text(e.value->'aliases' || jsonb_build_array(e.value->>'name')) n
          where e.value->>'id'<>root::text and e.value->>'type'='person'
            and (public.entity_connection_name(n)=public.entity_connection_name(target->>'name')
              or entity_publication_internal.m2_candidate(n,target->>'name')))
        then raise exception 'M4_NEW_PERSON_CONFLICT'; end if;
      insert into public.entities(id,name,slug,type,metadata,active)
        values(dest,target->>'name',dest::text,'person',jsonb_build_object('splitReceipt',receipt_id),true);
    elsif not exists(select from public.entities where id=dest and active and type='person')
      then raise exception 'M4_BAD_TARGET'; end if;
    targets := array_append(targets,dest);
  end loop;

  -- Materialize the complete cycle-safe traversal once. Never accept a truncated plan.
  with graph as materialized (
    select * from public.entity_dependents_complete('entity',root::text) limit 10001
  ), choices as materialized (
    select x->>'kind' k,x->>'id' i,(x->>'to')::uuid t,x->>'evidence' proof
    from jsonb_array_elements(plan) x where x ? 'to'
  ), applied as (
    insert into public.entity_m4_changes(receipt,kind,record_id,old_person,new_person,evidence)
      select receipt_id,k,i,root,t,proof from graph g join choices c
        on (g.dependent_kind,g.dependent_id)=(c.k,c.i)
      where nullif(btrim(proof),'') is not null and length(proof)<=1000
        and (t is null or (t=any(targets) and k in
          ('mention','authority_binding','evidence_connection','matter_participant','fact','relationship')))
      returning 1
  ) select (select count(*) from graph),(select count(*) from applied) into expected,recorded;
  if expected>10000 or expected<>recorded or recorded<>jsonb_array_length(plan)
    then raise exception 'M4_INCOMPLETE_REEVALUATION'; end if;
  if mode='split' and (select count(distinct new_person) from public.entity_m4_changes where receipt=receipt_id)<>2
    then raise exception 'M4_UNUSED_SPLIT_TARGET'; end if;

  -- Original connections are immutable. Suppress their old reader path and retain
  -- independently proven replacements in the corrected projection.
  insert into public.entity_evidence_retractions(connection_id,reason)
    select e.id,'M4 '||receipt_id from public.entity_evidence_connections e
      join public.entity_m4_changes c on c.kind='evidence_connection' and c.record_id=e.id
    where c.receipt=receipt_id on conflict do nothing;
  insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
    select kind,record_id,'entity',new_person::text from public.entity_m4_changes
    where receipt=receipt_id and new_person is not null on conflict do nothing;

  -- Do not clear work belonging to other corrections. Rebuilds and notification
  -- delivery stay pending even though invalidation itself has been recorded.
  insert into public.entity_reevaluation_queue(dependent_kind,dependent_id,reason,triggered_by_kind,triggered_by_id,resolved_at)
    select kind,record_id,'M4 '||mode,'m4',receipt_id,
      case when kind not in ('brief','summary','entity_page','answer_cache') then clock_timestamp() end
    from public.entity_m4_changes where receipt=receipt_id;
  update public.entity_reevaluation_queue q set resolved_at=clock_timestamp()
    where q.resolved_at is null and q.triggered_by_kind='evidence_connection'
      and exists(select from public.entity_evidence_retractions r where r.connection_id=q.triggered_by_id
        and r.reason='M4 '||receipt_id)
      and exists(select from public.entity_m4_changes c where c.receipt=receipt_id
        and (c.kind,c.record_id)=(q.dependent_kind,q.dependent_id)
        and c.kind not in ('brief','summary','entity_page','answer_cache'));
  insert into public.entity_m4_retired values(root,receipt_id);
  update public.entities set active=false where id=root;
end $$;

create or replace function public.m4_decide(p jsonb) returns text
language plpgsql security definer set search_path='' as $$
declare
  k text := entity_publication_internal.hash_json(p);
  d jsonb := p->'decision';
  a text := d->>'action';
  q public.entity_m4_queue;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'M4_ISOLATION'; end if;
  if octet_length(p::text)>8000000 or not exists(select from entity_publication_internal.m4_approvals where digest=k)
    then raise exception 'M4_APPROVAL_REQUIRED'; end if;
  select * into q from public.entity_m4_queue where id=d->>'item' for update;
  if not found then raise exception 'M4_MISSING_ITEM'; end if;
  if exists(select from public.entity_m4_decisions where digest=k) then return k; end if;
  if q.closed_at is not null or q.last_receipt is distinct from d->>'previous'
    then raise exception 'M4_STALE_DECISION'; end if;
  if (d->>'reviewedAt') is null or d->>'version' is distinct from 'm4-founder-v1' or d->>'reviewer' is distinct from 'founder'
    or (d->>'reviewedAt')::timestamptz not between q.opened_at and clock_timestamp()
    or nullif(btrim(d->>'note'),'') is null or nullif(btrim(d->>'evidence'),'') is null
    or (d->>'accuracy' <> 'unscored' and (q.item->>'origin' not in ('sample','ambiguous','name_candidate') or a='defer'))
    then raise exception 'M4_INVALID_DECISION'; end if;
  insert into public.entity_m4_decisions(digest,item_id,envelope,action) values(k,q.id,p,a);
  if a='accept' and q.item ? 'mention' and d->>'person' is null then raise exception 'M4_PERSON_REQUIRED'; end if;
  if a in ('split','merge','retract') then
    if (q.item->'candidates' ? (d->>'person')) is not true then raise exception 'M4_WRONG_ROOT'; end if;
    perform entity_publication_internal.m4_correct(d,k);
  elsif a='accept' and d->>'person' is not null then
    if not exists(select from public.entities where id=(d->>'person')::uuid and active and type='person')
      then raise exception 'M4_BAD_TARGET'; end if;
    if q.item ? 'mention' then
      insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        values('mention',q.item->>'mention','entity',d->>'person') on conflict do nothing;
    end if;
  end if;
  update public.entity_m4_queue set last_receipt=k,closed_at=case when a<>'defer' then clock_timestamp() end where id=q.id;
  return k;
end $$;

-- A single reader for person ownership across immutable records. Keep only
-- active direct owners and active, explicitly re-proven transitive owners.
create or replace view public.entity_m4_effective_owners with (security_invoker=true) as
  select d.dependent_kind as kind,d.dependent_id as record_id,e.id as person
  from public.entity_dependencies d join public.entities e on d.depends_on_id=e.id::text
  where d.depends_on_kind='entity' and e.type='person' and e.active
    and not exists(select from public.entity_m4_retired r where r.person=e.id)
  union
  select 'evidence_connection',c.id,b.entity_id from public.entity_evidence_connections c
    join public.entity_authority_bindings b using(identity_key)
    join public.entities e on e.id=b.entity_id and e.type='person' and e.active
    where not exists(select from public.entity_evidence_retractions r where r.connection_id=c.id)
      and not exists(select from public.entity_m4_retired r where r.person=b.entity_id);
revoke all on public.entity_m4_effective_owners from public,anon,authenticated;
grant select on public.entity_m4_effective_owners to service_role;

revoke all on function entity_publication_internal.m4_index_job(bigint),
  entity_publication_internal.m4_job_trigger(),entity_publication_internal.m4_guard_dependency(),
  entity_publication_internal.m4_correct(jsonb,text) from public,anon,authenticated,service_role;
revoke all on function public.m4_enqueue(jsonb),public.m4_index_after(bigint),public.m4_decide(jsonb)
  from public,anon,authenticated;
grant execute on function public.m4_enqueue(jsonb),public.m4_index_after(bigint),public.m4_decide(jsonb) to service_role;
commit;
