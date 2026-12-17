-- Open items only. Resolve candidate display names without copying source text.
with rows as (
  select q.id,q.last_receipt as previous,q.item,q.opened_at,
    g.occurrences, (select jsonb_agg(e->>'pointer' order by i)
      from jsonb_array_elements(g.examples) with ordinality v(e,i)) examples,
    coalesce((select jsonb_agg(jsonb_build_object('id',e.id,'name',e.name) order by e.id)
      from public.entities e where e.type='person' and q.item->'candidates' ? e.id::text),'[]') candidates
  from public.entity_m4_queue q left join public.entity_m4_groups g on g.ticket=q.id where q.closed_at is null
), result as (
  select coalesce(jsonb_agg(to_jsonb(r)-'opened_at' order by opened_at,id),'[]') data from rows r
)
select case when data::text ~ '(^|[^[:alnum:]])([0-9][[:space:].-]*){12}[0-9]([^[:alnum:]]|$)'
  then null else data end from result;
