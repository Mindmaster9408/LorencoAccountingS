# Session Handoff — 2026-12-01 — HR app, Phase 1

## Context
Ruan wants Eco to beat a competitor that offers HR + stock + payslips + vehicle management. Agreed order:
**HR → asset engine (vehicles/equipment) → Insights metrics/BI.** His hotel maintenance program stays a **separate** app.

## What was built (not committed, not deployed)

| File | Purpose |
|---|---|
| `accounting-ecosystem/backend/config/migrations/192_hr_phase1.sql` | New tables `hr_employee_profiles`, `hr_documents`, `hr_contracts`, `hr_disciplinary`, `hr_training`. RLS on, no policies. The stored file in `hr_documents` cannot be changed (trigger). Idempotent. |
| `backend/modules/hr/index.js` | API at `/api/hr`: context, employees (read-only, no salary/bank/tax), employee detail (incl. Paytime leave read-only), profile upsert, CRUD for contracts/training, disciplinary (no delete), documents (upload / signed URL / edit / soft remove), attention list. |
| `backend/modules/hr/validation.js` | Whitelisted, typed field specs + cross-field rules (fixed term needs end date, etc.). |
| `backend/modules/hr/services/expiryService.js` | Pure attention list (expired / due ≤14d / upcoming). Built to be reused by the asset engine. |
| `backend/modules/hr/services/storageService.js` | PRIVATE bucket `hr-files`, auto-created on first upload; refuses a public bucket. |
| `backend/frontend-hr/*` | Dark single-page app: Overview (KPIs + needs attention), Employees list, employee page. Only reads `hr_token` from browser storage. |
| `backend/tests/hr-phase1.test.js` | 11 unit tests. |
| `config/modules.js`, `server.js`, `shared/routes/auth.js` (validApps +`hr`), `shared/services/ecoBilling.js` (label), `frontend-ecosystem/dashboard.html` (tile, "Testing"), `.eslintignore` | Registration, same pattern as Insights. |

## Access rules
- HR_ROLES: super_admin, business_owner, practice_manager, administrator, admin, accountant, payroll_admin.
- DISCIPLINARY_ROLES (disciplinary records + documents in the 'disciplinary' category): super_admin, business_owner, practice_manager, administrator, admin.
- Every query is filtered by `req.companyId`; the employee and any linked document are checked to belong to that company. Every write is audit-logged (module `hr`).

## What was NOT changed
- Paytime: no payroll file, table or column was touched. The employee master and leave stay in Paytime.
- `backend/config/permissions.js` was not touched: the roles live in the module.

## Verified
- jest `tests/hr-phase1.test.js` 11/11. `npm run lint` 0 errors. `node --check` on all changed JS. Both inline scripts in dashboard.html parse.
- Migration 192 dry-run against Supabase inside a rolled-back transaction: 5 tables were created, then rolled back. The DB is unchanged.

## Done after Ruan's "ja" (2026-12-01)
1. Migration 192 RUN — 5 tables live.
2. `hr` enabled on test company 51 (eco_clients 44 apps + companies.modules_enabled).
3. E2E **29/29** in company 51 (mini Express app with the same middleware chain as server.js: authenticateToken → requireModule('hr') → auditMiddleware): tenant isolation (other company 404), no salary/bank/tax leak, upload + signed URL serves the original, private bucket, wrong file type refused, contract/training/disciplinary rules, all 5 attention kinds, accountant cannot see/add disciplinary, store_manager refused, DB trigger blocks file change, soft remove, audit rows. User 39 was temporarily made accountant in 51 and restored to cashier.
4. Test rows left in 51 so the screens show data: profile, contract 1, training 1, disciplinary 1, document 1 (soft-removed).

## Still to do
- Visual check of the HR screens in the browser (after deploy or locally).
- Commit (on the batch commit list).

```
FOLLOW-UP NOTE
- Area: HR Phase 2
- Dependency: Paytime leave logic (attendance.js, CRITICAL file)
- What was done now: leave shown read-only
- What still needs to be checked: leave requests/approvals from HR must call Paytime's own leave code, not duplicate balance maths
- Risk if not checked: leave balances drift between apps
- Recommended next review point: before building HR self-service
```
Phase 2 ideas: employee self-service (payslips, leave requests; `employees.user_id` exists), onboarding checklists, e-mail expiry reminders, HR cards in Insights.
