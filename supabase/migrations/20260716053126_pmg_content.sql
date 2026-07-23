-- PMG (Parliamentary Monitoring Group) content ingested from api.pmg.org.za.
-- Content is licensed CC BY 3.0 ZA — every row carries a source_attribution
-- that must be surfaced wherever this content appears in the product.
-- Meeting reports of the 13 premium National Assembly committees are only
-- ingested for pre-2025 dates (2025+ requires a paid PMG subscription);
-- is_premium_committee marks that historical content for later handling.

CREATE TABLE pmg_content (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pmg_id text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN
    ('committee-meeting', 'hansard', 'bill', 'question_reply',
     'committee-question', 'call-for-comment', 'daily-schedule',
     'tabled-committee-report')),
  title text,
  body text,
  committee_name text,
  is_premium_committee boolean DEFAULT false,
  published_at timestamptz,
  source_url text,
  source_attribution text DEFAULT 'Parliamentary Monitoring Group (pmg.org.za)',
  ingested_at timestamptz DEFAULT now(),
  UNIQUE (pmg_id, content_type)
);

CREATE INDEX pmg_content_type_idx ON pmg_content(content_type);
CREATE INDEX pmg_content_committee_idx ON pmg_content(committee_name);

ALTER TABLE pmg_content ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access on pmg_content"
  ON pmg_content FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
