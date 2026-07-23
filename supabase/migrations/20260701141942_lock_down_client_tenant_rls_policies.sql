-- Remove permissive public "USING (true)" policies from client-private tables.
-- App accesses these via service_role server-side, which retains full access
-- (explicit policy + BYPASSRLS). After this, anon/authenticated cannot reach
-- client data directly through PostgREST.

-- clients
drop policy if exists "Client owns data" on public.clients;

-- client_preferences
drop policy if exists "Client preferences" on public.client_preferences;

-- client_watchlist
drop policy if exists "Client watchlist" on public.client_watchlist;

-- agent_query_log
drop policy if exists "Client query log" on public.agent_query_log;

-- agent_sessions
drop policy if exists "Client agent sessions" on public.agent_sessions;

-- alert_events
drop policy if exists "Client alert events" on public.alert_events;

-- alerts: drop permissive ALL + cross-client authenticated read, add real service_role policy
drop policy if exists "Client alerts" on public.alerts;
drop policy if exists "authenticated_read_alerts" on public.alerts;
create policy "Service role full access on alerts"
  on public.alerts for all to public
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

-- agent_feedback: only had a permissive policy; replace with service_role
drop policy if exists "Client feedback" on public.agent_feedback;
create policy "Service role full access on agent_feedback"
  on public.agent_feedback for all to public
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

-- narrative_shifts: monitoring data. keep public SELECT, fix the mislabeled
-- write-open policy so only service_role can write.
drop policy if exists "Service role full access on narrative_shifts" on public.narrative_shifts;
create policy "Service role full access on narrative_shifts"
  on public.narrative_shifts for all to public
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');
