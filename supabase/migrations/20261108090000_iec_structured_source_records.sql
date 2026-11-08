-- Immutable, review-bound editions of structured IEC evidence, separate from document chunks.
CREATE TABLE public.iec_source_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prepared_sha256 text NOT NULL UNIQUE CHECK (prepared_sha256 ~ '^[0-9a-f]{64}$'),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  dataset_key text NOT NULL CHECK (length(dataset_key) BETWEEN 1 AND 160),
  dataset_kind text NOT NULL CHECK (dataset_kind IN ('nominations','stations','mobile_stops','timetable','funding','report_observations')),
  source_url text NOT NULL CHECK (source_url ~ '^https://'),
  source_pages integer NOT NULL CHECK (source_pages > 0),
  expected_records integer NOT NULL CHECK (expected_records > 0),
  expected_set_sha256 text NOT NULL CHECK (expected_set_sha256 ~ '^[0-9a-f]{64}$'),
  review_receipt_sha256 text NOT NULL CHECK (review_receipt_sha256 ~ '^[0-9a-f]{64}$'),
  descriptor jsonb NOT NULL CHECK (jsonb_typeof(descriptor) = 'object'),
  status text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged','published')),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);

CREATE TABLE public.iec_source_records (
  version_id uuid NOT NULL REFERENCES public.iec_source_versions(id),
  record_id text NOT NULL CHECK (record_id ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  record_text text NOT NULL CHECK (octet_length(record_text) BETWEEN 2 AND 1048576),
  record_sha256 text NOT NULL CHECK (record_sha256 ~ '^[0-9a-f]{64}$'),
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object' AND body = record_text::jsonb),
  PRIMARY KEY (version_id, record_id),
  CHECK (body->>'record_id' = record_id),
  CHECK (body->>'kind' IN ('nomination','station','mobile_stop','event','donation','balance','table_row','figure_record')),
  CHECK (body ? 'values' AND body ? 'evidence' AND body ? 'physical_page'),
  CHECK ((body->>'physical_page')::integer > 0)
);
CREATE INDEX iec_source_versions_dataset ON public.iec_source_versions(dataset_key, status);
CREATE INDEX iec_source_records_kind ON public.iec_source_records(version_id, (body->>'kind'));
CREATE INDEX iec_source_records_ward ON public.iec_source_records(version_id, (body->>'ward'));
CREATE INDEX iec_source_records_vd ON public.iec_source_records(version_id, (body->>'voting_district'));
CREATE INDEX iec_source_records_party ON public.iec_source_records(version_id, (body->>'party'));
CREATE INDEX iec_source_records_municipality ON public.iec_source_records(version_id, (body->>'municipality'));
ALTER TABLE public.iec_source_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.iec_source_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.iec_source_versions, public.iec_source_records FROM PUBLIC, anon, authenticated;
-- Remove broad default grants before assigning the exact staging privileges.
REVOKE ALL ON public.iec_source_versions, public.iec_source_records FROM service_role;
GRANT SELECT, INSERT, UPDATE ON public.iec_source_versions TO service_role;
GRANT SELECT, INSERT ON public.iec_source_records TO service_role;

-- Azure's service_role does not bypass RLS; each granted command needs a policy.
CREATE POLICY iec_source_versions_service_role_select
  ON public.iec_source_versions FOR SELECT TO service_role USING (true);
CREATE POLICY iec_source_versions_service_role_insert
  ON public.iec_source_versions FOR INSERT TO service_role WITH CHECK (true);
CREATE POLICY iec_source_versions_service_role_update
  ON public.iec_source_versions FOR UPDATE TO service_role USING (true) WITH CHECK (true);
CREATE POLICY iec_source_records_service_role_select
  ON public.iec_source_records FOR SELECT TO service_role USING (true);
CREATE POLICY iec_source_records_service_role_insert
  ON public.iec_source_records FOR INSERT TO service_role WITH CHECK (true);

CREATE FUNCTION public.stage_iec_source_records(p_version uuid, p_records jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp AS $$
DECLARE v public.iec_source_versions; item jsonb; raw text; parsed jsonb; previous text; inserted integer := 0;
BEGIN
  SELECT * INTO STRICT v FROM public.iec_source_versions WHERE id = p_version FOR UPDATE;
  IF jsonb_typeof(p_records) <> 'array' OR jsonb_array_length(p_records) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'INVALID_RECORD_BATCH';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    IF jsonb_typeof(item) <> 'string' THEN RAISE EXCEPTION 'RECORD_TEXT_REQUIRED'; END IF;
    raw := item #>> '{}'; parsed := raw::jsonb;
    IF jsonb_typeof(parsed) <> 'object' OR NOT (parsed ?& ARRAY['record_id','kind','physical_page','values','evidence'])
      OR coalesce((parsed->>'physical_page')::integer, 0) NOT BETWEEN 1 AND v.source_pages
      OR parsed->>'record_id' IS NULL OR parsed->>'kind' IS NULL
      OR parsed->>'source_sha256' IS DISTINCT FROM v.source_sha256
      OR jsonb_typeof(parsed->'values') <> 'object' OR jsonb_typeof(parsed->'evidence') <> 'object'
      OR parsed->'evidence' = '{}'::jsonb THEN RAISE EXCEPTION 'INVALID_SOURCE_RECORD'; END IF;
    IF NOT (CASE v.dataset_kind
      WHEN 'nominations' THEN parsed->>'kind' = 'nomination'
      WHEN 'stations' THEN parsed->>'kind' = 'station'
      WHEN 'mobile_stops' THEN parsed->>'kind' = 'mobile_stop'
      WHEN 'timetable' THEN parsed->>'kind' = 'event'
      WHEN 'funding' THEN parsed->>'kind' IN ('donation','balance')
      WHEN 'report_observations' THEN parsed->>'kind' IN ('table_row','figure_record')
      ELSE false END) THEN RAISE EXCEPTION 'RECORD_KIND_MISMATCH'; END IF;
    SELECT record_text INTO previous FROM public.iec_source_records WHERE version_id=p_version AND record_id=parsed->>'record_id';
    IF FOUND THEN
      IF previous <> raw THEN RAISE EXCEPTION 'IMMUTABLE_RECORD_CONFLICT'; END IF;
    ELSE
      IF v.status <> 'staged' THEN RAISE EXCEPTION 'VERSION_ALREADY_PUBLISHED'; END IF;
      INSERT INTO public.iec_source_records(version_id,record_id,record_text,record_sha256,body)
      VALUES(p_version,parsed->>'record_id',raw,encode(digest(convert_to(raw,'UTF8'),'sha256'),'hex'),parsed);
      inserted := inserted+1;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM public.iec_source_records WHERE version_id=p_version) > v.expected_records THEN
    RAISE EXCEPTION 'EXCESS_SOURCE_RECORDS';
  END IF;
  RETURN inserted;
END $$;

CREATE FUNCTION public.publish_iec_source_version(p_version uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp AS $$
DECLARE v public.iec_source_versions; actual_count bigint; actual_hash text;
BEGIN
  SELECT * INTO STRICT v FROM public.iec_source_versions WHERE id=p_version FOR UPDATE;
  SELECT count(*), encode(digest(convert_to(string_agg(record_id||':'||record_sha256,E'\n' ORDER BY record_id COLLATE "C"),'UTF8'),'sha256'),'hex')
    INTO actual_count,actual_hash FROM public.iec_source_records WHERE version_id=p_version;
  IF actual_count <> v.expected_records OR actual_hash IS DISTINCT FROM v.expected_set_sha256 THEN
    RAISE EXCEPTION 'INCOMPLETE_OR_CHANGED_SOURCE_VERSION';
  END IF;
  UPDATE public.iec_source_versions SET status='published',published_at=coalesce(published_at,now()) WHERE id=p_version;
END $$;
REVOKE ALL ON FUNCTION public.stage_iec_source_records(uuid,jsonb), public.publish_iec_source_version(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stage_iec_source_records(uuid,jsonb), public.publish_iec_source_version(uuid) TO service_role;

-- Enforce the same invariants for direct administrative DML as for RPC calls.
CREATE FUNCTION public.guard_iec_source_record()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp AS $$
DECLARE v public.iec_source_versions;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'IMMUTABLE_SOURCE_RECORD'; END IF;
  SELECT * INTO STRICT v FROM public.iec_source_versions WHERE id=NEW.version_id FOR UPDATE;
  IF v.status <> 'staged' THEN RAISE EXCEPTION 'VERSION_ALREADY_PUBLISHED'; END IF;
  IF NEW.body->>'source_sha256' IS DISTINCT FROM v.source_sha256
    OR coalesce((NEW.body->>'physical_page')::integer,0) NOT BETWEEN 1 AND v.source_pages
    OR NEW.body->>'record_id' IS DISTINCT FROM NEW.record_id
    OR jsonb_typeof(NEW.body->'values') IS DISTINCT FROM 'object'
    OR jsonb_typeof(NEW.body->'evidence') IS DISTINCT FROM 'object'
    OR NEW.body->'evidence' = '{}'::jsonb THEN RAISE EXCEPTION 'INVALID_SOURCE_RECORD'; END IF;
  IF NOT coalesce((CASE v.dataset_kind
      WHEN 'nominations' THEN NEW.body->>'kind' = 'nomination'
      WHEN 'stations' THEN NEW.body->>'kind' = 'station'
      WHEN 'mobile_stops' THEN NEW.body->>'kind' = 'mobile_stop'
      WHEN 'timetable' THEN NEW.body->>'kind' = 'event'
      WHEN 'funding' THEN NEW.body->>'kind' IN ('donation','balance')
      WHEN 'report_observations' THEN NEW.body->>'kind' IN ('table_row','figure_record')
      ELSE false END),false) THEN RAISE EXCEPTION 'RECORD_KIND_MISMATCH'; END IF;
  NEW.record_sha256 := encode(digest(convert_to(NEW.record_text,'UTF8'),'sha256'),'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER guard_iec_source_record BEFORE INSERT OR UPDATE OR DELETE ON public.iec_source_records
  FOR EACH ROW EXECUTE FUNCTION public.guard_iec_source_record();

CREATE FUNCTION public.guard_iec_source_version()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp AS $$
DECLARE actual_count bigint; actual_hash text;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_SOURCE_VERSION'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'staged' OR NEW.published_at IS NOT NULL THEN RAISE EXCEPTION 'VERSION_MUST_START_STAGED'; END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW)-'status'-'published_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'published_at')
    OR (OLD.status='published' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'IMMUTABLE_SOURCE_VERSION';
  END IF;
  IF NEW.status='published' THEN
    SELECT count(*),encode(digest(convert_to(string_agg(record_id||':'||record_sha256,E'\n' ORDER BY record_id COLLATE "C"),'UTF8'),'sha256'),'hex')
      INTO actual_count,actual_hash FROM public.iec_source_records WHERE version_id=NEW.id;
    IF actual_count <> NEW.expected_records OR actual_hash IS DISTINCT FROM NEW.expected_set_sha256 THEN
      RAISE EXCEPTION 'INCOMPLETE_OR_CHANGED_SOURCE_VERSION';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_iec_source_version BEFORE INSERT OR UPDATE OR DELETE ON public.iec_source_versions
  FOR EACH ROW EXECUTE FUNCTION public.guard_iec_source_version();
REVOKE ALL ON FUNCTION public.guard_iec_source_record(), public.guard_iec_source_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_iec_source_record(), public.guard_iec_source_version() TO service_role;
