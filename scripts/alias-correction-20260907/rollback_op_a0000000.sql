-- Operation-specific rollback for op a0000000-0000-4000-8000-000000260907.
--
-- SEMANTICS — what this does and does NOT undo:
--   RESTORED : entities.keywords, byte-identical to the pre-correction arrays
--              recorded by the operation.
--   DELETED  : that operation's rows in openpulse_ops.entity_alias_correction.
--   RETAINED : the supabase_migrations.schema_migrations row for version
--              20260907030000. Migration history is deliberately NOT deleted
--              here — silently rewriting applied history would make the
--              recorded state of the database disagree with what was actually
--              run, and would let a later `db push` reapply this migration
--              unreviewed.
--   RETAINED : schema openpulse_ops and its (now empty) table.
--
-- CONSEQUENCE: after a rollback the database holds the ORIGINAL keywords while
-- history still says version 20260907030000 was applied. Reapplying the
-- correction therefore requires a SEPARATELY REVIEWED recovery plan — it is not
-- a matter of re-running the migration, because the history row already exists
-- and apply_production.sql will fail on it by design.
-- Requires the COMPLETE three-entity membership for that operation. An
-- incomplete or unexpected log aborts BEFORE any row is restored.
-- Production-only: an environment where a target was absent at apply time did
-- not log three rows and is not a rollback candidate.
BEGIN;
DO $$
DECLARE
  v_op       CONSTANT uuid   := 'a0000000-0000-4000-8000-000000260907';
  v_expected CONSTANT text[] := ARRAY['ActionSA','GOOD Party','Rise Mzansi'];
  v_actual   text[];
  r RECORD; v_cur text[]; v_rows integer; v_done integer := 0;
BEGIN
  IF to_regclass('openpulse_ops.entity_alias_correction') IS NULL THEN
    RAISE EXCEPTION 'ABORT: openpulse_ops.entity_alias_correction does not exist';
  END IF;

  -- Membership check runs to completion BEFORE any UPDATE is issued.
  SELECT coalesce(array_agg(entity_name ORDER BY entity_name), ARRAY[]::text[])
    INTO v_actual FROM openpulse_ops.entity_alias_correction WHERE op_id = v_op;
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'ABORT: operation log membership is %, expected %', v_actual, v_expected;
  END IF;

  FOR r IN SELECT * FROM openpulse_ops.entity_alias_correction WHERE op_id = v_op ORDER BY entity_name LOOP
    SELECT keywords INTO v_cur FROM entities WHERE id = r.entity_id;
    IF v_cur IS NULL THEN
      RAISE EXCEPTION 'ABORT: entity % (%) no longer exists', r.entity_name, r.entity_id;
    END IF;
    IF v_cur IS DISTINCT FROM r.after_kw THEN
      RAISE EXCEPTION 'ABORT: % changed since the correction; refusing to overwrite', r.entity_name;
    END IF;
    UPDATE entities SET keywords = r.before_kw WHERE id = r.entity_id AND keywords = r.after_kw;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'ABORT: concurrent edit on %', r.entity_name; END IF;
    v_done := v_done + 1;
  END LOOP;

  IF v_done <> array_length(v_expected,1) THEN
    RAISE EXCEPTION 'ABORT: restored % of % rows', v_done, array_length(v_expected,1);
  END IF;
  DELETE FROM openpulse_ops.entity_alias_correction WHERE op_id = v_op;
END $$;
COMMIT;
