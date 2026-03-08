-- Add 'no_match' to classifier_stage enum for articles with zero entity keyword hits
ALTER TYPE classifier_stage ADD VALUE IF NOT EXISTS 'no_match' AFTER 'unprocessed';
