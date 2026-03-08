-- Add 'failed' terminal state for articles that exhaust all retries
ALTER TYPE classifier_stage ADD VALUE IF NOT EXISTS 'failed' AFTER 'llm';
