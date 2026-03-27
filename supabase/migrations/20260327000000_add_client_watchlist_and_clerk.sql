-- Migration: Add client_watchlist table and clerk_user_id to clients
-- Enables watchlist management independent of alerts

-- Add clerk_user_id to clients for Clerk auth lookup
DO $$ BEGIN
  ALTER TABLE clients ADD COLUMN clerk_user_id text UNIQUE;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_clients_clerk_user_id ON clients(clerk_user_id);

-- client_watchlist — tracks which entities a client is monitoring
CREATE TABLE IF NOT EXISTS client_watchlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  entity_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  UNIQUE (client_id, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_client_watchlist_client ON client_watchlist(client_id);
CREATE INDEX IF NOT EXISTS idx_client_watchlist_entity ON client_watchlist(entity_id);

ALTER TABLE client_watchlist ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on client_watchlist"
  ON client_watchlist FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
