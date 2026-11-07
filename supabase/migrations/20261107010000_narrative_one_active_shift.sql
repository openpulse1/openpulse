-- Narrative detection failed for every run from 3 November 2026 08:10 UTC because four
-- entities (LGE 2026, the Electoral Commission, the MK Party and Geordin Hill-Lewis) each had
-- two active narrative shifts. detectShifts reads the active shift with maybeSingle(), which
-- errors on two rows, so those entities never completed and the run reported 503.
--
-- 1. Keep the newest active shift per entity and resolve the older ones. Rows are kept;
--    only is_active and resolved_at change, exactly as resolveActiveShifts does.
-- 2. Allow at most one active shift per entity from now on.

do $$
declare
  v_resolved integer;
begin
  with ranked as (
    select id,
           row_number() over (partition by entity_id order by detected_at desc nulls last, id desc) as position
    from public.narrative_shifts
    where is_active
  )
  update public.narrative_shifts s
     set is_active = false,
         resolved_at = now()
    from ranked r
   where s.id = r.id and r.position > 1;
  get diagnostics v_resolved = row_count;
  raise notice 'narrative_one_active_shift: resolved % older duplicate active shift(s)', v_resolved;
end
$$;

create unique index if not exists narrative_shifts_one_active_per_entity
  on public.narrative_shifts (entity_id)
  where is_active;

do $$
begin
  if exists (
    select 1 from public.narrative_shifts where is_active group by entity_id having count(*) > 1
  ) then
    raise exception 'NARRATIVE_DUPLICATE_ACTIVE_SHIFTS_REMAIN';
  end if;
end
$$;
