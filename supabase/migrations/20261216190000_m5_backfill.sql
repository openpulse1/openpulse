-- Private candidates only. Requires M1, M2, M3 and M4.
begin;
set local lock_timeout='10s';
create table if not exists public.entity_m5_cursor (
  run text primary key check(run ~ '^[a-f0-9]{64}$'),
  snapshot_hash text not null check(snapshot_hash ~ '^[a-f0-9]{64}$'),
  pointer text collate "C" not null, scanned bigint not null check(scanned>0),
  created_at timestamptz not null default clock_timestamp(), last_batch text not null
);
alter table public.entity_m5_cursor enable row level security;
revoke all on public.entity_m5_cursor from public,anon,authenticated,service_role;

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
  unique(run,pointer,lo,hi,kind), check (target is null or review is null)
);
alter table public.entity_m5_candidates enable row level security;
alter table public.entity_m5_records enable row level security;
revoke all on public.entity_m5_candidates,public.entity_m5_records from public,anon,authenticated,service_role;

-- Preserve the xid column for staged freezes. Inventory instead tracks the
-- UTC source day, article title boundary and text. A null page still gets
-- a distinct stamp so string_agg never drops it from the checkpoint.
create or replace view entity_publication_internal.m5_sources as
select pointer,day,body,article,stamp,digest,
  (day - date '2000-01-01')::text||':'||coalesce(title_bytes::text,'-')||':'||coalesce(digest,'-') as inventory_stamp
from (
  select pointer collate "C" as pointer,day,body,article,stamp,title_bytes,
    encode(sha256(convert_to(body,'UTF8')),'hex') as digest from (
  select 'articles/'||id as pointer,(published_at at time zone 'UTC')::date as day,
    title||coalesce(E'\n\n'||content,'') as body,id as article,xmin as stamp,octet_length(title) as title_bytes
    from public.articles where platform='rss' and created_at<timestamptz '2026-12-14 22:00:00+00'
  union all
  select 'official_document_versions/'||encode(sha256(convert_to(jsonb_build_array(source_key,native_id,
    raw_sha256,metadata_sha256,download_reference,parser_version)::text,'UTF8')),'hex')||':'||n,
    case when metadata->>'publication_date' ~ '^\d{4}-\d{2}-\d{2}$'
      and pg_input_is_valid(metadata->>'publication_date','date') then (metadata->>'publication_date')::date end,
    case when jsonb_typeof(page->'text')='string' then page->>'text' end,null::uuid,v.xmin,null::int
  from public.official_document_versions v cross join lateral jsonb_array_elements(
    case when extraction_status='ready_for_review' then pages else '[]'::jsonb end) with ordinality p(page,n) where collected_at<timestamptz '2026-12-14 22:00:00+00'
) s where day between date '2024-01-01' and date '2026-12-14'
) measured;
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

-- One immutable roster per seed. Array positions align with days and source
-- row versions. No article body is read to build the roster.
create table if not exists public.entity_m5_freezes (
  seed text primary key check(seed ~ '^[a-f0-9]{64}$'), run text unique not null,
  snapshot_hash text not null, revision text not null references public.entity_discovery_v2_registry(revision),
  anchors jsonb not null, articles uuid[] not null, docs text[] not null, days date[] not null,
  stamps xid[] not null, charge bigint not null, saved_at timestamptz default clock_timestamp(),
  ranking jsonb not null default '[]'
);
create table if not exists public.entity_m5_held (
  run text references public.entity_m5_freezes(run), pointer text collate "C", day date not null,
  reason text not null check(reason in ('blank','oversized','digits','changed','deleted')), primary key(run,pointer)
);
create table if not exists public.entity_m5_daily (
  day date primary key, extra bigint not null check(extra>=0)
);
alter table public.entity_m5_freezes enable row level security;
alter table public.entity_m5_held enable row level security;
alter table public.entity_m5_daily enable row level security;
revoke all on public.entity_m5_freezes,public.entity_m5_held,public.entity_m5_daily from public,anon,authenticated,service_role;

create or replace function entity_publication_internal.m5_snapshot(k text)
returns public.entity_m5_freezes language plpgsql stable set search_path='' as $$
declare f public.entity_m5_freezes; context jsonb;
begin
  select * into f from public.entity_m5_freezes where seed=k;
  if found then return f; end if;
  context:=public.m5_context();
  f.seed:=k; f.revision:=context#>>'{published,revision}'; f.anchors:=context->'anchors';
  select coalesce(array_agg(article order by article) filter(where article is not null),'{}'),
    coalesce(array_agg(pointer order by pointer) filter(where article is null),'{}'),
    coalesce(array_agg(day order by article,pointer),'{}'),coalesce(array_agg(stamp order by article,pointer),'{}')
    into f.articles,f.docs,f.days,f.stamps from entity_publication_internal.m5_sources;
  f.snapshot_hash:=entity_publication_internal.hash_json(jsonb_build_array(f.revision,f.anchors,
    f.articles,f.docs,f.days,f.stamps,'2026-12-14T22:00:00Z'));
  f.run:=encode(sha256(convert_to(f.snapshot_hash||':m5-v4/entity-extraction-v2.3/entity-resolver-v2.0:'||k,'UTF8')),'hex');
  f.charge:=98304+32::bigint*cardinality(f.articles)+160::bigint*cardinality(f.docs)+2*octet_length(f.anchors::text);
  return f;
end $$;

create or replace function public.m5_start(k text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare f public.entity_m5_freezes:=entity_publication_internal.m5_snapshot(k);
begin
  return jsonb_build_object('ranking',f.ranking,'freeze',f.snapshot_hash,'anchors',f.anchors,'overhead',
    case when f.saved_at is null then f.charge else 0 end,'published',
    (select jsonb_build_object('revision',revision,'input',input,'canonicalIds',canonical_ids,
       'policeReviewUntil',to_char(police_review_until,'YYYY-MM-DD'))
      from public.entity_discovery_v2_registry where revision=f.revision));
end $$;

create or replace function entity_publication_internal.m5_reason(body text) returns text
language sql immutable set search_path='' as $$
  select case when body is null or body !~ '[^[:space:]]' then 'blank'
    when octet_length(body)>65536 then 'oversized'
    when body ~ '([0-9][ .-]*){12}[0-9]' then 'digits' end
$$;

-- Join article UUIDs directly to the indexed primary key. A changed row
-- version is conservatively held even for an edit outside the extracted text.
create or replace function entity_publication_internal.m5_lookup(f public.entity_m5_freezes, first_row int, n int, with_text boolean default false)
returns table(pointer text,day date,body text,drift text)
language sql stable set search_path='' as $$
 with bounds as materialized (select cardinality(f.articles) as total),
 doc_keys as materialized (
   select ptr,dt,ver from bounds,
     unnest(f.docs,f.days[total+1:],f.stamps[total+1:]) with ordinality t(ptr,dt,ver,j)
   where total+j between first_row and first_row+n-1
 ), live_docs as materialized (
   select pointer,stamp,case when with_text then body end as txt
   from entity_publication_internal.m5_sources where article is null and exists(select from doc_keys)
 ), matched as (
   select 'articles/'||k.id as ptr,k.dt,k.ver,a.xmin as stamp,
     case when with_text then a.title||coalesce(E'\n\n'||a.content,'') end as txt
   from unnest(f.articles[first_row:first_row+n-1],f.days[first_row:first_row+n-1],
     f.stamps[first_row:first_row+n-1]) k(id,dt,ver)
   left join public.articles a on a.id=k.id where k.id is not null
   union all
   select k.ptr,k.dt,k.ver,d.stamp,d.txt
   from doc_keys k left join live_docs d on d.pointer=k.ptr
 )
 select ptr collate "C",dt,txt,case when stamp is null then 'deleted'
   when stamp<>ver then 'changed' end from matched
$$;

create or replace function public.m5_held_counts(r text) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_object_agg(reason,n),'{}') from
   (select reason,count(*) n from public.entity_m5_held where run=r group by reason) t
$$;

create or replace function entity_publication_internal.m5_used(midnight timestamptz) returns bigint
language plpgsql stable set search_path='' as $$
declare used bigint;
begin
  select coalesce(sum(charge),0) into used from public.entity_m5_records where saved_at>=midnight;
  select used+coalesce(sum(charge),0) into used from public.entity_m5_freezes where saved_at>=midnight;
  select used+coalesce(sum(extra),0) into used from public.entity_m5_daily
    where day>=(midnight at time zone 'Africa/Johannesburg')::date;
  select used+count(*)*1792 into used from public.entity_m5_candidates c join public.entity_m4_queue q
    on q.id=c.sample where q.opened_at>=midnight;
  return used;
end $$;
revoke all on function entity_publication_internal.m5_used(timestamptz) from public,anon,authenticated,service_role;

-- Preserve M3's existing deferral path when live traffic arrives after staging.
create or replace function public.m3_discovery_finish(p_token uuid, p_revision text, p_results jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  job public.entity_discovery_v2_queue%rowtype;
  result jsonb;
  archived jsonb;
  failure text;
  saved integer := 0;
  parked integer := 0;
  batch_bytes bigint;
  today_bytes bigint;
  sast_midnight timestamptz := date_trunc('day',clock_timestamp(),'Africa/Johannesburg');
begin
  if p_token is null or jsonb_typeof(p_results) is distinct from 'array'
     or jsonb_array_length(p_results) not between 1 and 16 or octet_length(p_results::text) > 2097152
     or not exists (select 1 from public.entity_discovery_v2_registry r where revision = p_revision) then
    raise exception 'M3_DISCOVERY_FINISH_INVALID';
  end if;
  -- The charge and inserts share one lock and one transaction, including concurrent invocations.
  perform pg_advisory_xact_lock(37209, 2);
  select coalesce(sum(payload_bytes),0) into today_bytes
    from public.entity_discovery_v2_mentions where saved_at >= sast_midnight;
  today_bytes:=today_bytes+entity_publication_internal.m5_used(sast_midnight);
  select coalesce(sum(octet_length((item->'payload')::text) + 128),0) into batch_bytes
    from jsonb_array_elements(p_results) as results(item) where item ? 'payload';

  for result in select item from jsonb_array_elements(p_results) as results(item) order by (item->>'jobId')::bigint loop
    select * into job from public.entity_discovery_v2_queue q where q.job_id = (result->>'jobId')::bigint
      and q.lease_token = p_token and q.lease_until > clock_timestamp() and q.state = 'pending' for update;
    if not found then raise exception 'M3_DISCOVERY_LEASE_LOST'; end if;
    if today_bytes + batch_bytes > 8388608 then
      update public.entity_discovery_v2_queue set lease_token = null, lease_until = null,
        available_at = sast_midnight + interval '24 hours' where job_id = job.job_id;
      continue;
    end if;
    archived := result->'payload';
    failure := result->>'error';
    if result ? 'payload' and not (result ? 'error') then
      if jsonb_typeof(archived) is distinct from 'object' or (archived->>'v') is distinct from '1'
         or (archived->>'source') is distinct from job.source or (archived->>'recordId') is distinct from job.record_id
         or coalesce(archived->>'sourceSha256','') !~ '^[a-f0-9]{64}$'
         or coalesce(archived->>'extraction','') !~ '^entity-extraction-v[0-9]+[.][0-9]+[+]entity-resolver-v[0-9]+[.][0-9]+$'
         or jsonb_typeof(archived->'entries') is distinct from 'array'
         or jsonb_typeof(archived->'dropped') is distinct from 'object'
         or archived - array['v','source','recordId','sourceDate','sourceSha256','extraction','entries','dropped'] <> '{}'::jsonb
      then raise exception 'M3_DISCOVERY_PAYLOAD_INVALID'; end if;
      insert into public.entity_discovery_v2_mentions(job_id,registry_revision,extraction_version,resolver_version,payload,payload_bytes)
      values (job.job_id,p_revision,split_part(archived->>'extraction','+',1),split_part(archived->>'extraction','+',2),
        archived,octet_length(archived::text)+128);
      saved := saved + 1;
      update public.entity_discovery_v2_queue set state = 'saved',lease_token = null,lease_until = null where job_id = job.job_id;
    elsif failure in ('source_missing','source_invalid','source_too_large','processing_failed','compact_too_large') and not (result ? 'payload') then
      parked := parked + 1;
      update public.entity_discovery_v2_queue set state = 'parked',error_code = failure,lease_token = null,lease_until = null
        where job_id = job.job_id;
    else
      raise exception 'M3_DISCOVERY_PAYLOAD_INVALID';
    end if;
  end loop;
  return jsonb_build_object('saved',saved,'parked',parked,'budgetReached',today_bytes + batch_bytes > 8388608);
end;
$$;

create or replace function entity_publication_internal.m5_remaining() returns bigint
language sql stable set search_path='' as $$
  with d as (select date_trunc('day',clock_timestamp(),'Africa/Johannesburg') as midnight),
  charges as (select entity_publication_internal.m5_used(midnight) as used,
    (select coalesce(sum(payload_bytes),0) from public.entity_discovery_v2_mentions where saved_at>=d.midnight) as live from d)
  select greatest(0,least(6291456-used,8388608-used-live)) from charges
$$;
revoke all on function entity_publication_internal.m5_remaining() from public,anon,authenticated,service_role;

create table if not exists public.entity_m5_totals (
  day date not null, category text not null check(category in ('ignored','review','overflow')),
  reason text not null, occurrences bigint not null check(occurrences>0),
  primary key(day,category,reason)
);
alter table public.entity_m5_totals enable row level security;
revoke all on public.entity_m5_totals from public,anon,authenticated,service_role;

create or replace function entity_publication_internal.m5_count(category_code text,code text,n bigint)
returns void language plpgsql set search_path='' as $$
begin
 if code is null or code not in ('SINGLE_TOKEN_NOT_A_KNOWN_SURNAME','FULL_NAME_NOT_KNOWN',
   'SURNAME_ONLY/SAME_RECORD_UNKNOWN_FULL_NAME','SURNAME_ONLY/SAME_RECORD_SEVERAL_FULL_NAMES',
   'SURNAME_ONLY/NO_DISTINGUISHING_CONTEXT','SURNAME_ONLY/CONTEXT_TIED',
   'NAME_SHARED/NO_DISTINGUISHING_CONTEXT','NAME_SHARED/CONTEXT_TIED',
   'NAMED_PERSON_OFFICE_CONFLICT','M5_RETIRED_TARGET','INCOMPLETE_ANCHOR','CONFLICTING_ANCHORS')
   then raise exception 'M5_UNKNOWN_REASON'; end if;
 insert into public.entity_m5_totals as t values((clock_timestamp() at time zone 'Africa/Johannesburg')::date,
   category_code,code,n) on conflict(day,category,reason) do update set occurrences=t.occurrences+excluded.occurrences;
end $$;

create or replace function entity_publication_internal.m5_open() returns integer
language sql stable set search_path='' as $$
 select 150-entity_publication_internal.m4_room(true)
$$;

create or replace function entity_publication_internal.m5_group(g text,code text,ids jsonb,examples jsonb,n bigint,label text)
returns text language plpgsql set search_path='' as $$
declare t text;
begin
  perform entity_publication_internal.m5_count('review',code,n);
  t:=entity_publication_internal.m4_group(g,code,ids,examples,n,true,label);
  if t is null then perform entity_publication_internal.m5_count('overflow',code,n); end if;
  return t;
end $$;

create or replace function public.m5_page(r text,k text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare f public.entity_m5_freezes:=entity_publication_internal.m5_snapshot(k); cur public.entity_m5_cursor;
begin
 if f.run is distinct from r then raise exception 'M5_FREEZE_CHANGED'; end if;
 select * into cur from public.entity_m5_cursor where run=r;
 return (with page as materialized (
   select pointer,day,body,coalesce(drift,entity_publication_internal.m5_reason(body)) as hold
   from entity_publication_internal.m5_lookup(f,coalesce(cur.scanned,0)::int+1,256,true))
 select jsonb_build_object('after',coalesce(cur.pointer,''),'remaining',entity_publication_internal.m5_remaining(),
   'inactive',coalesce((select jsonb_agg(id order by id) from public.entities
      where type='person' and not active),'[]'),
   'open',entity_publication_internal.m5_open(),'groups',coalesce((select jsonb_agg(fingerprint)
     from public.entity_m4_groups),'[]'),'rows',coalesce(jsonb_agg(jsonb_build_object('key',pointer,'day',day,'hold',hold,
     'text',case when hold is null then body end) order by pointer collate "C"),'[]')) from page);
end $$;

create or replace function entity_publication_internal.m5_extra(amount bigint) returns void
language plpgsql set search_path='' as $$
begin
 if amount>0 then
   insert into public.entity_m5_daily as d values((clock_timestamp() at time zone 'Africa/Johannesburg')::date,amount)
     on conflict(day) do update set extra=d.extra+excluded.extra;
 end if;
end $$;

create or replace function entity_publication_internal.m5_charge(extra integer) returns void
language plpgsql set search_path='' as $$
begin
  perform pg_advisory_xact_lock(37209,2);
  if extra>entity_publication_internal.m5_remaining() then raise exception 'M5_STORAGE_STOP'; end if;
end $$;

create or replace function public.m5_stage(p jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare r text:=p->>'run'; ctx jsonb; page jsonb; rec jsonb; src jsonb; s jsonb;
  rev text; ptr text; ref text; owner_id uuid; ticket text; i integer:=0; cost integer;
  f public.entity_m5_freezes; overhead bigint:=0; held int:=0; linked int; fresh int; tally record;
begin
  -- Only transactions writing graph edges need the M1 lock.
  if exists(select from jsonb_array_elements(p->'records') t where jsonb_array_length(t->'spans')>0)
    then perform public.entity_graph_lock(); end if;
  perform pg_advisory_xact_lock(37209,5);
  f:=entity_publication_internal.m5_snapshot(p->>'seed');
  rev:=f.revision;
  select jsonb_build_object('anchors',f.anchors,'published',jsonb_build_object('canonicalIds',canonical_ids))
    into strict ctx from public.entity_discovery_v2_registry where revision=rev;
  if p->>'version' is distinct from 'm5-v4/entity-extraction-v2.3/entity-resolver-v2.0'
    or rev is null or p->>'revision' is distinct from rev or r is null
    or coalesce(jsonb_array_length(p->'records'),0) not between 1 and 256
    or octet_length(p::text)>1048576 then raise exception 'M5_INVALID_BATCH'; end if;
  if p->>'freeze' is distinct from f.snapshot_hash or r is distinct from f.run then raise exception 'M5_FREEZE_CHANGED'; end if;
  if f.saved_at is null then
    -- Only ordered digest/count pairs belong in the immutable run roster.
    f.ranking:=p->'ranking';
    if jsonb_typeof(f.ranking) is distinct from 'array' or jsonb_array_length(f.ranking)>150
      or exists(select from jsonb_array_elements(f.ranking) z where jsonb_array_length(z)<>2
        or jsonb_typeof(z->0)<>'string' or z->>0 !~ '^[a-f0-9]{64}$'
        or jsonb_typeof(z->1)<>'number' or z->>1 !~ '^[1-9][0-9]{0,9}$')
      or (select count(distinct z->>0) from jsonb_array_elements(f.ranking) z)<>jsonb_array_length(f.ranking)
      or f.ranking is distinct from (select coalesce(jsonb_agg(z order by (z->>1)::bigint desc,
        (z->>0) collate "C"),'[]') from jsonb_array_elements(f.ranking) z)
      then raise exception 'M5_INVALID_RANKING'; end if;
    overhead:=f.charge+128*jsonb_array_length(f.ranking);
    perform entity_publication_internal.m5_charge(overhead::int);
    insert into public.entity_m5_freezes values(f.seed,r,f.snapshot_hash,f.revision,f.anchors,f.articles,f.docs,
      f.days,f.stamps,overhead,clock_timestamp(),f.ranking);
  elsif f.ranking is distinct from p->'ranking' then raise exception 'M5_RANKING_DRIFT';
  end if;
  page:=public.m5_page(r,f.seed);
  if page->>'after' is distinct from p->>'after' then
    if exists(select from public.entity_m5_cursor where run=r and last_batch=entity_publication_internal.hash_json(p))
      then return 0; end if;
    raise exception 'M5_CURSOR'; end if;
  select coalesce(sum(1152+3584*links) filter(where links>0),0) into cost from (
    select (select count(*) from jsonb_array_elements(x->'spans') z where z->>'target' is not null) links
    from jsonb_array_elements(p->'records') x) amounts;
  select count(*) into held from jsonb_array_elements(p->'records') x where x ? 'hold';
  select least(150-entity_publication_internal.m5_open(),count(distinct z->>'group')) into fresh
    from jsonb_array_elements(p->'records') x cross join lateral jsonb_array_elements(x->'spans') z
    where z ? 'group' and exists(select from jsonb_array_elements(f.ranking) v where v->>0=z->>'group')
      and not exists(select from public.entity_m4_groups where fingerprint=z->>'group');
  cost:=cost+held*768+fresh*4096;
  if cost>1048576 then raise exception 'M5_BATCH_LIMIT'; end if;
  -- The freeze insert is already visible to m5_remaining in this transaction.
  perform entity_publication_internal.m5_charge(cost);
  perform entity_publication_internal.m5_extra(held*768+fresh*4096);
  for tally in select k,sum(v::int)::bigint as n from jsonb_array_elements(p->'records') x
    cross join lateral jsonb_each_text(x->'ignored') a(k,v) group by k loop
    perform entity_publication_internal.m5_count('ignored',tally.k,tally.n);
  end loop;

  for rec in select value from jsonb_array_elements(p->'records') loop
    src:=page->'rows'->i; i:=i+1; ptr:=rec->>'key';
    if src is null or src->>'key' is distinct from ptr or src->>'day' is distinct from rec->>'day'
      or src->>'hold' is distinct from rec->>'hold' then raise exception 'M5_SOURCE_DRIFT'; end if;
    if src->>'hold' is not null then
      if rec-'key'-'day'-'hold'-'spans'<>'{}' or rec->'spans' is distinct from '[]'::jsonb
        then raise exception 'M5_INVALID_HOLD'; end if;
      insert into public.entity_m5_held values(r,ptr,(src->>'day')::date,src->>'hold');
      continue;
    end if;
    if src->>'text' is null
      or encode(sha256(convert_to(src->>'text','UTF8')),'hex') is distinct from rec->>'digest'
      then raise exception 'M5_SOURCE_DRIFT'; end if;
    if jsonb_typeof(rec->'spans') is distinct from 'array' then raise exception 'M5_SPANS'; end if;
    if jsonb_array_length(rec->'spans')=0 then continue; end if;
    select count(*) into linked from jsonb_array_elements(rec->'spans') x where x->>'target' is not null;
    if linked>0 then
      insert into public.entity_m5_records(run,pointer,day,digest,revision,version,charge)
        values(r,ptr,(rec->>'day')::date,rec->>'digest',rev,p->>'version',1152+3584*linked);
    end if;
    for s in select value from jsonb_array_elements(rec->'spans') loop
      owner_id:=(s->>'target')::uuid;
      ref:='m5:'||entity_publication_internal.hash_json(jsonb_build_array(r,ptr,s->'kind',s->'start',s->'end'));
      if (s->>'end')::int>2*char_length(src->>'text') or (s->>'start')::int<0
        or (s->>'end')::int<=(s->>'start')::int or s->>'reason' is null
        then raise exception 'M5_INVALID_SPAN'; end if;
      if owner_id is null then
        if s->>'reason' in ('FULL_NAME_NOT_KNOWN','SINGLE_TOKEN_NOT_A_KNOWN_SURNAME','INCOMPLETE_ANCHOR','CONFLICTING_ANCHORS')
          or s->>'kind' is distinct from 'person' or coalesce(s->>'group','') !~ '^[a-f0-9]{64}$'
          or coalesce(jsonb_array_length(s->'candidates'),0) not between 1 and 100
          or exists(select from jsonb_array_elements_text(s->'candidates') c
            where not exists(select from jsonb_each_text(ctx#>'{published,canonicalIds}') b where b.value=c))
          then raise exception 'M5_INVALID_CHOICE'; end if;
        continue;
      end if;
      if s ? 'group' or not exists(select from public.entities where id=owner_id and active and type::text=s->>'kind')
        or (s->>'kind'='person' and (s->>'reason' not in ('NAME_OR_ALIAS_EXACT','NAME_SHARED/CONTEXT_DISTINGUISHES',
          'SURNAME_ONLY/SAME_RECORD_FULL_NAME','SURNAME_ONLY/CONTEXT_DISTINGUISHES','SURNAME_ONLY/CONTEXT_CONFIRMS')
          or s->'candidates' is distinct from jsonb_build_array(owner_id)
          or not exists(select from jsonb_each_text(ctx#>'{published,canonicalIds}') b where b.value=owner_id::text)))
        or (s->>'kind'='matter' and (s->>'reason'<>'HARD_ANCHOR' or not exists(select from jsonb_array_elements(ctx->'anchors') a
          where a->>'id'=owner_id::text and a->>'anchor'=s->>'anchor')))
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
  -- Collapse repetitions before updating counters or collecting examples.
  for tally in
    select z->>'group' g,z->'candidates' ids,z->>'reason' code,count(*) n,min(z->>'surface') label,
      to_jsonb((array_agg(jsonb_build_object('pointer',(x->>'key')||'#'||(z->>'start')||'-'||(z->>'end'),
        'digest',x->>'digest','run',r) order by a,b))[1:5]) examples
    from jsonb_array_elements(p->'records') with ordinality t(x,a)
    cross join lateral jsonb_array_elements(x->'spans') with ordinality u(z,b)
    where z ? 'group' group by 1,2,3 order by min(a),min(b),1
  loop
    if exists(select from jsonb_array_elements(f.ranking) v where v->>0=tally.g)
      or exists(select from public.entity_m4_groups where fingerprint=tally.g) then
      perform entity_publication_internal.m5_group(tally.g,tally.code,tally.ids,tally.examples,tally.n,tally.label);
    else
      perform entity_publication_internal.m5_count('review',tally.code,tally.n);
      perform entity_publication_internal.m5_count('overflow',tally.code,tally.n);
    end if;
  end loop;
  insert into public.entity_m5_cursor as cur(run,snapshot_hash,pointer,scanned,last_batch)
    values(r,p->>'freeze',ptr,i,entity_publication_internal.hash_json(p))
    on conflict(run) do update set pointer=excluded.pointer,scanned=cur.scanned+i,last_batch=excluded.last_batch;
  return i;
end $$;

-- Recheck the complete roster, including zero-span records, before sampling.
create or replace function public.m5_pending(r text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare f public.entity_m5_freezes; pending jsonb;
begin
  select * into strict f from public.entity_m5_freezes where run=r;
  if not exists(select from public.entity_m5_cursor where run=r and snapshot_hash=f.snapshot_hash
      and scanned=cardinality(f.days)) then raise exception 'M5_INCOMPLETE'; end if;
  select jsonb_agg(jsonb_build_object('pointer',pointer,'day',day,'drift',drift) order by pointer)
    into pending from (
      select s.pointer,s.day,s.drift from entity_publication_internal.m5_lookup(f,1,cardinality(f.days)) s
      where s.drift is not null and not exists(select from public.entity_m5_held h where h.run=r and h.pointer=s.pointer)
      order by s.pointer limit 128) t;
  if pending is not null then return pending; end if;
  return coalesce((select jsonb_agg(id order by id) from (
    select c.id from public.entity_m5_candidates c join public.entities e on e.id=c.target
    where c.run=r and (not e.active or e.type::text<>c.kind)
      and not exists(select from public.entity_m5_held h where h.run=r and h.pointer=c.pointer)
    order by c.id limit 128) t),'[]');
exception when no_data_found then raise exception 'M5_INCOMPLETE';
end $$;

create or replace function public.m5_recheck(r text,expected jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare item jsonb; entry record; ticket text; amount int;
begin
  perform public.entity_graph_lock();
  perform pg_advisory_xact_lock(37209,5);
  if expected is distinct from public.m5_pending(r) then raise exception 'M5_RECHECK_DRIFT'; end if;
  amount:=jsonb_array_length(expected)*case when jsonb_typeof(expected->0)='object' then 768 else 4096 end;
  perform entity_publication_internal.m5_charge(amount);
  perform entity_publication_internal.m5_extra(amount);
  for item in select value from jsonb_array_elements(expected) loop
    if jsonb_typeof(item)='object' then
      insert into public.entity_m5_held values(r,item->>'pointer',(item->>'day')::date,item->>'drift');
    else
      select c.*,a.digest into strict entry from public.entity_m5_candidates c
        join public.entity_m5_records a using(run,pointer) where c.run=r and c.id=item#>>'{}';
      ticket:=entity_publication_internal.m5_group(entity_publication_internal.hash_json(jsonb_build_array('retired',entry.target)),
        'M5_RETIRED_TARGET','[]',jsonb_build_array(jsonb_build_object('pointer',entry.pointer||'#'||entry.lo||'-'||entry.hi,
          'digest',entry.digest,'run',r)),1,'Retired target');
      update public.entity_m5_candidates set target=null,review=ticket where id=entry.id;
    end if;
  end loop;
  return jsonb_array_length(expected);
end $$;

create or replace function public.m5_frame(r text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if public.m5_pending(r)<>'[]'::jsonb
    or (select count(*) from public.entity_m5_candidates where run=r and target is not null)>150000
    then raise exception 'M5_INCOMPLETE_OR_STALE'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'stratum',split_part(c.pointer,'/',1)||'/'||
    extract(year from a.day)::int||'/'||c.reason,'queued',c.sample is not null,
    'accuracy',case when q.closed_at is not null then d.envelope#>>'{decision,accuracy}' end) order by c.id)
    from public.entity_m5_candidates c join public.entity_m5_records a using(run,pointer)
    left join public.entity_m4_queue q on q.id=c.sample
    left join public.entity_m4_decisions d on d.digest=q.last_receipt
    where c.run=r and c.target is not null and not exists(
      select from public.entity_m5_held h where h.run=r and h.pointer=c.pointer)),'[]'::jsonb);
end $$;

create or replace function public.m5_sample(r text, ids jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare c record; k text; n int:=0;
begin
  perform public.entity_graph_lock();
  if coalesce(jsonb_array_length(ids),0) not between 1 and 128 then raise exception 'M5_SAMPLE_LIMIT'; end if;
  perform pg_advisory_xact_lock(37209,5);
  perform public.m5_frame(r);
  perform entity_publication_internal.m5_charge(1792*jsonb_array_length(ids));
  for c in select x.*,a.digest from public.entity_m5_candidates x join public.entity_m5_records a using(run,pointer)
    where x.run=r and ids ? x.id and x.target is not null and x.sample is null
      and exists(select from public.entities e where e.id=x.target and e.active and e.type::text=x.kind)
      and not exists(select from public.entity_m5_held h where h.run=r and h.pointer=x.pointer) for update of x loop
    k:=public.m4_enqueue(jsonb_build_object('origin','sample','pointer',c.pointer||'#'||c.lo||'-'||c.hi,
      'reason',case when c.kind='matter' then c.reason||' matter '||c.target else c.reason end,
      'candidate',c.id,'kind',c.kind,'target',c.target,'sourceSha256',c.digest,
      'candidates',case when c.kind='person' then jsonb_build_array(c.target) else '[]'::jsonb end));
    update public.entity_m5_candidates set sample=k where id=c.id;
    n:=n+1;
  end loop;
  return n;
end $$;

revoke all on function entity_publication_internal.m5_open(),entity_publication_internal.m5_count(text,text,bigint),
  entity_publication_internal.m5_group(text,text,jsonb,jsonb,bigint,text),entity_publication_internal.m5_snapshot(text),
  entity_publication_internal.m5_lookup(public.entity_m5_freezes,int,int,boolean),
  entity_publication_internal.m5_reason(text),entity_publication_internal.m5_extra(bigint),
  entity_publication_internal.m5_charge(integer) from public,anon,authenticated,service_role;
revoke all on function public.m5_context(), public.m5_start(text), public.m5_page(text,text),public.m5_held_counts(text),
  public.m5_pending(text),public.m5_recheck(text,jsonb),public.m5_stage(jsonb),public.m5_frame(text),public.m5_sample(text,jsonb) from public,anon,authenticated;
do $$
begin
  if not exists(select from pg_roles where rolname='openpulse_m5_backfill') then
    create role openpulse_m5_backfill nologin noinherit;
  end if;
  if exists(select from pg_roles where rolname='openpulse_m5_backfill' and
    (rolcanlogin or rolinherit or rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls))
    then raise exception 'M5_ROLE'; end if;
end $$;
grant usage on schema public to openpulse_m5_backfill;
grant execute on function public.m5_context(), public.m5_start(text), public.m5_page(text,text),public.m5_held_counts(text),
  public.m5_pending(text), public.m5_frame(text) to service_role;
revoke all on function public.m5_recheck(text,jsonb), public.m5_stage(jsonb), public.m5_sample(text,jsonb)
  from service_role,openpulse_m4_admission,openpulse_discovery_worker;
grant execute on function public.m5_recheck(text,jsonb), public.m5_stage(jsonb), public.m5_sample(text,jsonb)
  to openpulse_m5_backfill;
notify pgrst,'reload schema';
commit;
