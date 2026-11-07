-- As on production: every RLS table service_role reads carries migration_service_role_access.
do $$
declare t record;
begin
  for t in select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
      and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname
        and p.policyname = 'migration_service_role_access') loop
    execute format('create policy migration_service_role_access on public.%I as permissive for all to service_role using (true) with check (true)', t.relname);
  end loop;
end $$;
