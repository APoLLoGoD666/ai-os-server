-- 107_add_human_id_to_personal_tables.sql
-- Adds human_id TEXT NULL to the seven personal-data tables identified by
-- SEC-TRIAGE-001E as missing ownership columns. Required before SEC-TRIAGE-001B
-- can be safely deployed.
--
-- Convention matches migrations 092 and 093:
--   * Idempotent column additions (IF NOT EXISTS) for safe retry.
--   * Partial index WHERE human_id IS NOT NULL for query efficiency.
--   * Backfill assigns all pre-existing rows to the canonical Master UUID,
--     which is the documented APEX_HUMAN_ID default (see lib/middleware.js and
--     migrations 092 and 093 for prior uses of this same constant).
--
-- Runner compatibility: scripts/run-migrations.js sends each statement as a
-- separate HTTPS request. This file contains no DO $$ blocks, no BEGIN/COMMIT
-- wrappers, no current_setting() calls, and no session-level SET statements.
-- Every statement is on one physical line terminated by a semicolon.
--
-- Tables NOT included here (already have human_id in repository schema):
--   apex_agent_runs       -- added by migration 092
--   apex_spiritual_sessions -- added by migration 096
--
-- Do NOT run this migration until the operator has confirmed that migrations
-- 092, 093, and 096 have been applied to the target database.

ALTER TABLE apex_habits                ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_gratitude_log         ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_net_worth_snapshot    ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_university_modules    ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_university_flashcards ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_university_sessions   ADD COLUMN IF NOT EXISTS human_id TEXT NULL;
ALTER TABLE apex_reading_list          ADD COLUMN IF NOT EXISTS human_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_apex_habits_human_id                ON apex_habits(human_id)                WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_gratitude_log_human_id         ON apex_gratitude_log(human_id)         WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_net_worth_snapshot_human_id    ON apex_net_worth_snapshot(human_id)    WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_university_modules_human_id    ON apex_university_modules(human_id)    WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_university_flashcards_human_id ON apex_university_flashcards(human_id) WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_university_sessions_human_id   ON apex_university_sessions(human_id)   WHERE human_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_apex_reading_list_human_id          ON apex_reading_list(human_id)          WHERE human_id IS NOT NULL;

UPDATE apex_habits                SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_gratitude_log         SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_net_worth_snapshot    SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_university_modules    SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_university_flashcards SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_university_sessions   SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
UPDATE apex_reading_list          SET human_id = '00000000-0000-4000-8000-000000000001' WHERE human_id IS NULL;
