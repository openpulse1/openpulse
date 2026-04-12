-- Reset all circuit-tripped feeds so they retry on next cron run
UPDATE rss_feeds
SET error_count = 0,
    active = true,
    last_error = NULL
WHERE error_count >= 10;

-- Add circuit_breaker_tripped_at column for auto-reset logic
ALTER TABLE rss_feeds
ADD COLUMN IF NOT EXISTS circuit_breaker_tripped_at timestamptz DEFAULT NULL;
