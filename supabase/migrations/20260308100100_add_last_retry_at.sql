-- Add last_retry_at column for retry queue tracking
ALTER TABLE articles ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ;
ALTER TABLE youtube_videos ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ;
