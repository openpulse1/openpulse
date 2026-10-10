-- Complete target evidence can exceed the ordinary Data API timeout for a
-- 500-chunk release unit. This read-only function remains service-role only.
-- Ordinary requests and browser-role timeouts keep their existing settings.
alter function public.document_release_fingerprint(text) set statement_timeout = '60s';
notify pgrst, 'reload schema';
