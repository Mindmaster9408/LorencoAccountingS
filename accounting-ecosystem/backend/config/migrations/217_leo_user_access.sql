-- ============================================================================
-- Migration 217 — Leo-only user access levels (2026-12-10, Ruan)
-- ============================================================================
-- A Leo-owned restriction that sits ON TOP of the user's ECO role for one
-- company. It changes nothing in the ECO Hub, Paytime, Charlie or any other app:
-- the user keeps their ECO role (e.g. district_manager / receiving_clerk for the
-- till) and only their Ledger Leo access is narrowed.
--
--   customers_suppliers — Leo shows and allows ONLY customers + suppliers:
--     customers, quotes, invoices, credit notes, receipts, customer aging and
--     statements; suppliers, supplier invoices, credit notes, payments, supplier
--     aging and statements; products & services. They may capture and post these.
--     No bank, journals, chart of accounts, reports, VAT, PAYE, settings.
--     Enforced server-side by modules/accounting/services/leoUserAccess.js.
--
-- No row = normal Leo access according to the ECO role (unchanged behaviour).
-- Set and cleared by a Leo admin on Leo → Company → Users & Permissions.
-- ============================================================================

CREATE TABLE IF NOT EXISTS accounting_user_access (
  id              SERIAL PRIMARY KEY,
  company_id      INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_level    TEXT    NOT NULL,
  set_by_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT accounting_user_access_level_chk CHECK (access_level IN ('customers_suppliers')),
  CONSTRAINT accounting_user_access_uniq UNIQUE (company_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_accounting_user_access_company
  ON accounting_user_access (company_id);

-- Backend-only table (service role); no anon/authenticated access through PostgREST.
ALTER TABLE accounting_user_access ENABLE ROW LEVEL SECURITY;
