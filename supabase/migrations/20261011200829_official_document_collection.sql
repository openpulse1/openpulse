CREATE TABLE public.official_document_sources (
  source_key text NOT NULL CHECK (source_key IN ('govza-notices','madlanga-media')),
  native_id text NOT NULL CHECK (length(native_id) BETWEEN 1 AND 2048),
  metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata) = 'object'),
  metadata_sha256 text NOT NULL CHECK (metadata_sha256 ~ '^[a-f0-9]{64}$'),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  next_check_at timestamptz NOT NULL DEFAULT now(),
  last_checked_at timestamptz,
  error_code text CHECK (error_code IS NULL OR error_code = 'COLLECTION_FAILED'),
  PRIMARY KEY (source_key,native_id)
);
CREATE INDEX official_document_sources_due ON public.official_document_sources(source_key,next_check_at,native_id);
ALTER TABLE public.official_document_sources ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.official_document_sources FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.official_document_sources TO service_role;

CREATE TABLE public.official_document_versions (
  source_key text NOT NULL,
  native_id text NOT NULL,
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[a-f0-9]{64}$'),
  metadata_sha256 text NOT NULL CHECK (metadata_sha256 ~ '^[a-f0-9]{64}$'),
  download_reference text NOT NULL CHECK (length(download_reference) BETWEEN 1 AND 2048 AND download_reference NOT LIKE '%?token=%'),
  metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata) = 'object'),
  storage_bucket text NOT NULL CHECK (storage_bucket = 'official-source-archive'),
  storage_path text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 5 AND 20971520),
  pages jsonb NOT NULL CHECK (jsonb_typeof(pages) = 'array'),
  page_count integer CHECK (page_count BETWEEN 1 AND 500),
  text_sha256 text NOT NULL CHECK (text_sha256 ~ '^[a-f0-9]{64}$'),
  extraction_status text NOT NULL CHECK (extraction_status IN ('ready_for_review','ocr_required','extraction_failed')),
  parser_version text NOT NULL,
  collected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_key,native_id,raw_sha256,metadata_sha256,download_reference),
  FOREIGN KEY (source_key,native_id) REFERENCES public.official_document_sources(source_key,native_id),
  CHECK ((extraction_status = 'extraction_failed' AND page_count IS NULL AND pages = '[]'::jsonb)
    OR (extraction_status <> 'extraction_failed' AND page_count IS NOT NULL AND page_count = jsonb_array_length(pages))),
  CHECK (storage_path = 'sha256/' || raw_sha256 || '.pdf')
);
COMMENT ON TABLE public.official_document_versions IS 'Immutable full-source collection receipts pending review; never automatically published to knowledge chunks or reporting feeds.';
ALTER TABLE public.official_document_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.official_document_versions FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.official_document_versions TO service_role;

CREATE FUNCTION public.observe_official_documents(p_records jsonb) RETURNS integer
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
    next_check_at = CASE WHEN existing.metadata_sha256 IS DISTINCT FROM excluded.metadata_sha256
      THEN least(existing.next_check_at,now()) ELSE existing.next_check_at END;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;
REVOKE ALL ON FUNCTION public.observe_official_documents(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.observe_official_documents(jsonb) TO service_role;

INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
VALUES ('official-source-archive','official-source-archive',false,20971520,ARRAY['application/pdf']);
