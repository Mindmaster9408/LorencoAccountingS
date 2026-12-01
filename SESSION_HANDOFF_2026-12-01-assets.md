# Session Handoff — 2026-12-01 — Assets app (fleet & equipment), Phase 1

Follows HR Phase 1 (`SESSION_HANDOFF_2026-12-01-hr.md`). Ruan's hotel maintenance program stays a **separate** app and is not part of this.

## What was built (not committed, not deployed)

| File | Purpose |
|---|---|
| `backend/config/migrations/193_assets_phase1.sql` | `assets`, `asset_documents` (stored file immutable by trigger), `asset_renewals`, `asset_service_schedules`, `asset_service_logs`, `asset_meter_readings`, `asset_fuel_logs` + view `asset_current_meter` (`security_invoker`, anon/authenticated revoked). RLS on, no policies. Unique live registration / asset code per company. |
| `backend/modules/assets/index.js` | `/api/assets`: context, overview (KPIs, attention list, 12-month cost trend, top-cost assets), asset CRUD (no delete — dispose/sell), renewals (renewing replaces the previous active one of the same type), schedules, service log, fuel log, manual readings, documents. |
| `backend/modules/assets/services/fleetService.js` | Pure: service due (date and/or meter, worst wins; no history = due), attention list, metrics (cost/km, full-tank L/100 km, distance), monthly costs. |
| `backend/modules/assets/validation.js` | Field specs, cross-field rules (no future-dated logs, sold needs date), meter-history check. |
| `backend/frontend-assets/*` | Dark SPA: Overview, Assets list (filters), asset page (KPIs, details, renewals, schedules, services, fuel, documents, readings). Reads only `assets_token`. |
| `backend/tests/assets-phase1.test.js` | 13 unit tests. |

## Shared code extracted (shared > duplicated)
- `shared/utils/expiry.js`: date maths (days, urgency, addMonths, todaySA). Used by HR and Assets.
- `shared/utils/fieldSpec.js`: whitelisted, typed field validation. Used by HR and Assets.
- `shared/services/privateFileStore.js`: private bucket, auto-created, refuses a public bucket, signed URLs. HR (`hr-files`) and Assets (`asset-files`) both use it.
- HR was refitted onto these; its behaviour is unchanged (11/11).

## Registration
Same pattern as HR: `config/modules.js`, `server.js` (mount and static `/assets`), `shared/routes/auth.js` (validApps +`assets`), `ecoBilling.js` (label), `dashboard.html` (tile, "Testing"), `.eslintignore`. A grep confirmed nothing else uses an absolute `/assets/` path.

## Meter rules
`asset_meter_readings` is the single source of truth. A fuel or service entry with a reading writes a linked reading (`source` + `source_id`), which is kept in step on edit and delete. A reading may not be lower than an earlier-dated reading, or higher than a later-dated one.

## Verified
- Full jest suite: 1732 pass, 0 failures. Lint: 0 errors. Both inline scripts in dashboard.html parse. `node --check` passes.
- Migration 193 dry-run, rolled back: 7 tables and 1 view were created, then rolled back. The DB is unchanged.

## Done after Ruan's "ja" (2026-12-01)
1. Migration 193 RUN — 7 tables + view live; anon has no SELECT on the view (verified).
2. `assets` enabled on test company 51 (eco_clients 44 apps + companies.modules_enabled).
3. E2E **41/41** in company 51 (same middleware chain as server.js): roles (cashier refused, store_manager allowed), tenant isolation, company_id cannot be smuggled, duplicate live registration 409 / reusable after sale, meter rollback + future refused, fuel/service readings linked and kept in step, schedule overdue by date+km then ok after a logged service, renewal replaces old + attention list, overview costs/top assets, L/100 km 8.33 and cost/km, documents (signed URL, private bucket, immutable path, soft remove), dispose rules, audit rows.
4. Left in 51: asset 1 (sold, with history) and asset 3 (bare).

## Still to do
- Visual check of the Assets screens in the browser.
- Commit (on the batch list).

```
FOLLOW-UP NOTE
- Area: Assets Phase 2
- Dependency: Ledger Leo (no fixed-asset register yet), Stockton, Paytime employee_company_cars
- What was done now: purchase_* and cost fields stored; nothing posted to Leo
- What still needs to be checked: depreciation + cost postings (draft journals), parts from stock on a service, show the driver's company-car fringe benefit (read-only)
- Risk if not checked: costs live only in Assets, not in the books
- Recommended next review point: before selling Assets to a client with Leo
```
```
FOLLOW-UP NOTE
- Area: Service schedule "last service"
- What was done now: follows the latest linked service; if every linked service is deleted, the last values stay as they were
- Risk: after deleting the only linked service, the schedule still shows that service's date
- Recommended next check: if this confuses users, store the manual baseline separately
```
Another follow-up: `openForm()` is copied in hr.js and assets.js. Move it to a shared frontend library once a shared static path exists.
