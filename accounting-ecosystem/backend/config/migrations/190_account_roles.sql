-- ============================================================================
-- 190 — Account roles per company (audit R9, 2026-11-30)
-- ============================================================================
-- Ledger Leo used fixed account codes for its control and VAT accounts:
-- 1100 = debtors control, 2000 = creditors control, 1400 = VAT input,
-- 2300 = VAT output. A company whose chart uses other codes (imported from
-- Sage/Xero, or simply set up differently) either got a silently empty VAT201
-- or — worse — postings to whatever account happens to carry that code
-- (live example: one company's 1100 is an income account).
--
-- This table lets a company say which of ITS accounts plays each role.
-- When a role has no row, the resolver (modules/accounting/services/
-- accountRoles.js) falls back to the standard code, but only if that account
-- has the right type; otherwise the role is reported as missing and posting
-- that needs it is refused with a clear message.
-- Safe to re-run.
-- ============================================================================

CREATE TABLE IF NOT EXISTS account_roles (
  id              SERIAL PRIMARY KEY,
  company_id      INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role            TEXT    NOT NULL CHECK (role IN ('ar_control', 'ap_control', 'vat_input', 'vat_output')),
  account_id      INTEGER NOT NULL REFERENCES accounts(id),
  set_by_user_id  INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, role)
);

-- The account must belong to the same company (tenant safety at DB level).
CREATE OR REPLACE FUNCTION account_roles_same_company() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = NEW.account_id AND a.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'account_roles: account % does not belong to company %', NEW.account_id, NEW.company_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_account_roles_same_company ON account_roles;
CREATE TRIGGER trg_account_roles_same_company
  BEFORE INSERT OR UPDATE ON account_roles
  FOR EACH ROW EXECUTE FUNCTION account_roles_same_company();

ALTER TABLE account_roles ENABLE ROW LEVEL SECURITY;
