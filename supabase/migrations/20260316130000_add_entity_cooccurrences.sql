-- Migration: Add entity co-occurrence tracking tables
-- Feature 2 of 5: Relational Sentiment / Co-occurrence

-- ============================================================
-- Table 1: entity_cooccurrences
-- ============================================================

CREATE TABLE IF NOT EXISTS entity_cooccurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid,
  source_type text NOT NULL DEFAULT 'rss',
  entity_a_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  entity_b_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  entity_a_role text NOT NULL DEFAULT 'mentioned',
  entity_b_role text NOT NULL DEFAULT 'mentioned',
  relationship_type text NOT NULL DEFAULT 'neutral',
  article_sentiment float,
  entity_a_sentiment float,
  entity_b_sentiment float,
  detected_at timestamptz DEFAULT now(),
  metadata jsonb DEFAULT '{}',

  -- Canonical ordering: always store lower UUID first to avoid duplicate pairs
  CONSTRAINT entity_cooccurrences_canonical_order CHECK (entity_a_id < entity_b_id),
  CONSTRAINT entity_cooccurrences_source_id_required CHECK (source_id IS NOT NULL)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_entity_a ON entity_cooccurrences(entity_a_id);
CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_entity_b ON entity_cooccurrences(entity_b_id);
CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_pair ON entity_cooccurrences(entity_a_id, entity_b_id);
CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_detected_at ON entity_cooccurrences(detected_at);
CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_relationship ON entity_cooccurrences(relationship_type);

-- RLS
ALTER TABLE entity_cooccurrences ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on entity_cooccurrences"
  ON entity_cooccurrences
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- Table 2: entity_relationship_summary (materialized aggregate)
-- ============================================================

CREATE TABLE IF NOT EXISTS entity_relationship_summary (
  entity_a_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  entity_b_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  co_occurrence_count integer DEFAULT 0,
  avg_relationship_sentiment float DEFAULT 0.0,
  dominant_relationship_type text DEFAULT 'neutral',
  last_seen timestamptz DEFAULT now(),
  first_seen timestamptz DEFAULT now(),
  PRIMARY KEY (entity_a_id, entity_b_id),
  CONSTRAINT entity_relationship_summary_canonical_order CHECK (entity_a_id < entity_b_id)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_entity_relationship_summary_b ON entity_relationship_summary(entity_b_id);
CREATE INDEX IF NOT EXISTS idx_entity_relationship_summary_last_seen ON entity_relationship_summary(last_seen);

-- RLS
ALTER TABLE entity_relationship_summary ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on entity_relationship_summary"
  ON entity_relationship_summary
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
