-- Migration: Alert thresholds per client
-- Feature 4 of 5: Per-client, per-entity alert configuration

-- ============================================================
-- Table 1: clients
-- ============================================================

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  plan text DEFAULT 'tier1',
  is_active boolean DEFAULT true,
  entity_limit integer DEFAULT 5,
  created_at timestamptz DEFAULT now(),
  metadata jsonb DEFAULT '{}'
);

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on clients"
  ON clients FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ============================================================
-- Table 2: Extend existing alerts table with client alert config
-- ============================================================

-- Add new columns to existing alerts table (IF NOT EXISTS via DO blocks)
DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN client_id uuid REFERENCES clients(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN alert_name text NOT NULL DEFAULT 'Unnamed Alert';
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN condition_type text NOT NULL DEFAULT 'sentiment_below';
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN window_hours integer DEFAULT 24;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN is_active boolean DEFAULT true;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN delivery_email text;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN delivery_webhook text;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN last_triggered_at timestamptz;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN trigger_count integer DEFAULT 0;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE alerts ADD COLUMN cooldown_minutes integer DEFAULT 60;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

-- Indexes on new columns
CREATE INDEX IF NOT EXISTS idx_alerts_client ON alerts(client_id);
CREATE INDEX IF NOT EXISTS idx_alerts_condition ON alerts(condition_type);
CREATE INDEX IF NOT EXISTS idx_alerts_is_active ON alerts(is_active);

-- ============================================================
-- Table 3: alert_events — full alert history log
-- ============================================================

CREATE TABLE IF NOT EXISTS alert_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id uuid REFERENCES alerts(id) ON DELETE CASCADE,
  entity_id uuid REFERENCES entities(id),
  triggered_at timestamptz DEFAULT now(),
  condition_type text,
  threshold_value float,
  actual_value float,
  narrative_context text,
  article_count integer,
  delivery_status text DEFAULT 'pending',
  delivery_error text,
  metadata jsonb DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_alert_events_alert ON alert_events(alert_id);
CREATE INDEX IF NOT EXISTS idx_alert_events_entity ON alert_events(entity_id);
CREATE INDEX IF NOT EXISTS idx_alert_events_triggered ON alert_events(triggered_at);
CREATE INDEX IF NOT EXISTS idx_alert_events_status ON alert_events(delivery_status);

ALTER TABLE alert_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on alert_events"
  ON alert_events FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
