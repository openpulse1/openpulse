-- Narrative Shift Detection: new table + temporal_baselines additions

-- narrative_shifts table
CREATE TABLE IF NOT EXISTS narrative_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid REFERENCES entities(id) ON DELETE CASCADE NOT NULL,
  detected_at timestamptz DEFAULT now(),
  shift_type text NOT NULL CHECK (shift_type IN (
    'spike_negative', 'spike_positive',
    'reversal_positive', 'reversal_negative',
    'sustained_decline', 'sustained_recovery'
  )),
  magnitude numeric(4,2) NOT NULL,
  baseline_score numeric(4,2) NOT NULL,
  current_score numeric(4,2) NOT NULL,
  narrative_tag text,
  source_count integer DEFAULT 0,
  sample_article_ids uuid[] DEFAULT '{}',
  is_active boolean DEFAULT true,
  resolved_at timestamptz,
  metadata jsonb DEFAULT '{}'
);

-- Enable RLS
ALTER TABLE narrative_shifts ENABLE ROW LEVEL SECURITY;

-- RLS policy: service role can do everything
CREATE POLICY "Service role full access on narrative_shifts"
  ON narrative_shifts FOR ALL
  USING (true) WITH CHECK (true);

-- Indexes for common queries
CREATE INDEX IF NOT EXISTS idx_narrative_shifts_entity_id ON narrative_shifts(entity_id);
CREATE INDEX IF NOT EXISTS idx_narrative_shifts_active ON narrative_shifts(is_active) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS idx_narrative_shifts_detected_at ON narrative_shifts(detected_at DESC);

-- Add columns to temporal_baselines if not present
ALTER TABLE temporal_baselines
  ADD COLUMN IF NOT EXISTS stddev_score numeric(4,2) DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS shift_threshold numeric(4,2) DEFAULT 1.50;
