-- Add unique constraint on (document_name, chunk_index) to support upsert
-- First deduplicate any existing rows keeping the most recent
DELETE FROM knowledge_base a
USING knowledge_base b
WHERE a.document_name = b.document_name
  AND a.chunk_index = b.chunk_index
  AND a.created_at < b.created_at;

CREATE UNIQUE INDEX IF NOT EXISTS uq_kb_document_chunk
  ON knowledge_base (document_name, chunk_index);
