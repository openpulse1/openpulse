-- Preserve failed extraction receipts while permitting an independently versioned recovery.
ALTER TABLE public.official_document_versions DROP CONSTRAINT official_document_versions_pkey;
ALTER TABLE public.official_document_versions ADD PRIMARY KEY
  (source_key,native_id,raw_sha256,metadata_sha256,download_reference,parser_version);

UPDATE public.official_document_sources AS source SET next_check_at=least(next_check_at,first_seen_at-interval '1 second')
WHERE error_code='COLLECTION_FAILED' OR EXISTS (
  SELECT 1 FROM public.official_document_versions AS version
  WHERE version.source_key=source.source_key AND version.native_id=source.native_id
    AND version.extraction_status='extraction_failed' AND version.parser_version='pdfjs-physical-pages-v1'
);
