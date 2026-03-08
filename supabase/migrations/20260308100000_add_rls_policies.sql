-- Enable Row Level Security on all tables
-- Service role automatically bypasses all RLS policies
--
-- Write path: All INSERT/UPDATE/DELETE operations use the service_role client
-- (lib/supabase/server.ts) which bypasses RLS entirely. No write policies are
-- needed. If authenticated user writes are required in the future (e.g. alert
-- acknowledgment), add explicit write policies at that time.

-- ============================================================
-- ENABLE RLS
-- ============================================================
ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE rss_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE articles ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE sentiment_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE temporal_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- PUBLIC READ POLICIES (anon + authenticated)
-- ============================================================
CREATE POLICY public_read_entities ON entities
  FOR SELECT USING (true);

CREATE POLICY public_read_rss_feeds ON rss_feeds
  FOR SELECT USING (true);

CREATE POLICY public_read_articles ON articles
  FOR SELECT USING (true);

CREATE POLICY public_read_social_posts ON social_posts
  FOR SELECT USING (true);

CREATE POLICY public_read_youtube_videos ON youtube_videos
  FOR SELECT USING (true);

CREATE POLICY public_read_sentiment_scores ON sentiment_scores
  FOR SELECT USING (true);

-- ============================================================
-- AUTHENTICATED-ONLY READ POLICIES
-- ============================================================
CREATE POLICY authenticated_read_temporal_baselines ON temporal_baselines
  FOR SELECT TO authenticated USING (true);

CREATE POLICY authenticated_read_alerts ON alerts
  FOR SELECT TO authenticated USING (true);
