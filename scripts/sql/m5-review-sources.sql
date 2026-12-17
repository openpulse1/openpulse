-- Private M4 file review. Run as the approved snapshot reader in the same
-- read-only transaction as m4-export-review.sql. Null is a hold.
with needed(pointer,digest) as (
  select split_part(e->>'pointer','#',1),e->>'digest'
    from public.entity_m4_groups g join public.entity_m4_queue q on q.id=g.ticket
    cross join lateral jsonb_array_elements(g.examples) e where q.closed_at is null and e ? 'run'
      and not exists(select from public.entity_m5_held h where h.run=e->>'run' and h.pointer=split_part(e->>'pointer','#',1))
  union
  select distinct c.pointer, a.digest from public.entity_m5_candidates c
    join public.entity_m5_records a using(run,pointer)
    join public.entity_m4_queue q on q.id in (c.review,c.sample) where q.closed_at is null
    and not exists(select from public.entity_m5_held h where h.run=c.run and h.pointer=c.pointer)
)
select case when bool_or(s.digest is distinct from n.digest or s.body ~ '([0-9][ .-]*){12}[0-9]')
  then null else coalesce(jsonb_agg(jsonb_build_object('source',split_part(n.pointer,'/',1),
    'recordId',split_part(n.pointer,'/',2),'text',s.body) order by n.pointer),'[]'::jsonb) end
from needed n left join entity_publication_internal.m5_sources s using(pointer);
