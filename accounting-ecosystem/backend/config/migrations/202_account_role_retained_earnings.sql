-- ============================================================================
-- Migration 202: account role "retained_earnings" (Leo year-end close)
-- ============================================================================
-- Found 2026-12-01 while building the Year-End screen: year-end close looked
-- for an equity account with sub_type = 'retained_earnings', but every chart
-- template (and so every company) carries "3100 Retained Earnings" with
-- sub_type = 'equity'. Every year-end close would have been refused (422).
--
-- Root fix: Retained Earnings becomes an account ROLE, like the debtors /
-- creditors control and VAT accounts (migration 190, services/accountRoles.js):
-- the company's explicit choice, else the standard code 3100 if it is an
-- active equity account. This migration only allows the new role value.
-- Idempotent (CI applies every file on push).
-- ============================================================================

ALTER TABLE account_roles DROP CONSTRAINT IF EXISTS account_roles_role_check;
ALTER TABLE account_roles ADD CONSTRAINT account_roles_role_check
  CHECK (role IN ('ar_control', 'ap_control', 'vat_input', 'vat_output', 'retained_earnings'));
