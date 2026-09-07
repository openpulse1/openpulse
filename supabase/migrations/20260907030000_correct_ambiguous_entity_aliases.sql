-- Remove four entity aliases that collide with ordinary English words:
--   GOOD (GOOD Party) | RISE, Gana (Rise Mzansi) | James (ActionSA)
-- ATM, PA and Moya are deliberately untouched: corpus labelling found genuine
-- references for each.
--
-- TRANSACTION OWNERSHIP: this file contains NO BEGIN/COMMIT. The caller owns
-- the transaction — `supabase db reset`/`db push` wrap each migration, and the
-- production wrapper (apply_production.sql) opens one explicitly. Every check
-- below therefore runs inside the caller's transaction, alongside the changes.
--
-- EXECUTION CONTRACT: selected by openpulse.alias_correction_mode.
--   'production' -> all three targets MUST exist, be active, and hold exactly
--                   the reviewed arrays. Absent or already-corrected ABORTS.
--   'replay'     -> documented fresh-environment states are accepted
--                   (absent, already corrected). Default when unset.
-- Any other value aborts, so a typo cannot silently select replay.
--
-- SCHEMA ADDITION (disclosed): creates schema `openpulse_ops` and table
-- `openpulse_ops.entity_alias_correction`. The name is deliberately specific
-- so this migration never alters privileges on an unrelated schema. If the
-- schema already exists it must be owned by the current user, else ABORT.
--
-- OPERATIONAL CONSTRAINT (introduced by repository placement):
--   Living under supabase/migrations/ makes this file reachable by a GENERIC
--   migration runner (`supabase db push`, `supabase db reset`, or any other).
--   Such a runner does NOT set openpulse.alias_correction_mode, so it selects
--   'replay' — the WEAKER contract, which accepts absent and already-corrected
--   targets and skips the production preconditions below.
--
--   On production the correction MUST first be applied by the separately
--   authorised strict wrapper:
--       scripts/alias-correction-20260907/apply_production.sql
--   which sets mode='production' and records the schema_migrations row in the
--   SAME transaction. After that, a runner sees the version as applied and
--   skips this file.
--
--   Therefore: DO NOT run `supabase db push` or another migration runner
--   against production before that authorised wrapper application. Repository
--   placement introduces the weaker execution path; it does not authorise
--   using it.

DO $$
DECLARE v_owner text; v_me text := current_user;
BEGIN
  SELECT pg_get_userbyid(nspowner) INTO v_owner FROM pg_namespace WHERE nspname = 'openpulse_ops';
  IF v_owner IS NOT NULL AND v_owner <> v_me THEN
    RAISE EXCEPTION 'ABORT: schema openpulse_ops already exists and is owned by %, not % — refusing to change its privileges',
      v_owner, v_me;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS openpulse_ops;

CREATE TABLE IF NOT EXISTS openpulse_ops.entity_alias_correction (
  op_id       uuid        NOT NULL,
  entity_id   uuid        NOT NULL,
  entity_name text        NOT NULL,
  before_kw   text[]      NOT NULL,
  after_kw    text[]      NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (op_id, entity_id)
);

-- Production's ALTER DEFAULT PRIVILEGES grants are scoped to schema `public`,
-- so a table in this schema inherits none of them. The revokes below are
-- defensive and unconditional so the outcome does not depend on that.
--
-- These REVOKES are the access control. RLS is NOT: `service_role` has
-- BYPASSRLS in production, so row-level policies would not restrain it. RLS is
-- enabled only so that a future accidental GRANT to a non-BYPASSRLS role
-- (anon/authenticated) still yields no rows.
REVOKE ALL ON SCHEMA openpulse_ops FROM PUBLIC;
REVOKE ALL ON openpulse_ops.entity_alias_correction FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA openpulse_ops FROM %I', r);
      EXECUTE format('REVOKE ALL ON openpulse_ops.entity_alias_correction FROM %I', r);
    END IF;
  END LOOP;
END $$;
ALTER TABLE openpulse_ops.entity_alias_correction ENABLE ROW LEVEL SECURITY;
ALTER TABLE openpulse_ops.entity_alias_correction FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_mode text := coalesce(current_setting('openpulse.alias_correction_mode', true), 'replay');
  v_op CONSTANT uuid := 'a0000000-0000-4000-8000-000000260907';
  spec CONSTANT jsonb := $spec$[
    {"name":"GOOD Party",
     "reviewed":["GOOD Party","GOOD","Patricia de Lille","De Lille"],
     "result":["GOOD Party","Patricia de Lille","De Lille"]},
    {"name":"Rise Mzansi",
     "reviewed":["Rise Mzansi","RISE","Zibi","Songezo Zibi","Makashule Gana","Gana","SCOPA","Standing Committee on Public Accounts","Unite for Change","Rebecca Oppenheimer donor"],
     "result":["Rise Mzansi","Zibi","Songezo Zibi","Makashule Gana","SCOPA","Standing Committee on Public Accounts","Unite for Change","Rebecca Oppenheimer donor"]},
    {"name":"ActionSA",
     "reviewed":["ActionSA","Action SA","Mashaba","Herman Mashaba","Beaumont","Michael Beaumont","James","Dereleen James","Moya","Nasiphi Moya","Khumalo","Xolani Khumalo","Sizok'thola","Sizokthola","Ngobeni","Funzi Ngobeni","Lerato Ngobeni","Siti","Gavin Siti","Radebe","Duma Radebe","ActionSA Tshwane","ActionSA Ekurhuleni","ActionSA Joburg","ActionSA KZN","Moja Love drug bust","Windsor East shooting"],
     "result":["ActionSA","Action SA","Mashaba","Herman Mashaba","Beaumont","Michael Beaumont","Dereleen James","Moya","Nasiphi Moya","Khumalo","Xolani Khumalo","Sizok'thola","Sizokthola","Ngobeni","Funzi Ngobeni","Lerato Ngobeni","Siti","Gavin Siti","Radebe","Duma Radebe","ActionSA Tshwane","ActionSA Ekurhuleni","ActionSA Joburg","ActionSA KZN","Moja Love drug bust","Windsor East shooting"]}
  ]$spec$::jsonb;
  t jsonb; v_id uuid; v_active boolean; v_kw text[]; v_reviewed text[]; v_result text[];
  v_rows integer; v_changed integer := 0; v_absent integer := 0; v_already integer := 0;
BEGIN
  IF v_mode NOT IN ('production','replay') THEN
    RAISE EXCEPTION 'ABORT: openpulse.alias_correction_mode=% is not a recognised contract', v_mode;
  END IF;

  FOR t IN SELECT * FROM jsonb_array_elements(spec) LOOP
    v_reviewed := ARRAY(SELECT jsonb_array_elements_text(t->'reviewed'));
    v_result   := ARRAY(SELECT jsonb_array_elements_text(t->'result'));

    SELECT count(*) INTO v_rows FROM entities WHERE name = t->>'name';
    IF v_rows > 1 THEN
      RAISE EXCEPTION 'ABORT: entity % matched % rows, expected 0 or 1', t->>'name', v_rows;
    END IF;

    IF v_rows = 0 THEN
      IF v_mode = 'production' THEN
        RAISE EXCEPTION 'ABORT[production]: reviewed identity % is missing', t->>'name';
      END IF;
      v_absent := v_absent + 1; CONTINUE;
    END IF;

    SELECT id, active, keywords INTO v_id, v_active, v_kw FROM entities WHERE name = t->>'name';

    IF v_kw = v_result THEN
      IF v_mode = 'production' THEN
        RAISE EXCEPTION 'ABORT[production]: % is already corrected; this planned operation expects the reviewed array', t->>'name';
      END IF;
      v_already := v_already + 1; CONTINUE;
    END IF;

    IF v_kw IS DISTINCT FROM v_reviewed THEN
      RAISE EXCEPTION 'ABORT: entity % array is neither the reviewed nor the corrected value. found=%', t->>'name', v_kw;
    END IF;
    IF v_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'ABORT: entity % is not active (active=%)', t->>'name', v_active;
    END IF;

    UPDATE entities SET keywords = v_result WHERE id = v_id AND keywords = v_reviewed;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'ABORT: concurrent edit on % (updated % rows)', t->>'name', v_rows;
    END IF;

    INSERT INTO openpulse_ops.entity_alias_correction (op_id, entity_id, entity_name, before_kw, after_kw)
    VALUES (v_op, v_id, t->>'name', v_reviewed, v_result);
    v_changed := v_changed + 1;
  END LOOP;

  IF v_mode = 'production' AND v_changed <> 3 THEN
    RAISE EXCEPTION 'ABORT[production]: changed % rows, the planned operation requires exactly 3', v_changed;
  END IF;
  IF v_changed + v_absent + v_already <> 3 THEN
    RAISE EXCEPTION 'ABORT: accounted for % of 3 targets', v_changed + v_absent + v_already;
  END IF;
END $$;

-- In-transaction guard, not a post-commit notice.
DO $$
DECLARE bad integer;
BEGIN
  SELECT count(*) INTO bad FROM entities
   WHERE (name='GOOD Party'  AND 'GOOD'  = ANY(keywords))
      OR (name='Rise Mzansi' AND ('RISE' = ANY(keywords) OR 'Gana' = ANY(keywords)))
      OR (name='ActionSA'    AND 'James' = ANY(keywords));
  IF bad <> 0 THEN RAISE EXCEPTION 'ABORT: % target rows still hold a removed alias', bad; END IF;
END $$;
