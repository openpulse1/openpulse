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

-- M3 commits independently. No trigger, FK or lock on its write path.
create table if not exists public.entity_m4_groups (
  fingerprint text primary key check(fingerprint ~ '^[a-f0-9]{64}$'),
  ticket text unique not null references public.entity_m4_queue(id),
  historical boolean not null,
  occurrences bigint not null check(occurrences>0),
  examples jsonb not null check(jsonb_array_length(examples) between 1 and 5)
);
create table if not exists public.entity_m4_seen (
  job bigint primary key, revision text not null, counted int[] not null, unmatched boolean not null, expires_at timestamptz, parked boolean not null
);
create index if not exists m4_unmatched_jobs on public.entity_m4_seen(revision,expires_at) where unmatched;
create index if not exists m4_expiry on public.entity_m4_seen(expires_at) where unmatched;
create table if not exists public.entity_m4_unmatched (
  digest bytea not null check(octet_length(digest)=32), job bigint not null, primary key(digest,job)
);
create index if not exists m4_by_job on public.entity_m4_unmatched(job);
create table if not exists public.entity_m4_overflow (
  day date, reason text, occurrences bigint not null check(occurrences>0), primary key(day,reason)
);
create table if not exists public.entity_m4_shortlist_rejections (
  fingerprint text primary key check(fingerprint ~ '^[a-f0-9]{64}$'),
  records int not null check(records>=3), publishers int not null check(publishers>=2),
  recorded_at timestamptz not null default clock_timestamp()
);
do $$
declare t text;
begin
  foreach t in array array['entity_m4_groups','entity_m4_seen','entity_m4_unmatched','entity_m4_overflow','entity_m4_shortlist_rejections'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
    execute format('grant select on public.%I to service_role',t);
    execute format('drop policy if exists m4_read on public.%I',t);
    execute format('create policy m4_read on public.%I for select to service_role using (true)',t);
  end loop;
end $$;

create or replace function entity_publication_internal.m4_room(history boolean) returns int
language sql stable set search_path='' as $$
 select greatest(0,least(200-count(*),case when history then 150-count(*) filter(where g.historical) else 200 end))::int
 from public.entity_m4_groups g join public.entity_m4_queue q on q.id=g.ticket where q.closed_at is null
$$;

create or replace function entity_publication_internal.m4_group(g text,code text,ids jsonb,examples jsonb,
  n bigint,history boolean,label text) returns text language plpgsql set search_path='' as $$
declare prior public.entity_m4_groups; t text;
begin
  perform pg_advisory_xact_lock(37209,5);
  select * into prior from public.entity_m4_groups where fingerprint=g for update;
  if found then
    if (select item->'candidates' from public.entity_m4_queue where id=prior.ticket) is distinct from ids
      then raise exception 'M4_GROUP_DRIFT'; end if;
    update public.entity_m4_groups set occurrences=occurrences+n,
      examples=(select jsonb_agg(x order by i) from jsonb_array_elements(prior.examples||$4) with ordinality v(x,i) where i<=5)
      where fingerprint=g;
    return prior.ticket;
  end if;
  if entity_publication_internal.m4_room(history)=0 then
    if not history then
      insert into public.entity_m4_overflow as o values((clock_timestamp() at time zone 'Africa/Johannesburg')::date,code,n)
        on conflict(day,reason) do update set occurrences=o.occurrences+excluded.occurrences;
    end if;
    return null;
  end if;
  t:=public.m4_enqueue(jsonb_build_object('origin','ambiguous','pointer',examples#>>'{0,pointer}',
    'sourceSha256',examples#>>'{0,digest}','reason',code,'surface',label,'candidates',ids,'groupKey',g,'triageOnly',true));
  insert into public.entity_m4_groups values(g,t,history,n,examples);
  return t;
end $$;

-- Applications submit only compact entry ordinals and candidate IDs. Recover
-- every pointer, surface, count and dependency from the committed M3 job.
create or replace function public.m4_admit(p jsonb) returns int
language plpgsql security definer set search_path='' as $$
declare projection jsonb; request_job jsonb; q public.entity_discovery_v2_queue; m public.entity_discovery_v2_mentions;
  old public.entity_m4_seen; e jsonb; idx int; pos int; a jsonb; ids jsonb; done int[]; missed boolean;
  examples jsonb; n int; total int:=0; rev text:=p->>'revision'; code text;
  expiry timestamptz; keys jsonb;
begin
  if coalesce(jsonb_array_length(p->'jobs'),0) not between 1 and 100 or octet_length(p::text)>4194304
    then raise exception 'M4_BATCH'; end if;
  perform public.entity_graph_lock();
  perform pg_advisory_xact_lock(37209,5);
  projection:=public.m3_discovery_registry();
  if rev is null or rev is distinct from projection->>'revision' then raise exception 'M4_REVISION'; end if;
  for request_job in select value from jsonb_array_elements(p->'jobs') loop
    select * into strict q from public.entity_discovery_v2_queue where job_id=(request_job->>'id')::bigint and state in ('saved','parked');
    select * into old from public.entity_m4_seen where job=q.job_id;
    -- A parked ticket has no payload. Its later save needs first-time dependency recording.
    if old.parked and q.state='saved' then old:=null;
    elsif old.job is not null and (old.revision=rev or not old.unmatched) then continue; end if;
    done:=coalesce(old.counted,'{}'); missed:=false; expiry:=null;
    if old.job is not null then delete from public.entity_m4_unmatched where job=q.job_id; end if;
    if q.state='parked' then
      perform public.m4_enqueue(jsonb_build_object('origin','parked','pointer',q.source||'/'||q.record_id,
        'reason',q.error_code,'candidates','[]'::jsonb));
    else
      select * into strict m from public.entity_discovery_v2_mentions where job_id=q.job_id;
      expiry:=m.saved_at+case when q.source='articles' then interval '180 days' else interval '365 days' end;
      idx:=0;
      for e in select value from jsonb_array_elements(m.payload->'entries') loop
        idx:=idx+1;
        if e->>1<>'0' or idx=any(done) then continue; end if;
        n:=jsonb_array_length(e->5);
        if n%2<>0 or n=0 then raise exception 'M4_BAD_SPAN'; end if;
        if e->>2='0' then
          if old.job is null then
            for pos in 0..n-1 by 2 loop
              insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
              values ('mention',concat_ws(':',q.job_id,idx,pos/2),'entity',e->>3) on conflict do nothing;
            end loop;
          end if;
          continue;
        end if;
        if e->>2 not in ('1','2','3') or e->>0 ~ '([0-9][[:space:].-]*){12}[0-9]' then continue; end if;
        a:=request_job->'choices'->idx::text;
        if a is null then
          if expiry>now() then
            keys:=request_job->'unmatched'->idx::text;
            if jsonb_typeof(keys) is distinct from 'array' then raise exception 'M4_LOOKUP_KEYS'; end if;
            -- Explicitly unindexable. Preserve any earlier miss in this job.
            if jsonb_array_length(keys)=0 then continue; end if;
            if jsonb_array_length(keys)>2 or exists(
              select from jsonb_array_elements(keys) k
              where jsonb_typeof(k)<>'string' or k#>>'{}' !~ '^[a-f0-9]{64}$')
              then raise exception 'M4_LOOKUP_KEYS'; end if;
            insert into public.entity_m4_unmatched select decode(k,'hex'),q.job_id
              from jsonb_array_elements_text(keys) k on conflict do nothing;
            missed:=true;
          end if;
          continue;
        end if;
        ids:=a->'ids';
        if coalesce(jsonb_array_length(ids),0) not between 1 and 100
          or coalesce(a->>'key','') !~ '^[a-f0-9]{64}$'
          or exists(select from jsonb_array_elements_text(ids) z where not exists(
            select from jsonb_each_text(projection->'canonicalIds') b join public.entities pe on pe.id=b.value::uuid
            where b.value=z and pe.active and pe.type='person')) then raise exception 'M4_INVALID_CHOICES'; end if;
        select jsonb_agg(jsonb_build_object('pointer',q.source||'/'||q.record_id||'#'||(e->5->>i)||'-'||(e->5->>(i+1)),
          'digest',m.payload->>'sourceSha256') order by i) into examples from generate_series(0,least(n-2,8),2) i;
        code:=coalesce((array['NAME_OR_ALIAS_EXACT', 'NAME_SHARED', 'FULL_NAME_NOT_KNOWN',
  'SURNAME_ONLY', 'SAME_RECORD_FULL_NAME', 'SAME_RECORD_UNKNOWN_FULL_NAME', 'SAME_RECORD_SEVERAL_FULL_NAMES',
  'SINGLE_TOKEN_NOT_A_KNOWN_SURNAME', 'CONTEXT_DISTINGUISHES', 'CONTEXT_CONFIRMS', 'CONTEXT_TIED',
  'NO_DISTINGUISHING_CONTEXT', 'OFFICE_HOLDER_ON_DATE', 'OFFICE_SHARED_ON_DATE', 'NO_OFFICE_HOLDER_ON_DATE',
  'PROTECTED_WITNESS_LABEL', 'PERSON', 'ORGANISATION', 'PLACE', 'EVENT', 'PROTECTED_WITNESS', 'PHOTO_CREDIT',
  'COMMON_WORD', 'SUBSTANTIVE', 'ACTING', 'SUSPENDED', 'OFFICE_TITLES_NAMED_PERSON', 'NAMED_PERSON_OFFICE_CONFLICT'])[1+(e->4->>0)::int],'UNSPECIFIED');
        -- Keep the full grouping digest. Bound only the display label inside the 16 KiB ticket.
        perform entity_publication_internal.m4_group(a->>'key',code,ids,examples,n/2,false,
          case when octet_length((e->0)::text)>8192 then left(e->>0,512)||'…' else e->>0 end);
        done:=array_append(done,idx);
      end loop;
    end if;
    insert into public.entity_m4_seen values(q.job_id,rev,done,missed,expiry,q.state='parked') on conflict(job) do update
      set revision=excluded.revision,counted=excluded.counted,unmatched=excluded.unmatched,
          expires_at=excluded.expires_at,parked=excluded.parked;
    total:=total+1;
  end loop;
  return total;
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
  if q.item ? 'groupKey' and (a not in ('accept','reject','defer') or
      (a='accept' and (q.item->'candidates' ? (d->>'person')) is not true)) then raise exception 'M4_TRIAGE_ONLY'; end if;
  if a in ('split','merge','retract') then
    if (q.item->'candidates' ? (d->>'person')) is not true then raise exception 'M4_WRONG_ROOT'; end if;
    perform entity_publication_internal.m4_correct(d,k);
  elsif a='accept' and d->>'person' is not null then
    if not exists(select from public.entities where id=(d->>'person')::uuid and active and type='person')
      then raise exception 'M4_BAD_TARGET'; end if;
    if q.item ? 'mention' and not (q.item ? 'groupKey') then
      insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        values('mention',q.item->>'mention','entity',d->>'person') on conflict do nothing;
    end if;
  end if;
  update public.entity_m4_queue set last_receipt=k,closed_at=case when a<>'defer' then clock_timestamp() end where id=q.id;
  return k;
end $$;

-- The timer has a separate, constrained overload. It cannot recheck old jobs,
-- choose arbitrary job IDs, read source text, author decisions or write tables.
do $$
begin
  if not exists(select from pg_roles where rolname='openpulse_m4_admission') then
    create role openpulse_m4_admission nologin noinherit;
  end if;
  if exists(select from pg_roles where rolname='openpulse_m4_admission' and
    (rolcanlogin or rolinherit or rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls))
    then raise exception 'M4_ROLE'; end if;
end $$;
grant usage on schema public to openpulse_m4_admission;
create or replace function public.m4_admit(batch jsonb, scheduled boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare pending bigint[]; processed int; prior bigint; excess bigint;
begin
  if scheduled is not true then raise exception 'M4_TIMER_ONLY'; end if;
  if batch is not null then
    perform public.entity_graph_lock();
    perform pg_advisory_xact_lock(37209,5);
  end if;
  select array(select job_id from public.entity_discovery_v2_queue q
    where state in ('saved','parked') and not exists(select from public.entity_m4_seen s where s.job=q.job_id
      and not (s.parked and q.state='saved'))
    order by job_id limit 100) into pending;
  if batch is null then
    return jsonb_build_object('projection',public.m3_discovery_registry(),
      'active',coalesce((select jsonb_agg(id) from public.entities where active and type='person'),'[]'),
      'jobs',coalesce((select jsonb_agg(jsonb_build_object('id',p.id::text,'entries',coalesce(m.payload->'entries','[]'))
        order by p.id) from unnest(pending) p(id) left join public.entity_discovery_v2_mentions m on m.job_id=p.id),'[]'));
  end if;
  if batch->'jobs' is null or array(select (j->>'id')::bigint from jsonb_array_elements(batch->'jobs') j)
    is distinct from pending then raise exception 'M4_TIMER_STALE'; end if;
  with expired as (update public.entity_m4_seen set unmatched=false where job in
    (select job from public.entity_m4_seen where unmatched and expires_at<=now() order by expires_at limit 100)
    returning job)
  delete from public.entity_m4_unmatched where job in (select job from expired);
  select count(*) into prior from public.entity_m4_groups;
  select coalesce(sum(occurrences),0) into excess from public.entity_m4_overflow;
  processed:=case when cardinality(pending)=0 then 0 else public.m4_admit(batch) end;
  return jsonb_build_object('jobs',processed,'groupsAdded',(select count(*)-prior from public.entity_m4_groups),
    'overflow',(select coalesce(sum(occurrences),0)-excess from public.entity_m4_overflow));
end $$;
revoke all on function public.m4_admit(jsonb,boolean) from public,anon,authenticated,service_role;
grant execute on function public.m4_admit(jsonb,boolean) to openpulse_m4_admission;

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

revoke all on function entity_publication_internal.m4_room(boolean),
  entity_publication_internal.m4_group(text,text,jsonb,jsonb,bigint,boolean,text),entity_publication_internal.m4_guard_dependency(),
  entity_publication_internal.m4_correct(jsonb,text) from public,anon,authenticated,service_role;
revoke all on function public.m4_enqueue(jsonb),public.m4_admit(jsonb),public.m4_decide(jsonb)
  from public,anon,authenticated;
grant execute on function public.m4_enqueue(jsonb),public.m4_admit(jsonb),public.m4_decide(jsonb) to service_role;
commit;
