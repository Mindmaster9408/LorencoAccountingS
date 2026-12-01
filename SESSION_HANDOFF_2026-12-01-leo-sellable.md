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
