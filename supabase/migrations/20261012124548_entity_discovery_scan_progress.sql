create table public.entity_discovery_scan_progress (
  source text primary key check (source in ('articles', 'knowledge_chunks', 'pmg_content')),
  after_id uuid,
  revision bigint not null default 0 check (revision >= 0),
  completed_sweeps bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.entity_discovery_scan_progress enable row level security;
revoke all on public.entity_discovery_scan_progress from public, anon, authenticated;
grant select, insert, update on public.entity_discovery_scan_progress to service_role;

-- Compare-and-swap prevents concurrent workers from skipping each other's pages.
create function public.advance_entity_discovery_scan(p_source text, p_revision bigint, p_after_id uuid)
returns boolean language plpgsql security invoker set search_path = pg_catalog, public as $$
declare affected integer;
begin
  insert into public.entity_discovery_scan_progress(source) values(p_source) on conflict do nothing;
  update public.entity_discovery_scan_progress
    set after_id = p_after_id, revision = revision + 1,
      completed_sweeps = completed_sweeps + case when p_after_id is null then 1 else 0 end,
      updated_at = now()
    where source = p_source and revision = p_revision;
  get diagnostics affected = row_count;
  return affected = 1;
end;
$$;
revoke all on function public.advance_entity_discovery_scan(text,bigint,uuid) from public, anon, authenticated;
grant execute on function public.advance_entity_discovery_scan(text,bigint,uuid) to service_role;
