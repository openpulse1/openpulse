begin;
create table if not exists public.entity_research_jobs (
  id uuid primary key default gen_random_uuid(),
  scope_digest text not null check (scope_digest ~ '^[a-f0-9]{64}$'),
  request_digest text not null check (request_digest ~ '^[a-f0-9]{64}$'),
  request jsonb not null check (jsonb_typeof(request)='object' and octet_length(request::text)<=4096),
  state text not null default 'queued' check (state in ('queued','running','completed','held','failed')),
  queued_at timestamptz not null default now(),
  unique(scope_digest,request_digest)
);
alter table public.entity_research_jobs enable row level security;
revoke all on public.entity_research_jobs from public,anon,authenticated,service_role;
grant select,insert on public.entity_research_jobs to service_role;
create policy m6_jobs_read on public.entity_research_jobs for select to service_role using(true);
create policy m6_jobs_queue on public.entity_research_jobs for insert to service_role with check(state='queued');
notify pgrst,'reload schema';
commit;
