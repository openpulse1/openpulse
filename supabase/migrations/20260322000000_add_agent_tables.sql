-- ============================================================
-- TABLE 1: agent_queries
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  query_text text NOT NULL,
  detected_entity_ids jsonb DEFAULT '[]',
  response_preview text,
  tokens_used integer,
  model_used text DEFAULT 'claude-sonnet-4-6',
  web_search_used boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);

ALTER TABLE agent_queries ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role access agent_queries"
  ON agent_queries FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE INDEX IF NOT EXISTS idx_agent_queries_client_id ON agent_queries (client_id);
CREATE INDEX IF NOT EXISTS idx_agent_queries_created_at ON agent_queries (created_at);

-- ============================================================
-- TABLE 2: knowledge_base
-- ============================================================

CREATE TABLE IF NOT EXISTS knowledge_base (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_name text NOT NULL,
  document_type text,
  chunk_index integer,
  chunk_text text NOT NULL,
  source_url text,
  auto_fetched boolean DEFAULT false,
  last_updated timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now()
);

ALTER TABLE knowledge_base ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role access knowledge_base"
  ON knowledge_base FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE INDEX IF NOT EXISTS idx_kb_fts ON knowledge_base
  USING GIN (to_tsvector('english', chunk_text));

-- ============================================================
-- TABLE 3: client_memory
-- ============================================================

CREATE TABLE IF NOT EXISTS client_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  memory_key text NOT NULL,
  memory_value text NOT NULL,
  created_by text DEFAULT 'agent',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  UNIQUE (client_id, memory_key)
);

ALTER TABLE client_memory ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role access client_memory"
  ON client_memory FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE INDEX IF NOT EXISTS idx_client_memory_client_id ON client_memory (client_id);
