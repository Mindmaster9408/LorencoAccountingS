# Session handoff — 2026-12-04 — Ledger Leo: historical customer & supplier documents

Audit guide (rules, SQL checks, TODO): `accounting-ecosystem/docs/OUDIT_GIDS_LEO_HISTORIESE_DOKUMENTE.md`

## What was asked
Ruan: import a client's old invoices / receipts per customer and supplier so a 5-year statement is possible, with an audit
trail, **without affecting the TB** (the opening TB already carries the control totals). Excel template. Option (a): history
also shows in the age analysis; a later unallocated receipt settles the oldest historical invoice (FIFO).

## What was changed (per file)
| File | Purpose |
|---|---|
| `backend/config/migrations/209_historical_party_documents.sql` | NEW — `historical_party_batches` + `historical_party_documents`; triggers: tenant/batch/cutover check, documents immutable, batch only active→rolled_back; one active batch per company + type |
| `backend/modules/accounting/services/historicalPartyDocs.js` | NEW — parse workbook (EN/AF sheet + type names, SA dates/amounts), validate, FIFO open items, preview / confirm (sha256, one transaction, create missing parties) / rollback, template, read helpers for statement/aging/recon (empty + safe when no history or table missing) |
| `backend/modules/accounting/routes/historicalPartyDocs.js` | NEW — `/api/accounting/historical-party-documents` (template, context, preview, confirm, batch documents, rollback) |
| `backend/modules/accounting/index.js` | mount route |
| `backend/modules/accounting/services/partyStatement.js` | statement includes historical docs (flag `historical`, new type `adjustment`) |
| `backend/modules/accounting/routes/customer-invoices.js` | Aged Debtors adds historical open items |
| `backend/modules/accounting/routes/suppliers.js` | Aged Creditors adds historical open items |
| `backend/modules/accounting/routes/reports.js` | control-account recon sub-ledger adds historical balance (AR + AP) |
| `backend/modules/accounting/services/invoicePdfService.js` | statement PDF label "Adjustment" |
| `frontend-accounting/historical-documents.html` | NEW page (dark-native): template, upload + check, confirm, imports list, view, roll back |
| `frontend-accounting/customer-transactions.html`, `supplier-transactions.html` | badges "Adjustment" + "Historical" |
| `frontend-accounting/js/navigation.js`, `opening-balances.html` | links |
| `backend/tests/historical-party-docs.test.js` | NEW — 20 unit tests |
| `backend/scripts/e2e/historical_party_docs_e2e.js` | NEW — E2E co 51 (+61 isolation), cleans up after itself |
| `docs/sevco/help/leo-articles.json` | Lenny article rekeninge/historiese-dokumente (AF+EN), SEEDED as DRAFT (sean_knowledge_items 344/345) — Ruan approves in SEVCO |

## Confirmed working
- 20 new unit tests + full backend suite 2043/2043 green; `npm run lint` 0 errors; inline scripts of changed HTML syntax-checked.
- Migration 209 **dry run** against the real schema (inside a rolled-back transaction, run twice = idempotent): OK, nothing left behind.
- Before migration 209 is run, statement / aging / recon helpers return empty (verified on co 51 + 61) → safe to deploy code first.

## NOT done (and why)
- Migration 209 RUN 2026-12-04 (Ruan "ja"); E2E 57/57 (co 51, isolation via user 1 in co 61); read-only checks clean.
- Not committed — Ruan batches commits (pending commit list).
- Insights cash forecast does not include historical open items (follow-up 3 in the audit guide).
- Existing gap (not caused here): aging + recon ignore unallocated live receipts beyond history (follow-up 2).

## Testing required
1. ~~Run migration 209~~ done. 2. ~~E2E~~ 57/57. 3. Ruan hands-on in co 51: download template → fill → check → confirm → customer statement from an old date → Aged Debtors → Control Reconciliation → roll back.

## Follow-up notes
```
FOLLOW-UP NOTE
- Area: Leo aging / recon — unallocated live receipts
- Dependency: computeAgedDebtors, computeAgedCreditors, reports.js recon
- What was done now: unallocated live receipts settle historical open items (FIFO) only
- What still needs to be checked: show the remaining unallocated receipts as negative "current" (like unapplied credit notes)
- Risk if not checked: aging/recon total ≠ statement/GL when receipts are not allocated (pre-existing)
- Recommended next review point: next Leo sellable pass
```
