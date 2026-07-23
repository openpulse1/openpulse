-- Track how many full circuit-breaker reset cycles a feed has burned
-- through without a single successful fetch. Used to auto-retire
-- permanently dead feeds instead of retrying them forever.
ALTER TABLE rss_feeds ADD COLUMN IF NOT EXISTS reset_cycle_count int DEFAULT 0;
