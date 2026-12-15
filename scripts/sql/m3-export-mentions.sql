-- Use both SELECTs in the same repeatable read, read only transaction.
-- Optional session bounds m3.start_day (inclusive), m3.end_day (exclusive), SAST.
with saved as (
  select job_id, registry_revision, payload, payload_bytes,
    (saved_at at time zone 'Africa/Johannesburg')::date as day
  from public.entity_discovery_v2_mentions
  where saved_at >= coalesce(current_setting('m3.start_day',true)::date,'-infinity')::timestamp at time zone 'Africa/Johannesburg'
    and saved_at < coalesce(current_setting('m3.end_day',true)::date,'infinity')::timestamp at time zone 'Africa/Johannesburg'
), export as (
  select jsonb_build_object(
    'rows', (select jsonb_agg(jsonb_build_object('job',job_id::text,'revision',registry_revision,
      'payload',payload,'bytes',payload_bytes,'day',day) order by job_id) from saved),
    'registries', (select jsonb_agg(jsonb_build_object('revision',revision,'input',input,
      'canonicalIds',canonical_ids,'policeReviewUntil',police_review_until) order by revision)
      from public.entity_discovery_v2_registry where revision in (select registry_revision from saved))
  ) as data
)
select case when data::text ~ '(^|[^[:alnum:]])([0-9][[:space:]-]*){12}[0-9]([^[:alnum:]]|$)'
  then null else data end from export;
