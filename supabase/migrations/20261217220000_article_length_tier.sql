-- New articles are measured on write. Existing rows remain null until backfilled.
begin;
set local lock_timeout = '3s';
alter table public.articles
  add column if not exists content_words integer,
  add column if not exists length_tier text;
do $$
begin
  if not exists (select from pg_constraint where conrelid='public.articles'::regclass
                 and conname='articles_length_tier_check') then
    alter table public.articles add constraint articles_length_tier_check
      check (length_tier in ('headline','medium','full')) not valid;
  end if;
end $$;

create or replace function entity_publication_internal.article_words(body text)
returns integer language sql immutable parallel safe set search_path = '' as $$
  select regexp_count(regexp_replace(coalesce(body,''), '<[^>]*>', ' ', 'g'), '[^[:space:]]+')
$$;
create or replace function entity_publication_internal.article_tier(words integer)
returns text language sql immutable strict parallel safe set search_path = '' as $$
  select case when words < 60 then 'headline' when words < 700 then 'medium' else 'full' end
$$;
create or replace function entity_publication_internal.set_article_length()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.content_words := entity_publication_internal.article_words(new.content);
  new.length_tier := entity_publication_internal.article_tier(new.content_words);
  return new;
end $$;
revoke all on function entity_publication_internal.article_words(text),
  entity_publication_internal.article_tier(integer), entity_publication_internal.set_article_length()
  from public, anon, authenticated, service_role;
create or replace trigger articles_set_length before insert or update of content on public.articles
  for each row execute function entity_publication_internal.set_article_length();

-- Separate claim endpoint keeps the original strict worker contract during rollout.
-- Read the tier and body in the same snapshot, including pre-backfill rows.
create or replace function public.m3_discovery_claim_tier(p_token uuid, p_limit integer) returns jsonb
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
      case when a.id is not null then coalesce(a.length_tier,
        entity_publication_internal.article_tier(entity_publication_internal.article_words(a.content))) end as tier,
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
      'lengthTier',tier, 'text',case when octet_length(source_text) <= 65536 then source_text end,
      'error',case when not present then 'source_missing' when source_text is null then 'source_invalid'
        when octet_length(source_text) > 65536 then 'source_too_large' end
    ) order by job_id),'[]'::jsonb)
  into claimed from sources;
  return claimed;
end;
$$;

-- Preserve M3 lease, charge, retention and error handling. Only v2.4 article
-- payloads may include a tier. Reject any resolved tuple in a weak record.
create or replace function public.m3_discovery_finish_tier(p_token uuid, p_revision text, p_results jsonb) returns jsonb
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
  -- Either migration order must share the M5 ceiling.
  if to_regprocedure('entity_publication_internal.m5_used(timestamp with time zone)') is not null then
    today_bytes := today_bytes + entity_publication_internal.m5_used(sast_midnight);
  end if;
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
         or (case when split_part(archived->>'extraction','+',1) = 'entity-extraction-v2.4' then
              job.source <> 'articles' or coalesce(archived->>'lengthTier','') not in ('headline','medium','full')
              or (archived->>'lengthTier' = 'headline' and exists (
                select from jsonb_array_elements(archived->'entries') e where e->>2 = '0'))
            else job.source = 'articles' or archived ? 'lengthTier' end)
         or archived - array['lengthTier','v','source','recordId','sourceDate','sourceSha256','extraction','entries','dropped'] <> '{}'::jsonb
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

revoke all on function public.m3_discovery_claim_tier(uuid,integer), public.m3_discovery_finish_tier(uuid,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.m3_discovery_claim_tier(uuid,integer), public.m3_discovery_finish_tier(uuid,text,jsonb) to openpulse_discovery_worker;
notify pgrst, 'reload schema';
commit;
