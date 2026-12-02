-- ============================================================================
-- Migration 203: Ledger Leo supplier credit notes
-- ============================================================================
-- Sellable blocker (CLAUDE.md Part J, 2026-12-01): a supplier's credit note
-- (goods returned, overcharge, discount) had no document in Leo — only a manual
-- journal on the creditors control account, which never reached the supplier's
-- balance, statement or aged creditors.
--
-- Rules (enforced here and in services/supplierCreditNoteService.js):
--   * draft → posted → void. Posted is never edited or deleted; void reverses the
--     journal (same as customer credit notes).
--   * GL on post: DR creditors control (total) / CR expense lines (ex VAT) /
--     CR VAT input (VAT).
--   * A credit note linked to a supplier invoice is APPLIED to it, like a payment
--     allocation: applied_amount is added to supplier_invoices.amount_paid
--     ("settled"), so the invoice's outstanding drops everywhere (payments,
--     aged creditors, status). The rest (unlinked note, or more than was still
--     owed) is unapplied credit on the supplier's account.
--   * Posted credit notes linked to one invoice may not exceed that invoice total.
--   * One live (non-void) credit note per supplier per credit note number.
-- Idempotent (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS supplier_credit_notes (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_id          INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  credit_note_number   TEXT NOT NULL CHECK (char_length(btrim(credit_note_number)) BETWEEN 1 AND 60),
  reference            TEXT NULL CHECK (reference IS NULL OR char_length(reference) <= 120),
  credit_note_date     DATE NOT NULL,
  source_invoice_id    INTEGER NULL REFERENCES supplier_invoices(id) ON DELETE RESTRICT,
  reason               TEXT NULL CHECK (reason IS NULL OR char_length(reason) <= 1000),
  subtotal_ex_vat      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (subtotal_ex_vat >= 0),
  vat_amount           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  total_inc_vat        NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_inc_vat >= 0),
  applied_amount       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (applied_amount >= 0 AND applied_amount <= total_inc_vat),
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'void')),
  posted_journal_id    INTEGER NULL REFERENCES journals(id) ON DELETE RESTRICT,
  posted_at            TIMESTAMPTZ NULL,
  posted_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  voided_at            TIMESTAMPTZ NULL,
  voided_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  void_reason          TEXT NULL CHECK (void_reason IS NULL OR char_length(void_reason) <= 1000),
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- a posted note has its journal; a draft has none; only posted notes carry an applied amount
  CHECK (status <> 'posted' OR posted_journal_id IS NOT NULL),
  CHECK (status <> 'draft'  OR (posted_journal_id IS NULL AND applied_amount = 0))
);
ALTER TABLE supplier_credit_notes ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_credit_notes_number
  ON supplier_credit_notes (company_id, supplier_id, lower(btrim(credit_note_number)))
  WHERE status <> 'void';
CREATE INDEX IF NOT EXISTS idx_supplier_credit_notes_company ON supplier_credit_notes (company_id, status);
CREATE INDEX IF NOT EXISTS idx_supplier_credit_notes_supplier ON supplier_credit_notes (supplier_id);
CREATE INDEX IF NOT EXISTS idx_supplier_credit_notes_invoice ON supplier_credit_notes (source_invoice_id) WHERE source_invoice_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS supplier_credit_note_lines (
  id                SERIAL PRIMARY KEY,
  credit_note_id    INTEGER NOT NULL REFERENCES supplier_credit_notes(id) ON DELETE CASCADE,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  account_id        INTEGER NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  description       TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  quantity          NUMERIC(14,4) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price        NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  vat_rate          NUMERIC(6,2)  NOT NULL DEFAULT 0 CHECK (vat_rate >= 0 AND vat_rate <= 100),
  subtotal_ex_vat   NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (subtotal_ex_vat >= 0),
  vat_amount        NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  total_inc_vat     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_inc_vat >= 0)
);
ALTER TABLE supplier_credit_note_lines ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_supplier_credit_note_lines_note ON supplier_credit_note_lines (credit_note_id);

-- A line's account must belong to the same company as its credit note (tenant safety at DB level).
CREATE OR REPLACE FUNCTION supplier_credit_note_line_company_check() RETURNS trigger AS $$
BEGIN
  IF NEW.account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM supplier_credit_notes n JOIN accounts a ON a.company_id = n.company_id
     WHERE n.id = NEW.credit_note_id AND a.id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'supplier credit note line account % does not belong to the credit note''s company', NEW.account_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supplier_credit_note_line_company ON supplier_credit_note_lines;
CREATE TRIGGER trg_supplier_credit_note_line_company
  BEFORE INSERT OR UPDATE ON supplier_credit_note_lines
  FOR EACH ROW EXECUTE FUNCTION supplier_credit_note_line_company_check();

-- Supplier + linked invoice must belong to the same company as the note.
CREATE OR REPLACE FUNCTION supplier_credit_note_company_check() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = NEW.supplier_id AND s.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'supplier % does not belong to company %', NEW.supplier_id, NEW.company_id;
  END IF;
  IF NEW.source_invoice_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM supplier_invoices i
     WHERE i.id = NEW.source_invoice_id AND i.company_id = NEW.company_id AND i.supplier_id = NEW.supplier_id
  ) THEN
    RAISE EXCEPTION 'supplier invoice % is not an invoice of this supplier in this company', NEW.source_invoice_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supplier_credit_note_company ON supplier_credit_notes;
CREATE TRIGGER trg_supplier_credit_note_company
  BEFORE INSERT OR UPDATE OF company_id, supplier_id, source_invoice_id ON supplier_credit_notes
  FOR EACH ROW EXECUTE FUNCTION supplier_credit_note_company_check();
