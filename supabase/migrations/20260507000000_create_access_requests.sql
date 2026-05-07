-- Store public and signed-in access/onboarding requests.
-- Service-role API routes insert rows; no public table reads are allowed.

CREATE TABLE IF NOT EXISTS access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL,
  organisation text,
  role_title text,
  intended_use text NOT NULL,
  source text,
  status text NOT NULL DEFAULT 'pending',
  clerk_user_id text,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  admin_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT access_requests_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'contacted'))
);

CREATE INDEX IF NOT EXISTS idx_access_requests_email_lower
  ON access_requests (lower(email));

CREATE INDEX IF NOT EXISTS idx_access_requests_status
  ON access_requests (status);

CREATE INDEX IF NOT EXISTS idx_access_requests_created_at
  ON access_requests (created_at DESC);

ALTER TABLE access_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on access_requests" ON access_requests;
CREATE POLICY "Service role full access on access_requests"
  ON access_requests FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP TRIGGER IF EXISTS trigger_access_requests_updated_at ON access_requests;
CREATE TRIGGER trigger_access_requests_updated_at
  BEFORE UPDATE ON access_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
