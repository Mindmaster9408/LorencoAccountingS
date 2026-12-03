# Session handoff: Ledger Leo sellable blockers 1–4 (2026-12-01)

Context: CLAUDE.md **Part J** (sellable-first rollout verdict) was added in this session. The first evaluation found Leo at
**AMPER**. This session fixed blockers 1–4. Not committed; it is on the pending commit list.

## What changed

| File | Purpose |
|---|---|
| `CLAUDE.md` | New Part J (J1 verdict per app report, J2 sellable not best-in-market, J3 speed never overrides rules) + TOC |
| `backend/shared/services/privateFileStore.js` | Additive: `download(path)` → Buffer, `remove(path)`. HR/Assets unaffected |
| `backend/modules/accounting/routes/bank.js` | Attachments: memory upload → private bucket `leo-bank-attachments`; download streams from storage; delete (single, transaction delete, bulk delete) removes the storage object; `fs` removed |
| `backend/modules/accounting/routes/supplierOcrDrafts.js` | OCR originals → private bucket `leo-supplier-invoices` (stored only after OCR succeeded; removed if the draft insert fails); `GET /:id/file` streams from storage |
| `backend/modules/accounting/services/journalService.js` | `isPeriodLocked` fails CLOSED on a DB error (throws; nothing saved) |
| `backend/modules/accounting/routes/accounting-periods.js` | `GET /check` fails closed too |
| `backend/modules/accounting/routes/yearEnd.js` | `lockPeriod` defaults TRUE; `planYearLock` locks every period inside the FY + creates locked periods for gaps, inside the close transaction; a period running past the FY → 422 before anything is written; audit has `leftOpenOnPurpose` + lock details |
| `backend/modules/accounting/routes/reports.js` | Bank recon unreconciled list via `fetchAllRows` (no 1000 cap), error checked |
| `frontend-accounting/bank.html` | Attachment modal wired to the real API (was a demo); 📎 button opens it (was a simulated upload with a fake "Sean AI is analyzing") |
| `frontend-accounting/company.html` | Removed the hidden Teach Sean and Integrations sections + their JS (wrote to KV; integrations posted journals into a browser "ledger") |
| `frontend-accounting/bank.html`, `vat.html`, `company.html` | No longer load `js/ledger.js` |
| `frontend-accounting/js/ledger.js` | **Deleted**: a parallel journal/customer/POS store in browser-KV storage (Part D) |
| `frontend-accounting/js/navigation.js` | Dead "Teach Sean" link removed |
| `backend/tests/leo-sellable-blockers.test.js` | New, 18 tests |
| `docs/OUDIT_2026-11-27_EKOSTELSEL.md` | Status notes on K3, K5, R7, R11a |

No migration. The buckets are created PRIVATE on first upload. They already exist now, after the E2E.

## Verified
- Full backend suite: 1836 passed, 0 failed. ESLint: 0 errors in `modules/accounting`, `privateFileStore`, the new test.
- Inline scripts in bank/vat/company.html compile (checked with `new Function`).
- Live, co 51: upload, download (identical bytes) and remove in both buckets. Both buckets are private. No test files left behind.
- Live, read-only: the co 7 period of 6 years (id 2, 2020-03-01 to 2026-04-30) is detected as straddling, so a year-end would now be refused instead of locking future months.
- Both attachment tables had 0 rows, so nothing was on disk to migrate.

## Not changed (and why)
- The CSS for the removed company.html sections and the `dark-theme.css` selectors: dead but harmless.
- Old KV keys `acct_*_bank_allocations`, `*_sean_learning`, `*_reviewedTransactions` (9 rows, last written May/Sep 2026): no code writes them any more. They need Ruan's ja + a backup before they are deleted.
- `middleware/auth.js` fail-open (the rest of K3): shared auth, a separate change.

## Testing Ruan should do
1. Leo → Bank → 📎 on a transaction in co 51: upload a PDF, download it, delete it. Ctrl+F5 first.
2. Supplier invoice OCR upload → review screen shows the original.
3. (Optional, co 51) Year-end close via the API → the FY shows as locked on Accounting Periods.

## Follow-ups / open risks
```
FOLLOW-UP NOTE
- Area: Leo year-end
- Dependency: no UI exists for year-end close (API only)
- What was done now: close locks the whole FY by default
- What still needs to be checked: build a Year-End screen (sellable blocker for accountants)
- Risk if not checked: clients cannot close a year without support
- Recommended next review point: with onboarding (blocker 7)

FOLLOW-UP NOTE
- Area: co 7 (Turkstra) accounting period id 2 spans 2020-03-01 to 2026-04-30
- Dependency: year-end close for co 7
- What was done now: close refuses instead of locking future dates
- What still needs to be checked: split that period (per FY) before co 7's first year-end
- Risk if not checked: co 7 year-end blocked (422) until split
- Recommended next review point: before co 7 FY2026 close

FOLLOW-UP NOTE
- Area: bank.html attachment count badges
- Dependency: GET /bank/transactions does not return an attachment count
- What was done now: the badge updates when the modal is opened
- What still needs to be checked: return a count per transaction so the badges are right on load
- Risk if not checked: badge shows 0 until opened (cosmetic)
- Recommended next review point: next bank.html change
```

---

# Part 2: Leo guided setup ("Getting started"), sellable blocker 7

Ruan: "begin met punt 2, die begeleide begin". Price is **not** an in-app blocker: it lives on the website and in the
Eco invoice system.

## What changed

| File | Purpose |
|---|---|
| `backend/config/migrations/200_leo_setup_decisions.sql` | **NEW, RUN 2026-12-01 (Ruan ja).** One row per company per step for a conscious "does not apply" answer (vat: not_registered; opening_balances: new_business / entered_by_journal; invoicing: not_used). CHECK constraints, UNIQUE(company_id, step), RLS on |
| `backend/modules/accounting/services/onboardingService.js` | NEW. 6 steps (company, vat, chart, bank, opening_balances, invoicing), each **computed from real data**. Pure `decideSteps()`. A read error fails the call; a step is never shown "done" on a guess. Works before migration 200 (answers just unavailable) |
| `backend/modules/accounting/routes/onboarding.js` | NEW. `GET /api/accounting/onboarding/status` (company.view), `POST /decisions` + `DELETE /decisions/:step` (admin/accountant, audit-logged) |
| `backend/modules/accounting/index.js` | Mounts `/onboarding` |
| `backend/modules/accounting/routes/company.js` | **Bug fix:** banking now saved to `bank_account_number / bank_branch_code / bank_account_holder / bank_account_type`, the columns invoices, quotes and statements read. Before, banking entered in Leo never printed on an invoice. The old columns are only a read fallback (all empty) |
| `frontend-accounting/getting-started.html` | NEW, dark-native. Progress bar, 6 step cards, one-click "Use the standard chart", "Set up VAT rates", the answers + undo, re-checks when you come back to the tab |
| `frontend-accounting/dashboard.html` | Gold "Finish setting up Ledger Leo — X of 6, next: …" banner until setup is complete |
| `frontend-accounting/js/navigation.js` | Home → "Getting started" |
| `frontend-accounting/bank.html` | `?setup=add-bank-account` opens the Add Bank Account modal |
| `backend/tests/leo-onboarding.test.js` | NEW, 16 tests |

## Verified
- Full suite: 1852 passed, 0 failed. Lint: 0 errors. Inline scripts compile.
- Live, read-only: status for co 51 (2/6), co 61 (1/6), co 40 (0/6; it has **no chart of accounts** and is the Eco billing company). Without migration 200 it does not crash.
- No real company has ever used the opening-balance module (all brought balances in by journal), hence the "Already entered with a journal" answer, so existing clients are not stuck.

## Still to do
1. DONE: migration 200 run; E2E `backend/scripts/e2e/leo_onboarding_e2e.js` 24/24 in co 51 (roles, refused answers, upsert, no leak to co 61, DB CHECK, undo, audit log; co 51 left with no answers).
2. Ruan: open Leo in co 61 → banner → Getting started → walk through it.

```
FOLLOW-UP NOTE
- Area: Leo company.html logo upload
- Dependency: previewLogo() only shows a preview; nothing is uploaded or saved
- What was done now: not changed; the setup checklist does not ask for a logo
- What still needs to be checked: wire the logo to private storage + companies.logo_url (invoices already print it)
- Risk if not checked: a client "uploads" a logo and thinks it is saved
- Recommended next review point: next company.html change

FOLLOW-UP NOTE
- Area: co 40 (Lorenco Ecosystum, Eco billing invoices from Leo)
- Dependency: has no chart of accounts, no FY end, no bank details
- What was done now: the checklist shows 0/6 for it
- What still needs to be checked: Ruan sets co 40 up via Getting started before real Eco invoices are posted
- Risk if not checked: Eco billing invoices cannot post / print no banking details
- Recommended next review point: before the first real Eco billing run
```

---

# Part 3: Leo Year-End screen (sellable blocker)

Ruan: "begin met die jaareinde-skerm".

## Two root-cause bugs found first (would have hit the first client who closed a year)
1. **Year-end close was refused for every company.** It looked for an equity account with `sub_type = 'retained_earnings'`;
   every chart template sets "3100 Retained Earnings" with `sub_type = 'equity'`. Fix: Retained Earnings is now an
   **account role** (`accountRoles.js`, standard code 3100, active equity), like the control and VAT accounts.
   `getRetainedEarningsAccount` keeps a sub_type-tagged account first, then the role.
2. **After a close, every report for that year would show R0.** The closing journal zeroes each income/expense account,
   and no report left it out. Fix in the ONE shared fetcher `glReportData.fetchAccountBalances`: closing journals are
   excluded by default (pre-closing view: P&L, trial balance, cash flow, analyses, Insights, budgets, KPIs, consolidation
   all show the real year). The **balance sheet** (JSON + PDF) opts in (`includeYearEndClose: true`), so closed years
   sit in Retained Earnings and "current year earnings" only covers what is still open. No Insights file was changed:
   all Insights consumers are consistent with the default. No live figures change today (0 closing journals exist).

## What changed
| File | Purpose |
|---|---|
| `backend/config/migrations/202_account_role_retained_earnings.sql` | **NEW, NOT RUN.** Allows role `retained_earnings` in `account_roles` (only needed to CHOOSE a non-3100 account; 3100 works without it). Renumbered from 201: another session's `201_insights_forecast.sql` exists |
| `backend/modules/accounting/services/accountRoles.js` | + role `retained_earnings` (3100, equity) |
| `backend/modules/accounting/services/accountLookups.js` | Retained earnings: sub_type account, else the role |
| `backend/modules/accounting/services/glReportData.js` | `includeYearEndClose` option; default leaves closing journals out |
| `backend/modules/accounting/routes/reports.js` | Balance sheet + PDF: post-closing view |
| `backend/modules/accounting/routes/yearEnd.js` | NEW shared `buildClosePlan()` (checks + closing lines + lock plan) used by POST /close and NEW `GET /preview`; NEW `GET /years` (FYs from the company year end, SA naming FY = end year, with close records). New blocks: year not ended, overlaps a closed year. Warnings: draft journals, unallocated bank lines, earlier unclosed years, "not locked". Same error order/codes as before for the old blocks |
| `frontend-accounting/year-end.html` | NEW, dark-native: years list (closed / not closed / current), preview in 5 steps (checks, result, lock, closing journal, confirm + close) |
| `frontend-accounting/js/navigation.js` | Accounting → "Year-End Close" |
| `backend/tests/leo-year-end.test.js` (NEW, 16), `tests/account-roles-and-statements.test.js` (5th role) | |
| `backend/scripts/e2e/leo_year_end_e2e.js` | NEW: 24/24 in co 61, fully cleaned up |

## Verified
- Suite: all mine pass; 1 failure is the other session's in-progress Insights forecast work (`insights-packs` expects no `forecast` section). Lint 0 errors.
- Live read-only previews co 51 + 61. E2E co 61: preview = what close writes, P&L unchanged after close (not R0), balance sheet balances with the result in 3100, year locked, 409 on repeat, overlap blocked; record/journal/periods removed afterwards (audit-log rows stay).

```
FOLLOW-UP NOTE
- Area: Leo year-end — re-open a closed year
- Dependency: none exists (only admin period unlock; the closing journal + record stay)
- What was done now: close is previewed in full and needs an explicit confirm
- What still needs to be checked: an audited "re-open year" (reverse closing journal, unlock, mark record reopened)
- Risk if not checked: a wrong close needs support/SQL to undo
- Recommended next review point: after the first real client close
```

Migration 202 RUN 2026-12-01 (Ruan ja); role set/clear verified via the API in co 51 (left on standard).

---

# Part 4: Supplier credit notes (last sellable blocker)

Ruan: "begin dan met kredietnotas".

## Design
- draft → posted → void, the supplier mirror of customer credit notes.
- GL on post: DR creditors control (total) / CR each line's account (ex VAT) / CR VAT input.
- **Applied like a payment allocation:** a note linked to an invoice adds `applied_amount` = min(total, still owing) to
  `supplier_invoices.amount_paid` (= "settled"), so the invoice's outstanding drops everywhere it is already computed
  (payment screen + allocation guard, aged creditors, status, list). The rest is **unapplied credit**, which now reduces
  the supplier balance (list/detail/stats), aged creditors (negative in current), the supplier statement (all posted
  notes) and the AP reconciliation sub-ledger.
- Posted notes on one invoice may never exceed its total. The invoice row is locked while applying/removing.
- Post: the journal goes first, then note + invoice in one transaction; on failure the journal is reversed. Void: note + invoice in one
  transaction, then the reversal; if that fails, the changes are put back. VAT-locked periods block a void.

## What changed
| File | Purpose |
|---|---|
| `backend/config/migrations/203_supplier_credit_notes.sql` | **NEW, RUN 2026-12-01 (Ruan ja).** 2 tables, CHECKs (status, applied ≤ total, posted ⇒ journal), unique live number per supplier, tenant triggers (supplier/invoice/line accounts same company) |
| `backend/modules/accounting/services/supplierCreditNoteService.js` | NEW: rules, GL, apply/un-apply, `unappliedCreditBySupplier` |
| `backend/modules/accounting/routes/supplier-credit-notes.js` | NEW: `/api/accounting/suppliers/credit-notes` (list, from-invoice prefill, detail, create, update, post, void), audit-logged |
| `backend/modules/accounting/index.js` | mount before `/suppliers` |
| `backend/modules/accounting/middleware/auth.js` | `ap.credit_note.view/create/post/void` (same roles as customer credit notes) |
| `backend/modules/accounting/routes/suppliers.js` | unapplied credit in stats, list, detail balance and aged creditors; invoice-void message mentions credit notes |
| `backend/modules/accounting/routes/reports.js` | AP reconciliation sub-ledger + detail minus unapplied credit |
| `backend/modules/accounting/services/partyStatement.js` | supplier statements include posted supplier credit notes |
| `backend/modules/accounting/services/vatReportService.js` | VAT source breakdown: customer and supplier credit notes sit with their invoices (customer CNs were "unclassified") — totals unchanged |
| `frontend-accounting/supplier-credit-notes.html` | NEW, dark-native: list + filters, editor (lines, VAT incl/excl, link to invoice), detail, post, void |
| `frontend-accounting/suppliers.html` | "Credit note" button on supplier invoices (opens prefilled from the invoice) |
| `frontend-accounting/js/navigation.js` | Suppliers → "Supplier Credit Notes" |
| `backend/tests/supplier-credit-notes.test.js` | NEW, 12 |
| `backend/scripts/e2e/supplier_credit_notes_e2e.js` | NEW — **30/30 in co 51** (voided test documents tagged E2E-SCN-… left there) |

Suite 1902 pass, 0 fail; lint 0 errors; inline scripts compile.

```
FOLLOW-UP NOTE
- Area: supplier credit notes — unapplied credit
- Dependency: no way yet to apply unapplied credit to a later invoice (or use it in a payment)
- What was done now: it reduces the supplier balance / aging / statement / AP recon
- What still needs to be checked: "apply credit to invoice" action
- Risk if not checked: invoices stay "owing" in the payment screen while the supplier balance is right
- Recommended next review point: after first client use

FOLLOW-UP NOTE
- Area: purchase analysis (JSON + PDF, duplicated code in suppliers.js) and Insights consolidation
- Dependency: supplier credit notes not yet netted there (GL/P&L is right)
- What was done now: nothing (kept the change small)
- What still needs to be checked: subtract posted supplier credit notes; consolidation intercompany map (other session's area)
- Risk if not checked: purchase analysis overstates spend after returns
- Recommended next review point: next suppliers.js change
```

---

# Part 5 (2026-12-02): four Leo follow-ups

Ruan: "doen eers die 4 goed". The 5th (split co 7's 6-year period) is a real-client data change: separate ja.

| # | What | Files |
|---|---|---|
| 1 | **Apply unapplied supplier credit** to any open invoice of the supplier. Every application, incl. the one at posting, is a row in `supplier_credit_note_allocations`; `applied_amount` = their sum; void takes every allocation off (restored if the reversal fails) | migration 204, `supplierCreditNoteService.js` (`applyCredit`, post/void), `routes/supplier-credit-notes.js` (`POST /:id/apply`, ap.credit_note.post), `supplier-credit-notes.html` (Apply panel + "Applied to") |
| 2 | **Purchase analysis net of credit notes**: one `computePurchaseAnalysis()` for JSON + PDF (were two copies), minus posted supplier credit notes per supplier / month / account | `routes/suppliers.js` |
| 3 | **Re-open a closed year** (admin, reason ≥ 5 chars, newest year first): one transaction = counter-journal dated on the year-end (source `year_end_close`, lines swapped) + closing journal marked reversed + year's periods unlocked + record → `reopened` (history kept). The year can be closed again (unique now only for live closes). A closing journal can no longer be reversed loose; reversal placement + diagnostics read LIVE closes only | migration 204, `routes/yearEnd.js`, `services/journalService.js`, `services/diagnosticsService.js`, `year-end.html` (Re-open button + history) |
| 4 | **Company logo**: saved to `companies.logo_data` (same logo as Paytime payslips), PNG/JPEG checked by bytes, ≤ 500 KB; `GET /company/:id/logo`; company response only has `hasLogo` (navigation.js loads it on every page). **Invoices, quotes and statements now print it**: the PDF header needed logo_url + a logoBuffer nobody supplied, so no PDF ever had a logo | NEW `services/companyLogo.js`, `invoicePdfService.js`, `customerInvoiceCore.js`, `quotes.js`, `customer-statements.js`, `routes/company.js`, `company.html` (also shows the server's save error now) |

Migration `204_leo_reopen_year_and_credit_allocations.sql`: **RUN 2026-12-02** (Ruan ja).

Also fixed (found by the E2E): **new suppliers could fail with a duplicate supplier code**. The code was (number of suppliers) + 1, which collides once codes have a gap (sandbox: 6 suppliers, SUP007 taken). Now the highest SUPnnn + 1, retried on a race, with a clear 409 for a hand-typed duplicate (`routes/suppliers.js`).
Tests: `tests/leo-followups.test.js` (11); suite 1923 pass; lint 0 errors; inline scripts compile.
E2E `scripts/e2e/leo_followups_e2e.js` **42/42** (A re-open in co 61, B+C in co 51, D logo in co 51; all cleaned up). Earlier E2Es re-run green: supplier credit notes 30/30, year-end 24/24, onboarding 24/24. Suite 1932 pass. Lint: 0 errors in accounting (the 1 error in the full lint is the other session's in-progress `modules/insights/services/financeData.js`).

---

# Part 6 (2026-12-02): co 7 (Turkstra) period split — DATA, RUN

Ruan: "verdeel Turkstra se periode van 6 jaar". Period id 2 (2020-03-01 → 2026-04-30, open) split per financial
year (FY end February): id 2 = FY2021, new ids 8–12 = FY2022–FY2026 (FY2024 ends 2024-02-29), id 13 = 2026-03-01 →
2026-04-30. **All open, like the original** — no change to posting; a year-end close can now lock one year at a time.
One transaction with a guard + coverage check; backup table `zz_backup_co7_period_split_20261202`; DATA_FIX row in
accounting_audit_log. No code change. No FK references accounting_periods.
Note: nothing covers 2026-05-01 onwards yet (same as before — that is open by default).

---

# Part 7 — 2026-12-03: VAT page fixes + menu clean-up

## What changed
- **VAT (pushed 3a53aab + bc4d77a):** `services/vatSettlement.js` — a journal with only bank + VAT lines is a payment to / refund from SARS and is left out of the VAT201 headline, detail, "causes" list and category report. Shown in its own section on the VAT page and in the PDF/Excel downloads; added back in the control-account tie-out. Payable card says "VAT Refundable by SARS" / "No VAT due" when not payable. Entries reversed inside the same period (net R0) left out of the detail, with one note line. Tests `tests/vat-settlement.test.js` (12).
- **Menu (`frontend-accounting/js/navigation.js`):** every link now opens a real screen. Removed ~20 `href="#"` links that went nowhere (Home: My Tasks/Favorites/Recent Activity; whole "Quick View" menu — its working links are under Reports; Banking: Payment Processing; Company: Backup & Restore; Administration: User Activity, Data Export, Archive & Delete, Security Log, API Keys, Integrations; whole "Sean AI" menu). Company → "Tax & Financial Year" opens `company.html#tax-info`. Top-level Customers / Tax / Administration now open a screen.

## Leo TODO (ideas from the removed menu links — build only when asked)
- **Data export / backup for the client** — download all company data (CSV/Excel per table or one archive). Most valuable of the list: clients ask "can I get my data out?" (POPIA, leaving the platform). Restore is a separate, risky job — not planned.
- **Batch supplier payments** (old "Payment Processing") — select due supplier invoices, produce a bank payment file (FNB/ABSA/Standard Bank CSV).
- **User activity / security log** for the client owner — who logged in, who changed what (audit_log already has the data; needs a client-facing screen).
- **Sean review queue** — one screen for everything Sean suggested and still needs a person (bank allocations, OCR invoices). Today it lives inside Bank Transactions / Suppliers.
- Not planned (dropped): My Tasks, Favorites, Recent Activity, Quick View, Archive & Delete, API Keys/Integrations in Leo (bot keys stay on the ECO profile, super users only).

---

# Part 8 — Firmflow Dividends Tax cycle (2026-12-03)

## What changed
- **Migration 207** (`207_practice_dividends.sql`, RUN): `practice_dividends`, `practice_dividend_lines`, `practice_dividend_events` (RLS, CHECKs: tax + net = total, exempt needs a reason, line company must match).
- **Migration 208** (`208_account_roles_dividends.sql`, RUN): account roles `dividends_payable` + `dividends_tax_payable` (optional, so no warnings in Leo when unset).
- `modules/practice/lib/dividend-tax.js`: rate (20% from 2017-02-22, 15% before; STC refused), due date (end of month after payment), split per shareholder, exemptions (SA company s64F with declaration, reduced DTA rate with reason), rounding to the largest line, cycle steps.
- `modules/practice/dividends.js`: routes under `/api/practice/dividends` (summary, preview, list, declare, edit while declared, advance, undo with reason, cancel, `/:id/leo-recon`).
- `modules/practice/lib/dividend-leo-recon.js`: READ-ONLY check against the client's Leo books (via eco_client link): declared / paid to shareholders / tax paid to SARS; falls back to description match ("possible") when the DT role isn't set. Access = super, practice owner, or invited staff.
- Frontend: `frontend-practice/dividends.html` + `js/dividends.js` (no browser storage), nav item "Dividends Tax" in layout.js. Leo `accounts.html` shows optional roles as "Not set (optional)".

## Verified
- jest `tests/practice-dividends.test.js` (21) — full suite 1996 pass.
- E2E `scripts/e2e/practice_dividends_e2e.js` 33/33 (co 51, isolation 61) and `practice_dividends_leo_e2e.js` 20/20 (temp link 51→61, journals in 61, all cleaned up).

## Still to do
- Ruan to walk through the screen once in the live app.
- Wolfie/Lenny help article for the dividends cycle + choosing the Dividends Tax account role in Leo.
