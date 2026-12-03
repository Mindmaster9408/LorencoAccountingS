-- ============================================================================
-- Migration 208: account roles "dividends_payable" + "dividends_tax_payable"
-- ============================================================================
-- 2026-12-03 (Firmflow dividends, Phase 2): Firmflow checks a client's dividend
-- against the client's Ledger Leo books (practice/lib/dividend-leo-recon.js,
-- read-only). Which Leo accounts hold "dividends payable" and "dividends tax
-- withheld" is the company's choice — an account ROLE, like VAT and retained
-- earnings (services/accountRoles.js). Both roles are optional: Leo never posts
-- with them, so a company without them gets no warning.
-- This migration only allows the two new role values. Idempotent.
-- ============================================================================

ALTER TABLE account_roles DROP CONSTRAINT IF EXISTS account_roles_role_check;
ALTER TABLE account_roles ADD CONSTRAINT account_roles_role_check
  CHECK (role IN ('ar_control', 'ap_control', 'vat_input', 'vat_output', 'retained_earnings',
                  'dividends_payable', 'dividends_tax_payable'));
