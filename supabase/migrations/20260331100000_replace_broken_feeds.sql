-- Remove broken feeds: BusinessTech and MyBroadband
DELETE FROM rss_feeds WHERE name ILIKE '%BusinessTech%' OR url ILIKE '%businesstech.co.za%';
DELETE FROM rss_feeds WHERE name ILIKE '%MyBroadband%' OR url ILIKE '%mybroadband.co.za%';

-- Add replacement feeds (skip if already present)
INSERT INTO rss_feeds (name, url, source_tier, credibility_tier, political_lean, source_weight)
VALUES
  ('Daily Friend', 'https://dailyfriend.co.za/feed/', 2, 2, 0.20, 0.600),
  ('New Frame', 'https://www.newframe.com/feed/', 2, 1, -0.25, 0.750),
  ('BizCommunity', 'https://news.google.com/rss/search?q=site:bizcommunity.com+south+africa&hl=en-ZA&gl=ZA&ceid=ZA:en', 2, 2, 0.05, 0.600)
ON CONFLICT (url) DO NOTHING;

-- Ensure Politicsweb has correct bias values (may already exist from earlier migration)
UPDATE rss_feeds
SET credibility_tier = 1, political_lean = 0.20, source_weight = 0.750
WHERE name ILIKE '%Politicsweb%';
