-- Atomic promotion maintains vector and text indexes for up to 500 chunks.
-- PostgREST hoists this function setting to its RPC transaction; ordinary
-- requests retain their existing timeout and the service-only grants remain.
alter function public.promote_staged_document(uuid) set statement_timeout = '120s';
notify pgrst, 'reload schema';
