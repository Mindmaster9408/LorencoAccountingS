-- ============================================================================
-- Migration 200: Ledger Leo guided setup ("Getting started") — setup decisions
-- ============================================================================
-- Sellable blocker (CLAUDE.md Part J, 2026-12-01): a new client must be able to
-- set Leo up alone. The setup checklist is COMPUTED from real data (company
-- details, VAT, chart of accounts, bank accounts, opening balances, invoice
-- details) — nothing about progress is stored, so it can never drift.
--
-- The only thing that cannot be derived is a conscious "this does not apply to
-- us" answer, e.g.:
--   vat              → 'not_registered'  (we are not VAT registered)
--   opening_balances → 'new_business'    (new business, nothing to bring over)
--                    → 'entered_by_journal' (balances already brought in with a journal)
--   invoicing        → 'not_used'        (we do not send invoices from Leo)
-- Those answers live here, one row per company per step. Undo = delete the row
-- (the change is written to the accounting audit log by the API).
-- Idempotent (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS leo_setup_decisions (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  step                 TEXT NOT NULL CHECK (step IN ('vat', 'opening_balances', 'invoicing')),
  decision             TEXT NOT NULL CHECK (
                         (step = 'vat'              AND decision = 'not_registered') OR
                         (step = 'opening_balances' AND decision IN ('new_business', 'entered_by_journal')) OR
                         (step = 'invoicing'        AND decision = 'not_used')
                       ),
  reason               TEXT NULL CHECK (reason IS NULL OR char_length(reason) <= 500),
  decided_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  decided_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, step)
);

ALTER TABLE leo_setup_decisions ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_leo_setup_decisions_company ON leo_setup_decisions(company_id);
