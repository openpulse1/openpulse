-- Add platform column to articles for content-source discrimination.
-- Values: 'rss', 'youtube', 'bluesky'.
-- This lets display queries cleanly exclude Bluesky posts from the main
-- intelligence feed without relying on brittle source_name string matching.

ALTER TABLE articles ADD COLUMN IF NOT EXISTS platform TEXT;

-- Backfill existing rows
UPDATE articles SET platform = 'bluesky'
  WHERE platform IS NULL AND source_name = 'Bluesky';

UPDATE articles SET platform = 'youtube'
  WHERE platform IS NULL AND metadata ? 'videoId';

UPDATE articles SET platform = 'rss'
  WHERE platform IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_platform ON articles(platform);
