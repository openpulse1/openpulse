-- Capture of the production `access_requests` table as applied directly to the
-- production database. This migration documents existing production state so
-- the repository can reproduce it without adding privileges or relationships
-- that are not present live.

CREATE TABLE IF NOT EXISTS public.access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL,
  organisation text,
  role_title text,
  intended_use text NOT NULL,
  source text,
  status text NOT NULL DEFAULT 'pending',
  clerk_user_id text,
  client_id uuid,
  admin_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT access_requests_name_length_check
    CHECK (char_length(name) <= 120),
  CONSTRAINT access_requests_email_length_check
    CHECK (char_length(email) <= 180),
  CONSTRAINT access_requests_organisation_length_check
    CHECK (organisation IS NULL OR char_length(organisation) <= 180),
  CONSTRAINT access_requests_role_title_length_check
    CHECK (role_title IS NULL OR char_length(role_title) <= 120),
  CONSTRAINT access_requests_intended_use_length_check
    CHECK (char_length(intended_use) <= 1000),
  CONSTRAINT access_requests_source_length_check
    CHECK (source IS NULL OR char_length(source) <= 80),
  CONSTRAINT access_requests_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'contacted'))
);

CREATE INDEX IF NOT EXISTS access_requests_email_lower_idx
  ON public.access_requests (lower(email));

CREATE INDEX IF NOT EXISTS access_requests_status_idx
  ON public.access_requests (status);

CREATE INDEX IF NOT EXISTS access_requests_created_at_idx
  ON public.access_requests (created_at DESC);

ALTER TABLE public.access_requests ENABLE ROW LEVEL SECURITY;

-- Live RLS policy snapshot: no policies.
-- Live table grant snapshot (documented only; intentionally not recreated):
--   postgres, service_role: DELETE, INSERT, MAINTAIN, REFERENCES, SELECT,
--   TRIGGER, TRUNCATE, UPDATE.
-- Live function grant snapshot for `set_access_requests_updated_at()`:
--   PUBLIC, anon, authenticated, postgres, service_role: EXECUTE.
-- Phase C owns the intended least-privilege grant model.

CREATE OR REPLACE FUNCTION public.set_access_requests_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

DROP TRIGGER IF EXISTS set_access_requests_updated_at ON public.access_requests;
CREATE TRIGGER set_access_requests_updated_at
  BEFORE UPDATE ON public.access_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_access_requests_updated_at();
