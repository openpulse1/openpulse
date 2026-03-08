-- Fix broken News24 feed and add new SA news sources
-- Only confirmed working feeds are included

-- Fix News24: capi24.com feed not recognized by rss-parser, switch to Google News proxy
UPDATE rss_feeds
SET url = 'https://news.google.com/rss/search?q=site:news24.com&hl=en-ZA&gl=ZA&ceid=ZA:en',
    error_count = 0,
    last_error = NULL
WHERE name = 'News24';

-- Add new confirmed working feeds
INSERT INTO rss_feeds (name, url, source_tier) VALUES
-- Tier 1: Major national publications
('SABC News', 'https://www.sabcnews.com/sabcnews/feed/', 1),
('IOL News', 'https://news.google.com/rss/search?q=site:iol.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 1),
('Business Day', 'https://news.google.com/rss/search?q=site:businessday.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 1),

-- Tier 2: Specialist and regional
('Politicsweb', 'https://news.google.com/rss/search?q=site:politicsweb.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 2),
('Daily Sun', 'https://news.google.com/rss/search?q=site:dailysun.co.za&hl=en-ZA&gl=ZA&ceid=ZA:en', 2)
ON CONFLICT (url) DO NOTHING;
