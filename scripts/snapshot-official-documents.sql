-- Read-only snapshot of one official source's latest ready versions, the input of
-- scripts/prepare-official-chunk-inventory.py. Run inside a READ ONLY transaction:
--   psql -At -v source=govza-notices -f scripts/snapshot-official-documents.sql
select json_build_object(
  'read_only', current_setting('transaction_read_only'),
  'snapshot_at', now(),
  'versions', (select count(*) from official_document_versions where source_key = :'source'),
  'documents', coalesce(json_agg(d order by d.native_id), '[]'::json))
from (
  select s.source_key, s.native_id, s.metadata->>'title' as title,
         s.metadata->>'publication_date' as publication_date,
         s.metadata->>'source_url' as source_url, s.metadata->>'gazette_number' as gazette_number,
         s.metadata_sha256 as current_metadata_sha256,
         v.metadata_sha256, v.raw_sha256, v.storage_bucket, v.storage_path, v.size_bytes, v.pages,
         v.page_count, v.text_sha256, v.extraction_status, v.parser_version, v.collected_at,
         t.knowledge_title,
         (select count(*) from knowledge_chunks k where k.source_title = t.knowledge_title) as existing_title_rows
  from official_document_sources s
  -- Gazette titles repeat across notices, so their knowledge title carries the gazette
  -- number and date; scripts/prepare-official-chunk-inventory.py rebuilds and checks it.
  cross join lateral (select case when s.source_key = 'govza-notices'
    then (s.metadata->>'title') || ' (Government Gazette ' || (s.metadata->>'gazette_number') || ', '
         || (s.metadata->>'publication_date') || ')'
    else s.metadata->>'title' end as knowledge_title) t
  left join lateral (
    select * from official_document_versions v
    where v.source_key = s.source_key and v.native_id = s.native_id
    order by (v.extraction_status = 'ready_for_review') desc, v.collected_at desc limit 1
  ) v on true
  where s.source_key = :'source'
) d;
