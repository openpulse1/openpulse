-- Bound passage lookups during complete-unit enrichment validation.
set lock_timeout = '5s';
create index knowledge_chunks_ingestion_batch_chunk_idx
  on public.knowledge_chunks (ingestion_batch_id, chunk_index);
