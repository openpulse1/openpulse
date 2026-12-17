-- Private triage supplement. M4 answers never grant blanket approval.
select g.ticket,g.occurrences,g.examples
from public.entity_m5_groups g join public.entity_m4_queue q on q.id=g.ticket
where q.closed_at is null order by g.ticket;
