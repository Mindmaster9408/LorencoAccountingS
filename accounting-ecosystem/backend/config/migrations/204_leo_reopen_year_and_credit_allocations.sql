-- ============================================================================
-- Migration 204: Leo — re-open a closed year + supplier credit allocations
-- ============================================================================
-- Two Leo follow-ups (Ruan, 2026-12-02):
--
-- 1. Re-open a closed financial year (admin only, with a reason).
--    The closing journal is reversed by a counter-journal dated on the year-end
--    (source_type 'year_end_close', so reports stay right in both views), the
--    year's periods are unlocked, and the close record is kept as history with
--    status 'reopened'. The year can then be closed again, so the old
--    UNIQUE (company_id, from_date, to_date) becomes unique for LIVE closes only.
--
-- 2. Supplier credit allocations. Unapplied supplier credit (migration 203) can
--    now be applied to any open invoice of the same supplier. Every application,
--    including the one made when a linked credit note is posted, is a row here;
--    supplier_credit_notes.applied_amount is their sum (kept in the same
--    transaction). Voiding a credit note takes every allocation off again.
-- Idempotent (CI applies every file on push).
-- ============================================================================

-- ── 1. Re-open a year ────────────────────────────────────────────────────────
ALTER TABLE year_end_close_records ADD COLUMN IF NOT EXISTS reopened_at          TIMESTAMPTZ NULL;
ALTER TABLE year_end_close_records ADD COLUMN IF NOT EXISTS reopened_by_user_id  INTEGER NULL REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE year_end_close_records ADD COLUMN IF NOT EXISTS reopen_reason        TEXT NULL;
ALTER TABLE year_end_close_records ADD COLUMN IF NOT EXISTS reopen_journal_id    INTEGER NULL REFERENCES journals(id) ON DELETE RESTRICT;

UPDATE year_end_close_records SET status = 'closed' WHERE status IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'year_end_close_records_status_check') THEN
    ALTER TABLE year_end_close_records ADD CONSTRAINT year_end_close_records_status_check
      CHECK (status IN ('closed', 'reopened'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'year_end_close_records_reopen_check') THEN
    ALTER TABLE year_end_close_records ADD CONSTRAINT year_end_close_records_reopen_check
      CHECK (status <> 'reopened' OR (reopened_at IS NOT NULL AND reopen_journal_id IS NOT NULL
                                      AND reopen_reason IS NOT NULL AND char_length(btrim(reopen_reason)) > 0));
  END IF;
END $$;

ALTER TABLE year_end_close_records DROP CONSTRAINT IF EXISTS year_end_close_unique;
CREATE UNIQUE INDEX IF NOT EXISTS uq_year_end_close_live
  ON year_end_close_records (company_id, from_date, to_date) WHERE status = 'closed';

-- ── 2. Supplier credit allocations ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS supplier_credit_note_allocations (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  credit_note_id       INTEGER NOT NULL REFERENCES supplier_credit_notes(id) ON DELETE CASCADE,
  invoice_id           INTEGER NOT NULL REFERENCES supplier_invoices(id) ON DELETE RESTRICT,
  amount               NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE supplier_credit_note_allocations ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_scn_alloc_note    ON supplier_credit_note_allocations (credit_note_id);
CREATE INDEX IF NOT EXISTS idx_scn_alloc_invoice ON supplier_credit_note_allocations (invoice_id);

-- Note + invoice must belong to the allocation's company and to the same supplier.
CREATE OR REPLACE FUNCTION supplier_credit_allocation_check() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM supplier_credit_notes n JOIN supplier_invoices i ON i.supplier_id = n.supplier_id AND i.company_id = n.company_id
     WHERE n.id = NEW.credit_note_id AND i.id = NEW.invoice_id AND n.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'credit allocation: credit note % and invoice % are not of the same supplier in company %',
      NEW.credit_note_id, NEW.invoice_id, NEW.company_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supplier_credit_allocation_check ON supplier_credit_note_allocations;
CREATE TRIGGER trg_supplier_credit_allocation_check
  BEFORE INSERT OR UPDATE ON supplier_credit_note_allocations
  FOR EACH ROW EXECUTE FUNCTION supplier_credit_allocation_check();

-- Backfill: a posted credit note applied to its linked invoice before this table existed.
INSERT INTO supplier_credit_note_allocations (company_id, credit_note_id, invoice_id, amount, created_by_user_id, created_at)
SELECT n.company_id, n.id, n.source_invoice_id, n.applied_amount, n.posted_by_user_id, COALESCE(n.posted_at, NOW())
  FROM supplier_credit_notes n
 WHERE n.status = 'posted' AND n.applied_amount > 0 AND n.source_invoice_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM supplier_credit_note_allocations a WHERE a.credit_note_id = n.id);
