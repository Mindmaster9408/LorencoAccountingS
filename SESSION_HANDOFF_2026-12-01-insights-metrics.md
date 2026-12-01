# Session Handoff — 2026-12-01 — Insights metrics (People, Fleet, Group)

Follows HR and Assets Phase 1 (same day). Not committed, not deployed. **No migration.**

## What was built

| File | Purpose |
|---|---|
| `backend/modules/insights/services/peopleFleetSections.js` | **People:** headcount, joiners and leavers (Paytime `employees`); payroll cost to company, gross, net and PAYE plus a 12-month trend from **finalized** snapshots only; HR attention counts. **Fleet:** running costs (fuel + services + renewals) against the comparison period, the trend, and renewals/services due. |
| `backend/modules/insights/services/groupService.js` | `GET /api/insights/group`: consolidated revenue, net profit, cash, till sales, payroll cost, headcount and fleet costs per company, plus totals. |
| `backend/modules/insights/services/overviewService.js` | `buildOverview` now also returns `people` and `fleet`. Each is wrapped so a failure gives `{available:false, reason:'error'}` and never breaks finance or sales. Exports `companyFinanceSnapshot`. |
| `backend/modules/insights/index.js` | `/group` route (plus a light `?candidatesOnly=1` mode). |
| `backend/frontend-insights/*` | People and Fleet sections; a "This company / Group" switch. The Group button only shows when the user has more than one company. |
| `backend/tests/insights-people-fleet-group.test.js` | 9 unit tests. |

## Rules used
- **Payroll:** Paytime's own 12-month analysis rules (`payroll/routes/reports.js` /annual-analysis): `is_locked = true` (reversed and draft runs are never locked), the latest snapshot per employee and period, and cost to company = gross + UIF employer + SDL. That file is stability-locked, so its loop is **mirrored, not extracted**. Payroll months are calendar months inside the chosen period.
  - **Parity check, read-only against Paytime's report, tax year 2026/27:** two real client companies (8 and 9 finalized months). Every month is identical to the cent. Amounts are deliberately not written here (no real client data in commits).
- **Group:** only the user's **own** active memberships (never clients reached through a practice). Each company must pass the same 4 gates as `requireModule('insights')`. Each figure is shown only if the user's role **in that company** may see it. Totals are plain sums, and intercompany amounts are **not eliminated** (the page says so). The view is capped at 25 companies.
- **Fleet running costs** exclude purchase price. A renewal cost is dated by its issue date, or by its capture date when it has none.

## Refactors (shared > duplicated)
- `hr/services/summaryService.js`: HR roles plus `buildHrAttention`, used by both the HR API and Insights.
- `assets/services/overviewService.js`: asset roles, `fleetCosts`, `buildFleetOverview`, and `currentMeters` in chunks of 200 ids.
- **Paging fix:** Supabase returns at most 1000 rows even with `.range(0, 9999)`. Every HR and Assets list, attention and cost query now reads every page via `payroll/services/fetchAllRows` (imported only; the file is untouched).

## Verified
- Full jest suite: 1739 pass. Lint: 0 errors. Inline scripts parse.
- E2E Insights **18/18**:
  - People and fleet sections for co 51.
  - A store manager does not see payroll but does see fleet.
  - An owner with one company has no Group button.
  - The super admin's group candidates are his own memberships; the group is limited to the companies chosen, and its payroll matches Paytime.
- After the refactor: HR E2E **29/29**, Assets **41/41**.
- Local E2E note: Leo's pg pool needs `ACCOUNTING_DATABASE_URL = SUPABASE_DB_URL` in the test process. The local `DATABASE_URL` points to another database. Render is not affected.

## Not changed
- Paytime files (only `fetchAllRows` and the snapshot table are read).
- Leo / Charlie report code.
- Permissions config.

```
FOLLOW-UP NOTE
- Area: Payroll figures in Insights
- Dependency: payroll/routes/reports.js (stability-locked)
- What was done now: same rules mirrored + parity proven on real data
- What still needs to be checked: extract a shared read-only payroll-summary helper under the Paytime regression gate so there is one copy
- Risk if not checked: if Paytime's cost-to-company definition changes, Insights must be changed too
- Recommended next review point: next authorised Paytime task
```
```
FOLLOW-UP NOTE
- Area: Group view
- What was done now: plain sums, intercompany not eliminated, own memberships only
- What still needs to be checked: real intercompany elimination (needs Leo inter-company tagging); whether practice owners want a "clients overview" (deliberately excluded)
- Recommended next review point: when a client group asks for consolidated statements
```
