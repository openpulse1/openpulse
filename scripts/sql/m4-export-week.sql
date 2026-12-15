-- Set m4.week to the first SAST date. The exclusive upper bound is seven days later.
with bounds as (
  select day, day::timestamp at time zone 'Africa/Johannesburg' lo,
    (day+7)::timestamp at time zone 'Africa/Johannesburg' hi
  from (select current_setting('m4.week')::date as day) s
), decisions as (
  select d.* from public.entity_m4_decisions d,bounds where recorded_at>=lo and recorded_at<hi
), corrections as (
  select f.version_sha256 as digest,f.claim#>>'{data,action}' as action,
    (select count(*) from public.entity_reevaluation_queue q
      where q.triggered_by_kind='fact' and q.triggered_by_id=f.prior_version_sha256) as dependents
  from public.entity_m2_fact_versions f join public.entity_publication_receipts r on r.id=f.publication_hash
  cross join bounds where f.kind='correction' and r.created_at>=lo and r.created_at<hi
), daily as (
  select (saved_at at time zone 'Africa/Johannesburg')::date as day,sum(payload_bytes) bytes
  from public.entity_discovery_v2_mentions,bounds where saved_at>=lo and saved_at<hi group by 1
), impact as (
  select c.receipt,c.kind,count(*) as count,count(*) filter(where c.new_person is null) withdrawn
  from public.entity_m4_changes c join decisions d on d.digest=c.receipt group by 1,2
)
select jsonb_build_object(
  'start',day,
  'opening',(select count(*) from public.entity_m4_queue where opened_at<lo and (closed_at is null or closed_at>=lo)),
  'incoming',(select count(*) from public.entity_m4_queue where opened_at>=lo and opened_at<hi),
  'outgoing',(select count(*) from public.entity_m4_queue where closed_at>=lo and closed_at<hi),
  'remaining',(select count(*) from public.entity_m4_queue where opened_at<hi and (closed_at is null or closed_at>=hi)),
  'decisions',coalesce((select jsonb_agg(jsonb_build_object('action',action,'digest',digest,
    'accuracy',envelope#>>'{decision,accuracy}') order by recorded_at,digest) from decisions),'[]'),
  'impact',coalesce((select jsonb_agg(to_jsonb(i) order by receipt,kind) from impact i),'[]'),
  'publicationCorrections',coalesce((select jsonb_agg(to_jsonb(c) order by digest) from corrections c),'[]'),
  'days',(select jsonb_agg(jsonb_build_object('day',b.day+i,'bytes',coalesce(d.bytes,0)) order by i)
    from generate_series(0,6) i left join daily d on d.day=b.day+i)
) from bounds b;
