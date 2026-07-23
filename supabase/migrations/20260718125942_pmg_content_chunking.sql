-- Chunking support for pmg_content: whole documents (hansard transcripts run
-- 100k-270k chars) are split into ~800-1200 char chunks at ingestion so
-- retrieval surfaces the relevant passage instead of the document head.
-- Existing single-document rows keep chunk_index 0 / total_chunks 1 and are
-- replaced in place when the ingester next runs.
-- Depends on 20260714000001_pmg_content.sql and 20260716000001_pmg_content_fts.sql
-- (the fts generated column is computed per row, so it applies to each chunk).

ALTER TABLE pmg_content ADD COLUMN IF NOT EXISTS chunk_index int DEFAULT 0;
ALTER TABLE pmg_content ADD COLUMN IF NOT EXISTS total_chunks int DEFAULT 1;
ALTER TABLE pmg_content DROP CONSTRAINT IF EXISTS pmg_content_pmg_id_content_type_key;
ALTER TABLE pmg_content ADD CONSTRAINT pmg_content_pmg_id_content_type_chunk_key
  UNIQUE (pmg_id, content_type, chunk_index);
