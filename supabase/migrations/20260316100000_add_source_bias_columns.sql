-- Source Bias Tagging: add credibility/lean/weight columns to rss_feeds
-- and weight column to sentiment_scores

-- rss_feeds: source bias metadata
ALTER TABLE rss_feeds
  ADD COLUMN IF NOT EXISTS credibility_tier integer DEFAULT 2,
  ADD COLUMN IF NOT EXISTS political_lean numeric(3,2) DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS source_weight numeric(4,3) DEFAULT 0.600;

-- sentiment_scores: per-score weight from source
ALTER TABLE sentiment_scores
  ADD COLUMN IF NOT EXISTS weight numeric(4,3) DEFAULT 1.000;

-- Update existing feeds with curated bias values
-- Tier 1 nationals
UPDATE rss_feeds SET credibility_tier = 1, political_lean = -0.10, source_weight = 0.900
  WHERE url ILIKE '%dailymaverick.co.za/dmrss%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.900
  WHERE url ILIKE '%ewn.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = -0.20, source_weight = 0.850
  WHERE url = 'https://mg.co.za/feed/';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.800
  WHERE url ILIKE '%sabcnews.com/sabcnews/politics/feed%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.800
  WHERE url ILIKE '%timeslive.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.10, source_weight = 0.800
  WHERE url ILIKE '%businessday.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.900
  WHERE url ILIKE '%polity.org.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.20, source_weight = 0.750
  WHERE url ILIKE '%politicsweb.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.30, source_weight = 0.600
  WHERE url ILIKE '%gov.za%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = 0.15, source_weight = 0.650
  WHERE url ILIKE '%citizen.co.za%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = 0.00, source_weight = 0.600
  WHERE url ILIKE '%heraldlive.co.za%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = -0.10, source_weight = 0.650
  WHERE url ILIKE '%sowetan%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = 0.05, source_weight = 0.650
  WHERE url ILIKE '%businesstech.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = -0.15, source_weight = 0.750
  WHERE url ILIKE '%dailymaverick.co.za/opinionista%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = -0.20, source_weight = 0.850
  WHERE url ILIKE '%mg.co.za/section/politics%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.800
  WHERE url ILIKE '%news24.com%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = 0.00, source_weight = 0.600
  WHERE url ILIKE '%iol.co.za%';

UPDATE rss_feeds SET credibility_tier = 1, political_lean = -0.20, source_weight = 0.800
  WHERE url ILIKE '%groundup.org.za%';

UPDATE rss_feeds SET credibility_tier = 2, political_lean = 0.00, source_weight = 0.500
  WHERE url ILIKE '%dailysun.co.za%';

-- SABC general feed (not politics-specific)
UPDATE rss_feeds SET credibility_tier = 1, political_lean = 0.00, source_weight = 0.800
  WHERE url = 'https://www.sabcnews.com/sabcnews/feed/';
