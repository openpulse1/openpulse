-- Add geographic tagging columns to articles table.
-- Phase A: province_tags only. municipality_tags included for Phase B compatibility.
ALTER TABLE articles
  ADD COLUMN IF NOT EXISTS province_tags  text[] DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS municipality_tags text[] DEFAULT '{}';

CREATE INDEX IF NOT EXISTS articles_province_tags_idx
  ON articles USING GIN (province_tags);

CREATE INDEX IF NOT EXISTS articles_municipality_tags_idx
  ON articles USING GIN (municipality_tags);
