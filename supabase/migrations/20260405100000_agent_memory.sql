-- Migration: Agent memory system
-- Layer A: Session memory
-- Layer B: Long-term analytical memory
-- Plus: client_preferences, agent_query_log, narrative_history

-- ============================================================
-- TABLE 1: agent_sessions — conversational session memory
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_sessions (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  messages JSONB DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(client_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_sessions_client
  ON agent_sessions(client_id, updated_at DESC);

ALTER TABLE agent_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on agent_sessions"
  ON agent_sessions FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- TABLE 2: entity_daily_snapshots — analytical memory
-- ============================================================

CREATE TABLE IF NOT EXISTS entity_daily_snapshots (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,
  snapshot_date DATE NOT NULL,
  avg_sentiment NUMERIC(4,3),
  article_count INTEGER DEFAULT 0,
  active_narrative_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(entity_id, snapshot_date)
);

CREATE INDEX IF NOT EXISTS idx_entity_snapshots_date
  ON entity_daily_snapshots(entity_id, snapshot_date DESC);

ALTER TABLE entity_daily_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on entity_daily_snapshots"
  ON entity_daily_snapshots FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- TABLE 3: client_preferences — learned client behaviour
-- ============================================================

CREATE TABLE IF NOT EXISTS client_preferences (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE UNIQUE,
  watched_entity_ids UUID[] DEFAULT '{}',
  frequently_queried_topics TEXT[] DEFAULT '{}',
  preferred_entities TEXT[] DEFAULT '{}',
  updated_at TIMESTAMPTZ DEFAULT now(),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_client_preferences_client
  ON client_preferences(client_id);

ALTER TABLE client_preferences ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on client_preferences"
  ON client_preferences FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- TABLE 4: agent_query_log — detailed query analytics
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_query_log (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
  query TEXT NOT NULL,
  query_type TEXT DEFAULT 'retrieval',
  entities_referenced TEXT[] DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_query_log_client
  ON agent_query_log(client_id, created_at DESC);

ALTER TABLE agent_query_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on agent_query_log"
  ON agent_query_log FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- TABLE 5: narrative_history — long-term narrative tracking
-- ============================================================

CREATE TABLE IF NOT EXISTS narrative_history (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,
  narrative_tag TEXT NOT NULL,
  first_seen TIMESTAMPTZ DEFAULT now(),
  last_seen TIMESTAMPTZ DEFAULT now(),
  total_mentions INTEGER DEFAULT 1,
  peak_magnitude NUMERIC(4,2) DEFAULT 0,
  metadata JSONB DEFAULT '{}',
  UNIQUE(entity_id, narrative_tag)
);

CREATE INDEX IF NOT EXISTS idx_narrative_history_entity
  ON narrative_history(entity_id, last_seen DESC);

ALTER TABLE narrative_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on narrative_history"
  ON narrative_history FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
