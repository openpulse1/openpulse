ALTER TABLE articles ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}';
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}';
