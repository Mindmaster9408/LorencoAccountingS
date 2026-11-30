# Session handoff — 2026-11-30: audit R8 (statements) + R9 (account roles), plus R1b data fix

Source: `accounting-ecosystem/docs/OUDIT_2026-11-27_EKOSTELSEL.md` (R8, R9 status notes).
Not committed yet — on the pending commit list.

## 1. R1b data fix (DONE, live, approved by Ruan 2026-11-30)
- 59 reversals made by the pre-R1 code (companies 2, 5, 7, 41, 52, 58) moved onto their original
  journal's date — no VAT period, no VAT lines, no year-end, no locked period on any of them.
- Test chain 2484/2485/2487 (company 7, R1.15, "to be deleted") removed.
- Backups: `zz_backup_audit_r1b_20261130`, `zz_backup_audit_r1b_testchain_20261130`,
  `zz_backup_audit_r1b_testchain_lines_20261130`; `accounting_audit_log` DATA_FIX row per company.
- Ruan: Happy Hearts and WJM financial statements (year to Feb 2026) were already issued — **Ruan
  will process the adjustment himself.**

## 2. R8 — statements and credit notes
| File | Change |
|---|---|
| `backend/modules/accounting/services/partyStatement.js` (new) | One statement builder for customers + suppliers: invoices (+), posted credit notes (−, customer only), unreversed payments (−). Voided invoices excluded on both sides. |
| `routes/customer-statements.js`, `routes/supplier-statements.js` | Duplicated builders replaced by the shared service; response shape unchanged. |
| `routes/customer-invoices.js` (`computeAgedDebtors`) | Posted credit notes reduce their source invoice (never below 0); remainder = unapplied credit, negative in "current". |
| `routes/suppliers.js` | `.neq('status','void')` on stats, supplier list balance, aged creditors, supplier detail outstanding. |
| `routes/reports.js` | AR recon sub-ledger minus posted credit notes (total + per customer); AP recon excludes void. |
| `services/invoicePdfService.js`, `frontend-accounting/customer-transactions.html`, `supplier-transactions.html` | "Credit Note" label/badge. |

## 3. R9 — account roles instead of hard-coded 1100 / 2000 / 1400 / 2300
| File | Change |
|---|---|
| `backend/config/migrations/190_account_roles.sql` (new, **RUN 2026-11-30**) | `account_roles (company_id, role, account_id)`, unique per role, same-company trigger, RLS on. |
| `services/accountRoles.js` (new) | Resolver: explicit role → standard code only if active + right type → missing (warning). `getRoleAccount` never throws (Express 4 contract of the helpers it replaces). |
| `services/customerInvoiceCore.js`, `routes/credit-notes.js`, `routes/customer-invoices.js`, `routes/suppliers.js`, `routes/supplierOcrDrafts.js` | All `findAccountByCode(…, '1100'/'2000'/'1400'/'2300')` → roles; dead `findAccountByCode` helpers removed. |
| `routes/bank.js` | VAT account for bank allocations from role; `findVatAccount` removed. |
| `services/vatReportService.js`, `vatDetailReportService.js`, `vatReturnsService.js`, `vatCategoryReportService.js`, `vatReconciliationService.js` (trial balance `vat_role`) | VAT lines by role account id, not code. Detail rows carry `vatSide`. |
| `routes/reports.js` | AR/AP control recon uses roles; code in messages is the real one. |
| `sean/bank-allocation-engine.js` | AR/AP block list by role ids (read through the injected client); code set is only the fallback. |
| `routes/accounts.js` + `frontend-accounting/accounts.html` | `GET /api/accounting/accounts/roles`, `PUT /roles/:role` (type-checked, audited); "Account roles" panel on Chart of Accounts. |
| `frontend-accounting/vat.html` | Tie-out uses `vat_role` from the trial balance. |

## Confirmed
- Full jest suite 1708 passed (11 new in `tests/account-roles-and-statements.test.js`), lint 0 errors.
- Live read-only check: 243 VAT months over 13 companies identical to the old fixed-code SQL; every
  existing statement closing balance identical; VAT detail report generates for every company.
- E2E in test company 51: wrong-type account refused (422), set/clear works, other company's
  account blocked by the trigger; no rows left behind.

## Not changed (and why)
- `vatPeriodUtils.getVatAmountsFromLines` / `isVatJournal` and `vatReconciliationService` OOP
  totals still detect VAT by `reporting_group` OR code — they work on bare line objects in many call
  sites; switching needs its own pass (see follow-up).
- `frontend-accounting/js/ledger.js` (legacy client-side engine) still mentions 2300 — not on the
  server posting path.

## Testing Ruan should do
1. Chart of Accounts → Account roles panel shows four roles, "Standard (1100)" etc. (WJM: all "Not set").
2. In company 51: create + post a credit note against an invoice → customer statement shows a
   "Credit Note" line and lower balance; Aged Debtors drops by the same amount; control recon still balances.

## Follow-ups
```
FOLLOW-UP NOTE
- Area: VAT line detection (vatPeriodUtils, vatReconciliationService)
- Dependency: account roles
- What was done now: reports/posting use roles; these two still use reporting_group OR code
- What still needs to be checked: Walkerpark (co 3) 2200 "BTW-beheer" is reporting_group vat_liability → counted as VAT in out-of-period totals / isVatJournal
- Risk if not checked: wrong OOP VAT totals for Walkerpark only
- Recommended next review point: reclassify Walkerpark 2200 (Ruan's call) or move these helpers to roles
```
```
FOLLOW-UP NOTE
- Area: Statements / aged reports
- Dependency: none
- What was done now: credit notes + void handled
- What still needs to be checked: supplier credit notes do not exist in Leo; manual control-account journals cannot be itemised per party; Aged "as at" ignores dates (amount_paid not date-aware); vat-recon trial balance reads journal_lines without paging (1000-row cap)
- Risk if not checked: historic as-at aged reports overstate/understate; large companies' VAT tie-out could truncate
- Recommended next review point: next Leo reporting pass
```
