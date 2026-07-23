-- Keep only the most recent row per (source_title, chunk_index)
-- Deletes all duplicate chunks caused by repeated ingestion pipeline runs
DELETE FROM knowledge_chunks
WHERE id NOT IN (
  SELECT DISTINCT ON (source_title, chunk_index) id
  FROM knowledge_chunks
  ORDER BY source_title, chunk_index, created_at DESC
);
