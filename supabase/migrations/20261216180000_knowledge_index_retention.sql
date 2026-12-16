-- Apply after 20261216090000_knowledge_index.sql. One batch per clean reconciliation.
create or replace function public.prune_knowledge_index_changes()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  removed integer;
begin
  -- Serialize with cursor creation and checkpoint updates. A missing minimum
  -- makes the predicate unknown. Keep the slowest checkpoint itself.
  lock table public.knowledge_index_state in share mode;
  with expired as (
    select seq from public.knowledge_index_changes
    where seq < (select min(last_seq) from public.knowledge_index_state)
      and at < statement_timestamp() - interval '168 hours'
    order by seq limit 1000
  )
  delete from public.knowledge_index_changes c using expired e where c.seq = e.seq;
  get diagnostics removed = row_count;
  return removed;
end $$;
revoke all on function public.prune_knowledge_index_changes() from public, anon, authenticated;
grant execute on function public.prune_knowledge_index_changes() to service_role;
notify pgrst, 'reload schema';
