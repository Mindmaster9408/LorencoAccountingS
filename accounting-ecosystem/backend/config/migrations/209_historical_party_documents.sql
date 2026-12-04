-- ============================================================================
-- Migration 209: Ledger Leo — historical customer / supplier documents
-- ============================================================================
-- Ruan 2026-12-04: when a client moves to Leo, the last financial year's TB is
-- brought in as the opening balance (opening_balance_batches → one journal). The
-- debtors / creditors control accounts then carry the TOTAL, but there is no
-- per-customer detail behind it, so nobody can ask for "a 5-year statement".
--
-- These tables hold the old invoices / receipts / credit notes / adjustments per
-- customer and supplier as SUB-LEDGER HISTORY ONLY:
--   * NO journal, NO GL line, ever — the TB opening already carries the amount.
--     Nothing here can reach the TB, VAT, P&L or sales reports.
--   * Read by: customer + supplier statements, aged debtors / creditors and the
--     control-account reconciliation (services/historicalPartyDocs.js).
--   * Every document is dated ON or BEFORE the batch's cutover date (= the TB
--     opening's effective date); everything after goes through normal Leo documents.
--   * Immutable: documents can never be updated or deleted (trigger below). A
--     mistake is fixed by rolling the whole batch back (status flag, nothing is
--     deleted) and importing again. Who / when / which file (sha256) is on the batch;
--     import + rollback are also written to accounting_audit_log.
--   * One ACTIVE batch per company per party type (customer | supplier).
-- Idempotent (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS historical_party_batches (
  id                         SERIAL PRIMARY KEY,
  company_id                 INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  party_type                 TEXT NOT NULL CHECK (party_type IN ('customer', 'supplier')),
  cutover_date               DATE NOT NULL,
  source_file_name           TEXT NOT NULL CHECK (char_length(source_file_name) BETWEEN 1 AND 255),
  source_file_sha256         TEXT NOT NULL CHECK (source_file_sha256 ~ '^[0-9a-f]{64}$'),
  document_count             INTEGER NOT NULL CHECK (document_count > 0),
  party_count                INTEGER NOT NULL CHECK (party_count > 0),
  total_balance              NUMERIC(16,2) NOT NULL,             -- sum of all documents = sub-ledger balance at cutover
  control_balance_at_cutover NUMERIC(16,2) NULL,                 -- GL control account as at cutover when imported (NULL = role not set)
  control_difference         NUMERIC(16,2) NULL,                 -- control − total; NULL when control unknown
  difference_acknowledged    BOOLEAN NOT NULL DEFAULT FALSE,     -- user accepted a non-zero difference explicitly
  status                     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rolled_back')),
  created_by_user_id         INTEGER NULL,                      -- users.id (no FK: the batch is immutable)
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rolled_back_at             TIMESTAMPTZ NULL,
  rolled_back_by_user_id     INTEGER NULL,                      -- users.id
  rollback_reason            TEXT NULL CHECK (rollback_reason IS NULL OR char_length(rollback_reason) BETWEEN 3 AND 1000),
  CHECK (status <> 'rolled_back' OR (rolled_back_at IS NOT NULL AND rollback_reason IS NOT NULL))
);
ALTER TABLE historical_party_batches ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX IF NOT EXISTS uq_historical_party_batches_active
  ON historical_party_batches (company_id, party_type) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_historical_party_batches_company
  ON historical_party_batches (company_id, party_type, status);

CREATE TABLE IF NOT EXISTS historical_party_documents (
  id             SERIAL PRIMARY KEY,
  batch_id       INTEGER NOT NULL REFERENCES historical_party_batches(id) ON DELETE CASCADE,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  party_type     TEXT NOT NULL CHECK (party_type IN ('customer', 'supplier')),
  customer_id    INTEGER NULL REFERENCES customers(id),
  supplier_id    INTEGER NULL REFERENCES suppliers(id),
  doc_date       DATE NOT NULL,
  doc_type       TEXT NOT NULL CHECK (doc_type IN ('invoice', 'receipt', 'credit_note', 'adjustment')),
  reference      TEXT NULL CHECK (reference IS NULL OR char_length(reference) <= 120),
  description    TEXT NULL CHECK (description IS NULL OR char_length(description) <= 500),
  -- Signed: + increases what the party owes / is owed (invoice, debit adjustment),
  --         − reduces it (receipt / payment, credit note, credit adjustment).
  amount         NUMERIC(16,2) NOT NULL CHECK (amount <> 0),
  due_date       DATE NULL,
  source_row     INTEGER NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((party_type = 'customer' AND customer_id IS NOT NULL AND supplier_id IS NULL)
      OR (party_type = 'supplier' AND supplier_id IS NOT NULL AND customer_id IS NULL)),
  CHECK (doc_type = 'adjustment'
      OR (doc_type = 'invoice' AND amount > 0)
      OR (doc_type IN ('receipt', 'credit_note') AND amount < 0))
);
ALTER TABLE historical_party_documents ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_historical_party_docs_batch    ON historical_party_documents (batch_id);
CREATE INDEX IF NOT EXISTS idx_historical_party_docs_customer ON historical_party_documents (company_id, customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_historical_party_docs_supplier ON historical_party_documents (company_id, supplier_id) WHERE supplier_id IS NOT NULL;

-- Tenant + batch safety at DB level: the document's company / party type must match
-- its batch, its party must belong to the same company, and its date may not be
-- after the batch's cutover date.
CREATE OR REPLACE FUNCTION historical_party_document_check() RETURNS trigger AS $$
DECLARE b historical_party_batches%ROWTYPE;
BEGIN
  SELECT * INTO b FROM historical_party_batches WHERE id = NEW.batch_id;
  IF b.id IS NULL OR b.company_id <> NEW.company_id OR b.party_type <> NEW.party_type THEN
    RAISE EXCEPTION 'historical document does not match its batch (company / party type)';
  END IF;
  IF b.status <> 'active' THEN
    RAISE EXCEPTION 'documents can only be added to an active batch';
  END IF;
  IF NEW.doc_date > b.cutover_date THEN
    RAISE EXCEPTION 'historical document dated % is after the cutover date %', NEW.doc_date, b.cutover_date;
  END IF;
  IF NEW.customer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = NEW.customer_id AND c.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'customer % does not belong to company %', NEW.customer_id, NEW.company_id;
  END IF;
  IF NEW.supplier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = NEW.supplier_id AND s.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'supplier % does not belong to company %', NEW.supplier_id, NEW.company_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_historical_party_document_check ON historical_party_documents;
CREATE TRIGGER trg_historical_party_document_check
  BEFORE INSERT ON historical_party_documents
  FOR EACH ROW EXECUTE FUNCTION historical_party_document_check();

-- Immutability: a historical document is never edited or deleted (audit trail).
-- (A company being deleted cascades via company_id; that path deletes the batch
--  row first only through the company cascade, which this trigger allows by
--  checking that the company row itself is gone.)
CREATE OR REPLACE FUNCTION historical_party_document_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'historical documents are immutable — roll the batch back instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_historical_party_document_immutable ON historical_party_documents;
CREATE TRIGGER trg_historical_party_document_immutable
  BEFORE UPDATE OR DELETE ON historical_party_documents
  FOR EACH ROW EXECUTE FUNCTION historical_party_document_immutable();

-- A batch only ever changes active → rolled_back (with who / when / why); its
-- figures and file details never change, and it is never deleted except by the
-- company cascade.
CREATE OR REPLACE FUNCTION historical_party_batch_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'historical batches are never deleted — roll back instead';
  END IF;
  IF OLD.status = 'rolled_back' THEN
    RAISE EXCEPTION 'a rolled-back historical batch cannot change';
  END IF;
  IF NEW.status <> 'rolled_back'
     OR NEW.company_id <> OLD.company_id OR NEW.party_type <> OLD.party_type
     OR NEW.cutover_date <> OLD.cutover_date OR NEW.source_file_sha256 <> OLD.source_file_sha256
     OR NEW.source_file_name <> OLD.source_file_name
     OR NEW.document_count <> OLD.document_count OR NEW.party_count <> OLD.party_count
     OR NEW.total_balance <> OLD.total_balance
     OR NEW.control_balance_at_cutover IS DISTINCT FROM OLD.control_balance_at_cutover
     OR NEW.control_difference IS DISTINCT FROM OLD.control_difference
     OR NEW.difference_acknowledged <> OLD.difference_acknowledged
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a historical batch can only be rolled back';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_historical_party_batch_guard ON historical_party_batches;
CREATE TRIGGER trg_historical_party_batch_guard
  BEFORE UPDATE OR DELETE ON historical_party_batches
  FOR EACH ROW EXECUTE FUNCTION historical_party_batch_guard();
