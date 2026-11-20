ALTER TABLE public.official_document_sources ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);

CREATE TABLE public.scheduler_source_health (
  source text PRIMARY KEY,
  consecutive_failures integer NOT NULL CHECK (consecutive_failures >= 0)
);
ALTER TABLE public.scheduler_source_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scheduler_source_health FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.scheduler_source_health TO service_role;
CREATE POLICY scheduler_source_read ON public.scheduler_source_health FOR SELECT TO service_role USING (true);
CREATE POLICY scheduler_source_insert ON public.scheduler_source_health FOR INSERT TO service_role WITH CHECK (true);
CREATE POLICY scheduler_source_update ON public.scheduler_source_health FOR UPDATE TO service_role USING (true);

CREATE FUNCTION public.record_scheduler_source_health(p_source text, p_failed boolean)
RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  INSERT INTO public.scheduler_source_health AS h VALUES (p_source, p_failed::integer)
  ON CONFLICT (source) DO UPDATE SET consecutive_failures =
    CASE WHEN p_failed THEN h.consecutive_failures + 1 ELSE 0 END
  RETURNING consecutive_failures;
$$;
REVOKE ALL ON FUNCTION public.record_scheduler_source_health(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_scheduler_source_health(text, boolean) TO service_role;
CREATE OR REPLACE FUNCTION public.observe_official_documents(p_records jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE affected integer;
BEGIN
  IF jsonb_typeof(p_records) <> 'array' OR jsonb_array_length(p_records) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'OFFICIAL_OBSERVATIONS_INVALID';
  END IF;
  INSERT INTO public.official_document_sources AS existing(source_key,native_id,metadata,metadata_sha256)
  SELECT source_key,native_id,metadata,metadata_sha256
  FROM jsonb_to_recordset(p_records) AS rows(source_key text,native_id text,metadata jsonb,metadata_sha256 text)
  ON CONFLICT(source_key,native_id) DO UPDATE SET
    metadata = excluded.metadata, metadata_sha256 = excluded.metadata_sha256, last_seen_at = now(),
    next_check_at = CASE WHEN existing.consecutive_failures < 3 AND existing.metadata_sha256 IS DISTINCT FROM excluded.metadata_sha256
      THEN least(existing.next_check_at,now()) ELSE existing.next_check_at END;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;

NOTIFY pgrst, 'reload schema';
