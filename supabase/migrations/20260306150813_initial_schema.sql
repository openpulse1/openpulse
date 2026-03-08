-- OpenPulse Initial Schema
-- Entity-agnostic sentiment intelligence platform

-- Extensions
CREATE EXTENSION IF NOT EXISTS "postgis";

-- Enums
CREATE TYPE entity_type AS ENUM ('political_party', 'company', 'person', 'industry');
CREATE TYPE content_source AS ENUM ('rss', 'bluesky', 'youtube', 'reddit', 'twitter', 'tiktok');
CREATE TYPE classifier_stage AS ENUM ('unprocessed', 'keyword', 'llm');
CREATE TYPE alert_type AS ENUM ('sentiment_spike', 'volume_spike', 'narrative_shift', 'threshold_breach');
CREATE TYPE alert_severity AS ENUM ('low', 'medium', 'high', 'critical');

-- ============================================================
-- ENTITIES
-- ============================================================
CREATE TABLE entities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  type entity_type NOT NULL,
  keywords TEXT[] NOT NULL DEFAULT '{}',
  metadata JSONB DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_entities_type ON entities(type);
CREATE INDEX idx_entities_slug ON entities(slug);
CREATE INDEX idx_entities_active ON entities(active);
CREATE INDEX idx_entities_keywords ON entities USING GIN(keywords);

-- ============================================================
-- RSS FEEDS
-- ============================================================
CREATE TABLE rss_feeds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  source_tier INTEGER NOT NULL DEFAULT 2,
  active BOOLEAN NOT NULL DEFAULT true,
  last_fetched_at TIMESTAMPTZ,
  fetch_interval_minutes INTEGER NOT NULL DEFAULT 15,
  error_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_rss_feeds_active ON rss_feeds(active);
CREATE INDEX idx_rss_feeds_last_fetched ON rss_feeds(last_fetched_at);

-- ============================================================
-- ARTICLES
-- ============================================================
CREATE TABLE articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  url TEXT NOT NULL UNIQUE,
  url_hash TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  content TEXT,
  summary TEXT,
  author TEXT,
  published_at TIMESTAMPTZ,
  source_feed_id UUID REFERENCES rss_feeds(id) ON DELETE SET NULL,
  source_name TEXT,
  source_tier INTEGER,
  entity_mentions JSONB NOT NULL DEFAULT '[]',
  dominant_themes TEXT[] DEFAULT '{}',
  issue_categories TEXT[] DEFAULT '{}',
  classifier_stage classifier_stage NOT NULL DEFAULT 'unprocessed',
  classifier_confidence FLOAT,
  model_used TEXT,
  processing_error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_articles_url_hash ON articles(url_hash);
CREATE INDEX idx_articles_published_at ON articles(published_at DESC);
CREATE INDEX idx_articles_classifier_stage ON articles(classifier_stage);
CREATE INDEX idx_articles_source_feed ON articles(source_feed_id);
CREATE INDEX idx_articles_entity_mentions ON articles USING GIN(entity_mentions);
CREATE INDEX idx_articles_issue_categories ON articles USING GIN(issue_categories);
CREATE INDEX idx_articles_dominant_themes ON articles USING GIN(dominant_themes);
CREATE INDEX idx_articles_created_at ON articles(created_at DESC);

-- ============================================================
-- SOCIAL POSTS
-- ============================================================
CREATE TABLE social_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform content_source NOT NULL,
  platform_id TEXT NOT NULL,
  url TEXT,
  content TEXT NOT NULL,
  author_handle TEXT,
  author_display_name TEXT,
  author_bio TEXT,
  author_location TEXT,
  engagement_metrics JSONB DEFAULT '{}',
  entity_mentions JSONB NOT NULL DEFAULT '[]',
  dominant_themes TEXT[] DEFAULT '{}',
  issue_categories TEXT[] DEFAULT '{}',
  classifier_stage classifier_stage NOT NULL DEFAULT 'unprocessed',
  classifier_confidence FLOAT,
  model_used TEXT,
  processing_error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  posted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(platform, platform_id)
);

CREATE INDEX idx_social_posts_platform ON social_posts(platform);
CREATE INDEX idx_social_posts_classifier_stage ON social_posts(classifier_stage);
CREATE INDEX idx_social_posts_entity_mentions ON social_posts USING GIN(entity_mentions);
CREATE INDEX idx_social_posts_posted_at ON social_posts(posted_at DESC);
CREATE INDEX idx_social_posts_issue_categories ON social_posts USING GIN(issue_categories);
CREATE INDEX idx_social_posts_created_at ON social_posts(created_at DESC);

-- ============================================================
-- YOUTUBE VIDEOS
-- ============================================================
CREATE TABLE youtube_videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  channel_name TEXT,
  channel_id TEXT,
  description TEXT,
  transcript TEXT,
  transcript_source TEXT,
  duration_seconds INTEGER,
  view_count INTEGER,
  like_count INTEGER,
  comment_count INTEGER,
  entity_mentions JSONB NOT NULL DEFAULT '[]',
  dominant_themes TEXT[] DEFAULT '{}',
  issue_categories TEXT[] DEFAULT '{}',
  classifier_stage classifier_stage NOT NULL DEFAULT 'unprocessed',
  classifier_confidence FLOAT,
  model_used TEXT,
  processing_error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_youtube_videos_video_id ON youtube_videos(video_id);
CREATE INDEX idx_youtube_videos_classifier_stage ON youtube_videos(classifier_stage);
CREATE INDEX idx_youtube_videos_entity_mentions ON youtube_videos USING GIN(entity_mentions);
CREATE INDEX idx_youtube_videos_published_at ON youtube_videos(published_at DESC);
CREATE INDEX idx_youtube_videos_created_at ON youtube_videos(created_at DESC);

-- ============================================================
-- SENTIMENT SCORES (aggregated per entity per time bucket)
-- ============================================================
CREATE TABLE sentiment_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source content_source NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  avg_sentiment FLOAT NOT NULL,
  median_sentiment FLOAT,
  min_sentiment FLOAT,
  max_sentiment FLOAT,
  avg_confidence FLOAT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  dominant_themes TEXT[] DEFAULT '{}',
  issue_categories TEXT[] DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(entity_id, source, period_start)
);

CREATE INDEX idx_sentiment_scores_entity ON sentiment_scores(entity_id);
CREATE INDEX idx_sentiment_scores_period ON sentiment_scores(period_start DESC);
CREATE INDEX idx_sentiment_scores_entity_period ON sentiment_scores(entity_id, period_start DESC);
CREATE INDEX idx_sentiment_scores_source ON sentiment_scores(source);

-- ============================================================
-- TEMPORAL BASELINES (rolling averages for anomaly detection)
-- ============================================================
CREATE TABLE temporal_baselines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source content_source NOT NULL,
  baseline_window_days INTEGER NOT NULL DEFAULT 7,
  avg_sentiment FLOAT NOT NULL,
  std_sentiment FLOAT NOT NULL,
  avg_volume FLOAT NOT NULL,
  std_volume FLOAT NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(entity_id, source, baseline_window_days)
);

CREATE INDEX idx_temporal_baselines_entity ON temporal_baselines(entity_id);
CREATE INDEX idx_temporal_baselines_computed ON temporal_baselines(computed_at DESC);

-- ============================================================
-- ALERTS
-- ============================================================
CREATE TABLE alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alert_type alert_type NOT NULL,
  severity alert_severity NOT NULL DEFAULT 'medium',
  title TEXT NOT NULL,
  description TEXT,
  metric_value FLOAT,
  threshold_value FLOAT,
  source content_source,
  acknowledged BOOLEAN NOT NULL DEFAULT false,
  acknowledged_at TIMESTAMPTZ,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_alerts_entity ON alerts(entity_id);
CREATE INDEX idx_alerts_type ON alerts(alert_type);
CREATE INDEX idx_alerts_severity ON alerts(severity);
CREATE INDEX idx_alerts_acknowledged ON alerts(acknowledged);
CREATE INDEX idx_alerts_created_at ON alerts(created_at DESC);

-- ============================================================
-- UPDATED_AT TRIGGER FUNCTION
-- ============================================================
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_entities_updated_at
  BEFORE UPDATE ON entities
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER trigger_rss_feeds_updated_at
  BEFORE UPDATE ON rss_feeds
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER trigger_articles_updated_at
  BEFORE UPDATE ON articles
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER trigger_social_posts_updated_at
  BEFORE UPDATE ON social_posts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER trigger_youtube_videos_updated_at
  BEFORE UPDATE ON youtube_videos
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
