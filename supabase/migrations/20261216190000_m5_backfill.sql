-- Private candidates only. Requires M1, M2, M3 and M4.
begin;
set local lock_timeout='10s';
create table if not exists public.entity_m5_records (
  run text not null check(run ~ '^[a-f0-9]{64}$'),
  pointer text collate "C" not null,
  day date not null, digest text not null check(digest ~ '^[a-f0-9]{64}$'),
  revision text not null references public.entity_discovery_v2_registry(revision),
  version text not null, charge integer not null check(charge between 1024 and 1048576),
  saved_at timestamptz not null default clock_timestamp(), primary key(run,pointer)
);
create index if not exists m5_day_charge on public.entity_m5_records(saved_at);
create table if not exists public.entity_m5_candidates (
  id text primary key, run text not null, pointer text collate "C" not null,
  kind text not null check(kind in ('person','matter')), target uuid references public.entities(id),
  lo integer not null check(lo>=0), hi integer not null check(hi>lo), reason text not null,
  review text references public.entity_m4_queue(id), sample text references public.entity_m4_queue(id),
  foreign key(run,pointer) references public.entity_m5_records(run,pointer),
  unique(run,pointer,lo,hi,kind), check ((target is null) = (review is not null))
);
alter table public.entity_m5_candidates enable row level security;
alter table public.entity_m5_records enable row level security;
revoke all on public.entity_m5_candidates,public.entity_m5_records from public,anon,authenticated,service_role;

create or replace view entity_publication_internal.m5_sources as
select pointer collate "C" as pointer,day,body,encode(sha256(convert_to(body,'UTF8')),'hex') as digest from (
  select 'articles/'||id as pointer,(published_at at time zone 'UTC')::date as day,
    title||coalesce(E'\n\n'||content,'') as body from public.articles where platform='rss'
  union all
  select 'official_document_versions/'||encode(sha256(convert_to(jsonb_build_array(source_key,native_id,
    raw_sha256,metadata_sha256,download_reference,parser_version)::text,'UTF8')),'hex')||':'||n,
    case when metadata->>'publication_date' ~ '^\d{4}-\d{2}-\d{2}$'
      and pg_input_is_valid(metadata->>'publication_date','date') then (metadata->>'publication_date')::date end,
    case when jsonb_typeof(page->'text')='string' then page->>'text' end
  from public.official_document_versions cross join lateral jsonb_array_elements(
    case when extraction_status='ready_for_review' then pages else '[]'::jsonb end) with ordinality p(page,n)
) s where day between date '2024-01-01' and date '2026-12-14';
revoke all on entity_publication_internal.m5_sources from public,anon,authenticated,service_role;

create or replace function public.m5_context() returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('published',public.m3_discovery_registry(),'anchors',coalesce((
    select jsonb_agg(jsonb_build_object('id',a.entity_id,'authority',issuing_authority,
      'jurisdiction',jurisdiction,'kind',record_type,'reference',normalized_reference,
      'anchor',public.entity_matter_anchor_key(a.entity_id,issuing_authority,jurisdiction,record_type,normalized_reference))
      order by issuing_authority,jurisdiction,record_type,normalized_reference)
    from public.entity_matter_anchors a join public.entities e on e.id=a.entity_id and e.active and e.type='matter'
  ),'[]'::jsonb))
$$;

-- Freeze compact inventory, never source text. Recompute before sampling.
create or replace function public.m5_freeze() returns text
language sql stable security definer set search_path='' as $$
 select entity_publication_internal.hash_json(jsonb_build_array(public.m5_context(),
   (select encode(sha256(convert_to(coalesce(string_agg(pointer||':'||day::text||':'||coalesce(digest,'missing'),
     ',' order by pointer),''),'UTF8')),'hex') from entity_publication_internal.m5_sources)))
$$;

create or replace function public.m5_page(r text) returns jsonb
language sql stable security definer set search_path='' as $$
 with cursor_row as (select coalesce(max(pointer),'') as last_key from public.entity_m5_records where run=r),
 page as (select s.* from entity_publication_internal.m5_sources s,cursor_row
   where pointer>last_key order by pointer limit 16)
 select jsonb_build_object('after',last_key,'rows',coalesce((select jsonb_agg(jsonb_build_object(
   'key',pointer,'day',day,'text',case when octet_length(body)<=65536
   and body !~ '([0-9][ .-]*){12}[0-9]' then body end) order by pointer) from page),'[]'::jsonb))
 from cursor_row
$$;

create or replace function entity_publication_internal.m5_charge(extra integer) returns void
language plpgsql set search_path='' as $$
declare used bigint; live bigint;
  midnight timestamptz := ((now() at time zone 'Africa/Johannesburg')::date)::timestamp at time zone 'Africa/Johannesburg';
begin
  perform pg_advisory_xact_lock(37209,2);
  select coalesce(sum(charge),0) into used from public.entity_m5_records where saved_at>=midnight;
  select used+count(*)*4096 into used from public.entity_m5_candidates c join public.entity_m4_queue q
    on q.id=c.sample where q.opened_at>=midnight;
  select coalesce(sum(payload_bytes),0) into live from public.entity_discovery_v2_mentions where saved_at>=midnight;
  if used+extra>1048576 or used+live+extra>8388608 then raise exception 'M5_STORAGE_STOP'; end if;
end $$;

create or replace function public.m5_stage(p jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare r text:=p->>'run'; ctx jsonb; page jsonb; rec jsonb; src jsonb; s jsonb;
  rev text; ptr text; ref text; owner_id uuid; ticket text; i integer:=0; cost integer;
begin
  perform public.entity_graph_lock();
  ctx:=public.m5_context();
  rev:=ctx#>>'{published,revision}';
  if p->>'version' is distinct from 'm5-v1/entity-extraction-v2.3/entity-resolver-v2.0'
    or rev is null or p->>'revision' is distinct from rev or r is null
    or coalesce(jsonb_array_length(p->'records'),0) not between 1 and 16
    or octet_length(p::text)>1048576 then raise exception 'M5_INVALID_BATCH'; end if;
  page:=public.m5_page(r);
  if page->>'after' is distinct from p->>'after' then
    if exists(select from public.entity_m5_records where run=r and pointer=p#>>'{records,-1,key}')
      then return 0; end if;
    raise exception 'M5_CURSOR'; end if;
  select sum(1024+4096*jsonb_array_length(x->'spans')) into cost from jsonb_array_elements(p->'records') x;
  perform entity_publication_internal.m5_charge(cost);
  for rec in select value from jsonb_array_elements(p->'records') loop
    src:=page->'rows'->i; i:=i+1; ptr:=rec->>'key';
    if src->>'text' is null or src->>'key' is distinct from ptr or src->>'day' is distinct from rec->>'day'
      or encode(sha256(convert_to(src->>'text','UTF8')),'hex') is distinct from rec->>'digest'
      then raise exception 'M5_SOURCE_DRIFT'; end if;
    insert into public.entity_m5_records(run,pointer,day,digest,revision,version,charge)
      values(r,ptr,(rec->>'day')::date,rec->>'digest',rev,p->>'version',1024+4096*jsonb_array_length(rec->'spans'));
    for s in select value from jsonb_array_elements(rec->'spans') loop
      owner_id:=(s->>'target')::uuid; ticket:=null;
      ref:='m5:'||entity_publication_internal.hash_json(jsonb_build_array(r,ptr,s->'kind',s->'start',s->'end'));
      if (s->>'end')::int>2*char_length(src->>'text') or length(s->>'reason')>256
        or (s->>'kind'='person' and owner_id is not null and
         (s->>'reason' !~ '/(DATED_TITLE|LOCAL_CONTEXT)$' or s->'candidates' is distinct from jsonb_build_array(owner_id)))
        then raise exception 'M5_INVALID_SPAN'; end if;
      if owner_id is null then
        ticket:=public.m4_enqueue(jsonb_build_object('origin','ambiguous','pointer',ptr||'#'||(s->>'start')||'-'||(s->>'end'),'reason',s->>'reason',
          'mention',ref,'kind',s->>'kind','candidates',s->'candidates','sourceSha256',rec->>'digest'));
      elsif not exists(select from public.entities where id=owner_id and active and type::text=s->>'kind')
        or (s->>'kind'='person' and not exists(select from jsonb_each_text(ctx#>'{published,canonicalIds}') b
          where b.value=owner_id::text))
        or (s->>'kind'='matter' and not exists(select from jsonb_array_elements(ctx->'anchors') a
          where a->>'id'=owner_id::text and a->>'anchor'=s->>'anchor'))
        then raise exception 'M5_UNACCEPTED'; end if;
      insert into public.entity_m5_candidates(id,run,pointer,kind,target,lo,hi,reason,review)
        values(ref,r,ptr,s->>'kind',owner_id,(s->>'start')::int,(s->>'end')::int,s->>'reason',ticket);
      insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        values ('mention',ref,'source_record',public.entity_source_record_key(split_part(ptr,'/',1),split_part(ptr,'/',2))),
          ('mention',ref,'publication',rev);
      if owner_id is not null then
        insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
          values('mention',ref,case when s->>'kind'='person' then 'entity' else 'matter' end,owner_id::text);
      end if;
    end loop;
  end loop;
  return i;
end $$;

create or replace function public.m5_frame(r text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if exists(select from (select pointer,day,digest from public.entity_m5_records where run=r) a
    full join entity_publication_internal.m5_sources b using(pointer,day,digest)
    where a.pointer is null or b.pointer is null)
    or exists(select from public.entity_m5_candidates c join public.entities e on e.id=c.target
      where c.run=r and not e.active)
    or (select count(*) from public.entity_m5_candidates where run=r and target is not null)>150000
    then raise exception 'M5_INCOMPLETE_OR_STALE'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'stratum',split_part(c.pointer,'/',1)||'/'||
    extract(year from a.day)::int,'queued',c.sample is not null,
    'accuracy',case when q.closed_at is not null then d.envelope#>>'{decision,accuracy}' end) order by c.id)
    from public.entity_m5_candidates c join public.entity_m5_records a using(run,pointer)
    left join public.entity_m4_queue q on q.id=c.sample
    left join public.entity_m4_decisions d on d.digest=q.last_receipt
    where c.run=r and c.target is not null),'[]'::jsonb);
end $$;

create or replace function public.m5_sample(r text, ids jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare c record; k text; n int:=0;
begin
  perform public.entity_graph_lock();
  if coalesce(jsonb_array_length(ids),0) not between 1 and 128 then raise exception 'M5_SAMPLE_LIMIT'; end if;
  perform public.m5_frame(r);
  perform entity_publication_internal.m5_charge(4096*jsonb_array_length(ids));
  for c in select x.*,a.digest from public.entity_m5_candidates x join public.entity_m5_records a using(run,pointer)
    where x.run=r and ids ? x.id and x.target is not null and x.sample is null for update of x loop
    k:=public.m4_enqueue(jsonb_build_object('origin','sample','pointer',c.pointer||'#'||c.lo||'-'||c.hi,
      'reason',case when c.kind='matter' then c.reason||' matter '||c.target else c.reason end,
      'candidate',c.id,'kind',c.kind,'target',c.target,'sourceSha256',c.digest,
      'candidates',case when c.kind='person' then jsonb_build_array(c.target) else '[]'::jsonb end));
    update public.entity_m5_candidates set sample=k where id=c.id;
    n:=n+1;
  end loop;
  return n;
end $$;

revoke all on function entity_publication_internal.m5_charge(integer) from public,anon,authenticated,service_role;
revoke all on function public.m5_context(), public.m5_freeze(), public.m5_page(text),
  public.m5_stage(jsonb),public.m5_frame(text),public.m5_sample(text,jsonb) from public,anon,authenticated;
grant execute on function public.m5_context(), public.m5_freeze(), public.m5_page(text),
  public.m5_stage(jsonb),public.m5_frame(text),public.m5_sample(text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
