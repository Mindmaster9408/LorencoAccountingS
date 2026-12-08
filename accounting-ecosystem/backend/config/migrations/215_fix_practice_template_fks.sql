-- 215_fix_practice_template_fks.sql
-- Migration 150 guessed FKs from the column name "template_id" and pointed three of them at
-- practice_workflow_templates. Those tables actually hold ids from their own template tables, so every
-- new insert with a real template id fails the FK check (NOT VALID still checks new rows):
--   * Secretarial Evidence -> Generate checklist always returns 500
--   * Tax checklist templates -> adding items / logging events fails
-- Fix: drop the wrong constraints and point them at the right tables. NOT VALID, same as migration 150,
-- so existing rows are not re-checked.

BEGIN;

ALTER TABLE practice_secretarial_evidence_checklists
    DROP CONSTRAINT IF EXISTS practice_secretarial_evidence_checklists_template_id_fkey;
ALTER TABLE practice_secretarial_evidence_checklists
    ADD CONSTRAINT practice_secretarial_evidence_checklists_template_id_fkey
    FOREIGN KEY (template_id) REFERENCES practice_secretarial_evidence_templates(id) NOT VALID;

ALTER TABLE practice_tax_checklist_template_items
    DROP CONSTRAINT IF EXISTS practice_tax_checklist_template_items_template_id_fkey;
ALTER TABLE practice_tax_checklist_template_items
    ADD CONSTRAINT practice_tax_checklist_template_items_template_id_fkey
    FOREIGN KEY (template_id) REFERENCES practice_tax_checklist_templates(id) NOT VALID;

ALTER TABLE practice_tax_checklist_template_events
    DROP CONSTRAINT IF EXISTS practice_tax_checklist_template_events_template_id_fkey;
ALTER TABLE practice_tax_checklist_template_events
    ADD CONSTRAINT practice_tax_checklist_template_events_template_id_fkey
    FOREIGN KEY (template_id) REFERENCES practice_tax_checklist_templates(id) NOT VALID;

COMMIT;

-- Verify (read-only):
-- select conrelid::regclass, pg_get_constraintdef(oid) from pg_constraint
--  where conname in ('practice_secretarial_evidence_checklists_template_id_fkey',
--                    'practice_tax_checklist_template_items_template_id_fkey',
--                    'practice_tax_checklist_template_events_template_id_fkey');
