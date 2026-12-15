-- BUILD-ONLY CANDIDATE. Apply only after a separate reviewed rehearsal and approval.
begin;

do $$
begin
  if not exists (select from pg_roles where rolname = 'openpulse_discovery_worker') then
    create role openpulse_discovery_worker nologin noinherit;
  end if;
  if exists (select from pg_roles where rolname = 'openpulse_discovery_worker'
    and (rolcanlogin or rolinherit or rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls))
    then raise exception 'M3_UNSAFE_WORKER_ROLE'; end if;
end $$;
grant openpulse_discovery_worker to authenticator;
grant usage on schema public to openpulse_discovery_worker;
grant execute on function public.openpulse_data_api_guard() to openpulse_discovery_worker;

-- The publisher provisions an immutable, complete projection after a successful M2 publication.
-- The worker reads this projection through the RPC, without a grant on the table.
create table if not exists public.entity_discovery_v2_registry (
  revision text primary key check (revision ~ '^[a-f0-9]{64}$'),
  published_at timestamptz not null unique,
  police_review_until date not null,
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  canonical_ids jsonb not null check (jsonb_typeof(canonical_ids) = 'object'),
  check (octet_length(input::text) + octet_length(canonical_ids::text) <= 1048576)
);

create table if not exists public.entity_discovery_v2_queue (
  job_id bigint generated always as identity primary key,
  source text not null check (source in ('articles','official_document_versions')),
  record_id text not null,
  article_id uuid,
  document_ref jsonb,
  page_offset integer,
  state text not null default 'pending' check (state in ('pending','saved','parked')),
  lease_token uuid,
  lease_until timestamptz,
  error_code text check (error_code in ('source_missing','source_invalid','source_too_large','processing_failed','compact_too_large')),
  enqueued_at timestamptz not null default clock_timestamp(),
  available_at timestamptz not null default clock_timestamp(),
  unique (source,record_id),
  check ((source = 'articles' and article_id is not null and document_ref is null and page_offset is null)
    or (source = 'official_document_versions' and article_id is null and document_ref is not null and page_offset between 0 and 499)),
  check ((state = 'parked') = (error_code is not null)),
  check ((lease_token is null) = (lease_until is null))
);
create index if not exists entity_discovery_v2_queue_pending_idx on public.entity_discovery_v2_queue (job_id)
  where state = 'pending';

create table if not exists public.entity_discovery_v2_mentions (
  job_id bigint primary key references public.entity_discovery_v2_queue(job_id),
  registry_revision text not null references public.entity_discovery_v2_registry(revision),
  extraction_version text not null,
  resolver_version text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  payload_bytes integer not null check (payload_bytes > 0),
  saved_at timestamptz not null default clock_timestamp()
);
create index if not exists entity_discovery_v2_mentions_saved_at_idx on public.entity_discovery_v2_mentions (saved_at);

alter table public.entity_discovery_v2_registry enable row level security;
alter table public.entity_discovery_v2_queue enable row level security;
alter table public.entity_discovery_v2_mentions enable row level security;
revoke all on public.entity_discovery_v2_registry, public.entity_discovery_v2_queue, public.entity_discovery_v2_mentions
  from public, anon, authenticated, service_role, openpulse_discovery_worker;
grant select, insert on public.entity_discovery_v2_registry to service_role;
grant select on public.entity_discovery_v2_queue, public.entity_discovery_v2_mentions to service_role;

-- service_role has no BYPASSRLS. Only the post-publication script writes snapshots.
drop policy if exists m3_registry_read on public.entity_discovery_v2_registry;
create policy m3_registry_read on public.entity_discovery_v2_registry for select to service_role using (true);
-- Read-only monitoring of queue lag and stored mentions; the worker writes through its RPCs.
drop policy if exists m3_queue_read on public.entity_discovery_v2_queue;
create policy m3_queue_read on public.entity_discovery_v2_queue for select to service_role using (true);
drop policy if exists m3_mentions_read on public.entity_discovery_v2_mentions;
create policy m3_mentions_read on public.entity_discovery_v2_mentions for select to service_role using (true);
drop policy if exists m3_registry_insert on public.entity_discovery_v2_registry;
create policy m3_registry_insert on public.entity_discovery_v2_registry for insert to service_role
  with check (exists (
    select from public.entity_publication_receipts r
    where r.id = revision and r.created_at = published_at and r.m2_result is not null
  ));

-- Run after M2, under the same publication lock order. The script repeats this
-- read inside the insert transaction to compare its exact source snapshot.
create or replace function entity_publication_internal.m3_projection_source(p_receipt text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  latest public.entity_publication_receipts;
  facts jsonb;
begin
  if current_setting('transaction_isolation') <> 'read committed' then raise exception 'M3_ISOLATION'; end if;
  perform pg_advisory_xact_lock(hashtextextended('za-parliament-members', 0));
  lock table public.entity_m2_publication_revocations in share mode;
  select * into latest from public.entity_publication_receipts where m2_result is not null
    order by created_at desc, id desc limit 1;
  if latest.id is null or latest.id is distinct from p_receipt then raise exception 'M3_STALE_RECEIPT'; end if;
  if exists (select from public.entity_m2_fact_heads offset 20000) then raise exception 'M3_HEAD_LIMIT'; end if;
  if exists (
    select from public.entity_m2_fact_heads h join public.entity_m2_fact_versions f using(record_key,version_sha256)
    join public.entity_publication_receipts r on r.id=f.publication_hash
    where r.m2_result is null or exists (
      select from public.entity_m2_publication_revocations v where
        (v.kind='package' and v.sha256 in (p_receipt, r.id, r.manifest->>'parentPackageSha256'))
        or (v.kind='capture' and v.sha256=f.capture_sha256)
        or (v.kind='decision' and v.sha256=f.decision_sha256))
  ) then raise exception 'M3_INVALID_PUBLICATION'; end if;
  select jsonb_agg(jsonb_build_object('id',f.canonical_id,'row',f.claim) order by h.record_key)
    into facts from public.entity_m2_fact_heads h join public.entity_m2_fact_versions f using(record_key,version_sha256)
    where f.kind in ('roster_link','roster_departure','cabinet_entry','office_fact');
  return jsonb_build_object('revision',latest.id,'publishedAt',latest.created_at,'facts',facts);
end $$;
revoke all on function entity_publication_internal.m3_projection_source(text)
  from public, anon, authenticated, openpulse_discovery_worker, service_role;
grant execute on function entity_publication_internal.m3_projection_source(text) to service_role;

create or replace function public.m3_discovery_queue_article() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.entity_discovery_v2_queue(source,record_id,article_id)
  values ('articles',new.id::text,new.id)
  on conflict (source,record_id) do nothing;
  return new;
end;
$$;

create or replace function public.m3_discovery_queue_pages() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  ref jsonb := jsonb_build_array(new.source_key,new.native_id,new.raw_sha256,new.metadata_sha256,
    new.download_reference,new.parser_version);
  version_key text := encode(sha256(convert_to(ref::text,'UTF8')),'hex');
begin
  if new.extraction_status = 'ready_for_review' then
    insert into public.entity_discovery_v2_queue(source,record_id,document_ref,page_offset)
    select 'official_document_versions', version_key || ':' || (page_offset + 1), ref, page_offset
      from generate_series(0, jsonb_array_length(new.pages)-1) as pages(page_offset)
    on conflict (source,record_id) do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.m3_discovery_queue_article(), public.m3_discovery_queue_pages()
  from public, anon, authenticated, service_role, openpulse_discovery_worker;
create or replace trigger m3_discovery_queue_article after insert on public.articles
  for each row execute function public.m3_discovery_queue_article();
create or replace trigger m3_discovery_queue_pages after insert on public.official_document_versions
  for each row when (new.extraction_status = 'ready_for_review') execute function public.m3_discovery_queue_pages();

create or replace function public.m3_discovery_registry() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('revision',revision,'input',input,'canonicalIds',canonical_ids,
    'policeReviewUntil',to_char(police_review_until,'YYYY-MM-DD'))
  from public.entity_discovery_v2_registry where published_at <= now() order by published_at desc limit 1
$$;

create or replace function public.m3_discovery_claim(p_token uuid, p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  claimed jsonb;
begin
  if p_token is null or p_limit is null or p_limit not between 1 and 16 then
    raise exception 'M3_DISCOVERY_CLAIM_INVALID';
  end if;
  with candidates as (
    select job_id from public.entity_discovery_v2_queue
    where state = 'pending' and available_at <= clock_timestamp()
      and (lease_until is null or lease_until <= clock_timestamp())
    order by job_id limit p_limit for update skip locked
  ), leased as (
    update public.entity_discovery_v2_queue q set lease_token = p_token, lease_until = clock_timestamp() + interval '2 minutes'
    from candidates c where q.job_id = c.job_id returning q.*
  ), sources as (
    select l.job_id, l.source, l.record_id,
      case when l.source = 'articles' then (a.published_at at time zone 'UTC')::date::text
        when (d.metadata->>'publication_date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           and pg_input_is_valid(d.metadata->>'publication_date','date') then d.metadata->>'publication_date'
      end as source_date,
      case when a.id is not null then a.title || coalesce(E'\n\n' || a.content,'')
        when jsonb_typeof(d.pages->l.page_offset->'text') = 'string' then d.pages->l.page_offset->>'text'
      end as source_text,
      a.id is not null or d.source_key is not null as present
    from leased l
    left join public.articles a on l.source = 'articles' and a.id = l.article_id
    left join public.official_document_versions d on l.source = 'official_document_versions'
      and (d.source_key,d.native_id,d.raw_sha256,d.metadata_sha256,d.download_reference,d.parser_version)
        = (l.document_ref->>0,l.document_ref->>1,l.document_ref->>2,l.document_ref->>3,l.document_ref->>4,l.document_ref->>5)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'jobId', job_id::text, 'source',source, 'recordId',record_id, 'sourceDate',source_date,
      'text',case when octet_length(source_text) <= 65536 then source_text end,
      'error',case when not present then 'source_missing' when source_text is null then 'source_invalid'
        when octet_length(source_text) > 65536 then 'source_too_large' end
    ) order by job_id),'[]'::jsonb)
  into claimed from sources;
  return claimed;
end;
$$;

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

revoke all on function public.m3_discovery_registry(), public.m3_discovery_claim(uuid,integer), public.m3_discovery_finish(uuid,text,jsonb)
  from public, anon, authenticated, service_role, openpulse_discovery_worker;
grant execute on function public.m3_discovery_registry(), public.m3_discovery_claim(uuid,integer), public.m3_discovery_finish(uuid,text,jsonb)
  to openpulse_discovery_worker;
notify pgrst, 'reload schema';
commit;
