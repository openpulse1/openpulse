-- Production application. ONE transaction owns: the mode selection, the
-- migration body, the post-state assertion and the migration-history row.
--
-- Run with the ABSOLUTE path to this file:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -f /home/lunga/openpulse/scripts/alias-correction-20260907/apply_production.sql
--
-- psql resolves -f against the SHELL's working directory, so a repository-
-- relative -f only works from the repository root. The \ir below is a separate
-- resolution: it is relative to THIS FILE's directory, independent of cwd, and
-- is load-bearing — moving this file without moving the migration breaks the
-- include at run time.
--
-- OPERATIONAL CONSTRAINT: the migration also lives under supabase/migrations/,
-- where a generic runner (`supabase db push`/`db reset`) would apply it in the
-- weaker 'replay' mode. This wrapper is the ONLY authorised production path.
-- It must run BEFORE any such runner touches production; afterwards the
-- history row it inserts causes the runner to skip the version.
BEGIN;

SET LOCAL openpulse.alias_correction_mode = 'production';

\ir ../../supabase/migrations/20260907030000_correct_ambiguous_entity_aliases.sql

-- Migration history recorded in the SAME transaction as the change, so the
-- two can never disagree. Fails closed if the version is already present.
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES ('20260907030000', 'correct_ambiguous_entity_aliases');

DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM openpulse_ops.entity_alias_correction
   WHERE op_id = 'a0000000-0000-4000-8000-000000260907';
  IF n <> 3 THEN RAISE EXCEPTION 'ABORT: operation logged % rows, expected 3', n; END IF;
  IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version='20260907030000') THEN
    RAISE EXCEPTION 'ABORT: migration history row missing';
  END IF;
END $$;

COMMIT;
