-- Set m4.person to the reviewed person UUID. Null destinations explicitly withdraw.
-- Evidence is mandatory for each outcome. The apply function repeats the complete walk.
with plan as (
select coalesce(jsonb_agg(jsonb_build_object('kind',dependent_kind,'id',dependent_id,
  'to',null,'evidence','') order by dependent_kind,dependent_id),'[]') data
from public.entity_dependents_complete('entity',current_setting('m4.person')::uuid::text)
)
select case when data::text ~ '(^|[^[:alnum:]])([0-9][[:space:].-]*){12}[0-9]([^[:alnum:]]|$)'
  then null else data end from plan;
