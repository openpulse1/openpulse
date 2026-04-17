-- Enable pgvector
CREATE EXTENSION IF NOT EXISTS vector;

-- Add embedding column (vector(1536)) if missing
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'knowledge_base' AND column_name = 'embedding'
  ) THEN
    ALTER TABLE knowledge_base ADD COLUMN embedding vector(1536);
  END IF;
END $$;

-- Add new columns for the PDF pipeline; keep existing chunk_text/document_name intact
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS content TEXT;
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS section TEXT;
ALTER TABLE knowledge_base ADD COLUMN IF NOT EXISTS total_chunks INTEGER;

-- Vector similarity search RPC
CREATE OR REPLACE FUNCTION match_knowledge_base(
  query_embedding vector(1536),
  match_threshold float DEFAULT 0.5,
  match_count int DEFAULT 5
)
RETURNS TABLE (
  id uuid,
  content text,
  source text,
  source_type text,
  section text,
  similarity float
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    kb.id,
    COALESCE(kb.content, kb.chunk_text) AS content,
    COALESCE(kb.source, kb.document_name) AS source,
    COALESCE(kb.source_type, kb.document_type) AS source_type,
    kb.section,
    1 - (kb.embedding <=> query_embedding) AS similarity
  FROM knowledge_base kb
  WHERE kb.embedding IS NOT NULL
    AND 1 - (kb.embedding <=> query_embedding) > match_threshold
  ORDER BY kb.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;

CREATE INDEX IF NOT EXISTS knowledge_base_embedding_idx
  ON knowledge_base USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);
