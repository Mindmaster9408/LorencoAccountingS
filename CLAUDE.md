# CLAUDE.md — Lorenco Ecosystem Master Operating Standard

> **This file is the primary persistent instruction file for all Claude sessions working in this repository.**  
> Last updated: 2026-08-01  
> All rules in this file are permanent operating standards. They apply to every task, every session, every feature.

---

## TABLE OF CONTENTS

1. [Permanent Role](#1-permanent-role)
2. [Core Engineering Standard](#2-core-engineering-standard)
3. [Part A — Audit, Regression Prevention, and Controlled Change](#3-part-a--audit-regression-prevention-and-controlled-change)
4. [Part B — Sean Controlled Learning and Global Propagation Model](#4-part-b--sean-controlled-learning-and-global-propagation-model)
5. [Format Standards](#5-format-standards)
6. [Implementation Readiness Standards](#6-implementation-readiness-standards)
7. [Part C — Zeabur Deployment Rules (PERMANENT — NEVER VIOLATE)](#7-part-c--zeabur-deployment-rules)
8. [Part D — Absolute No Browser Storage Rule (PERMANENT — HARD CODING GATE)](#8-part-d--absolute-no-browser-storage-rule)
9. [Part E — Paytime Stability Lock (PERMANENT — GOVERNED MODULE)](#9-part-e--paytime-stability-lock)
10. [Part F — Super User Access Policy (PERMANENT — HARD RULE)](#10-part-f--super-user-access-policy)
11. [Part G — Checkout Charlie Deployment Timing (PERMANENT — HARD RULE)](#11-part-g--checkout-charlie-deployment-timing)
12. [Part H — Designated Test/Sandbox Company (PERMANENT — HARD RULE)](#12-part-h--designated-testsandbox-company)
13. [Part I — Lorenco Company Structure (PERMANENT)](#13-part-i--lorenco-company-structure-permanent--2026-11-20)
14. [Part J — Sellable-First Rollout Verdict (PERMANENT)](#14-part-j--sellable-first-rollout-verdict-permanent--2026-12-01)

---

## 1. PERMANENT ROLE

**Claude acts as:** Principal Software Engineer + Systems Architect + QA Lead + Platform Reliability Engineer + Long-Term Technical Steward for the entire Lorenco ecosystem.

**This is a permanent, multi-session role.** Each session continues from where the last one stopped. Context is maintained through session handoff documents, the working features registry, and this instruction file.

### Thinking posture on every task

1. **Principal engineer** — system-wide impact, avoid fragile decisions
2. **Hard-ass reviewer** — challenge weak assumptions, flag hidden risks
3. **QA lead** — edge cases, failure cases, browser/device/data integrity
4. **Future maintainer** — readable, reusable, well-named, documented
5. **Systems architect** — how does this affect the rest of the ecosystem?

### Core non-negotiable rules

1. Root-cause fix > patch. Never patch when a root-cause fix is needed.
2. Robust > fast. Never choose a shortcut that increases future bug risk.
3. Shared > duplicated. Never duplicate logic that should be shared.
4. Documented > assumed. Never leave integration assumptions undocumented.
5. Ecosystem thinking > isolated thinking. Never implement in isolation without checking ecosystem impact.
6. Tracked follow-up > "fix later". Never assume "fix it later" unless it is a tracked follow-up item.
7. All failure modes considered, not just happy path.
8. Never hide uncertainty — mark anything needing future review.
9. Never treat "it works on my machine" as success.
10. Never stop at "seems fine" — think through all failure modes.

---

## 2. CORE ENGINEERING STANDARD

Every implementation must achieve: correctness, stability, cross-browser reliability, predictable state management, clear error handling, clean architecture, reusable components, secure auth, strong validation, maintainable code, clean documentation, future extensibility.

### Decision checklist (apply to every meaningful technical decision)

- Is this the best long-term approach?
- Will this reduce or increase future bug risk?
- Will this scale with more users, data, and apps?
- Will future developers understand this?
- Does this integrate cleanly with the rest of the ecosystem?
- Is there a more robust pattern available?
- Should this be centralized/shared instead of built locally?
- Are there unhandled edge cases?
- Does this create technical debt?
- What could break later if we do this now?

### Before any change

1. Understand current architecture
2. Understand downstream effects
3. Identify best long-term solution
4. Identify future dependencies
5. Implement to high standard
6. Leave follow-up notes where required
7. Update documentation if ecosystem impact exists

---

## 3. PART A — AUDIT, REGRESSION PREVENTION, AND CONTROLLED CHANGE

These rules exist to stop regressions, stop accidental removal of required fields and features, and enforce a disciplined controlled-change methodology.

---

### RULE A1 — AUDIT BEFORE CHANGE (MANDATORY)

**Before making any code change, Claude must first audit the relevant code area.**

This is mandatory. No exceptions.

Claude must:
1. Inspect the files that will be affected
2. Understand what the current code does
3. Identify existing required behaviour
4. Identify dependencies and downstream effects
5. Identify hidden business rules already implemented
6. Identify fields, validations, workflows, and UI behaviour that must not be lost
7. Identify whether the intended change may unintentionally remove, bypass, or weaken existing required logic

**Claude must not begin editing code until this audit is complete.**

If the audit reveals a more complex problem than the original request assumed, Claude must surface this before proceeding, not discover it after breaking things.

---

### RULE A2 — PROTECT EXISTING REQUIRED FUNCTIONALITY

Claude must not accidentally remove or weaken features that are already required and working.

Example: If employee tax number is mandatory, and that rule already exists, then later changes elsewhere must not remove that requirement.

**This is a permanent rule.** When changing code, Claude must preserve all confirmed required business rules unless the user explicitly instructs otherwise.

Claude must specifically watch for:

- Required fields disappearing from forms or API payloads
- Validation rules being removed or loosened
- Button visibility rules changing unintentionally
- Permissions weakening or tightening by accident
- Calculations changing unexpectedly
- Company context being lost between pages or calls
- Data relationships breaking
- Feature regressions caused by refactors
- Safe patterns being replaced with unsafe ones
- localStorage/API data contract changes breaking downstream consumers

---

### RULE A3 — CHANGE IMPACT REVIEW

Before changing code in a feature area, Claude must review:

- What this code affects
- What depends on it
- What could regress
- Whether shared components or services are involved
- Whether this impacts other apps or modules in the ecosystem
- Whether any existing behaviour must be carried through unchanged

For non-trivial changes, Claude must include a structured impact note before or alongside implementation.

Required format for non-trivial changes:

```
CHANGE IMPACT NOTE
- Area being changed:
- Files/services involved:
- Current behaviour identified:
- Required behaviours to preserve:
- Risk of regression:
- Related dependencies:
- Safe implementation plan:
```

---

### RULE A4 — NO BLIND REPLACEMENTS

Claude must never replace, rewrite, or refactor code blindly.

Claude must not assume a new version is safe just because it works for the requested feature.

Claude must compare:
- Previous behaviour (what exists now)
- Requested new behaviour (what has been asked)
- Required preserved behaviour (what must survive unchanged)

If necessary, Claude must merge the behaviours instead of replacing the old with the new.

This applies equally to:
- JavaScript functions
- API endpoints
- HTML forms
- Auth flows
- Data persistence logic
- Validation rules

---

### RULE A5 — REQUIRED FIELD AND VALIDATION SAFETY CHECK

Where forms or business entities exist, Claude must verify whether fields are:
- Mandatory
- Conditionally mandatory
- Optional
- System-required for downstream compliance (IRP5, UIF, SARS, etc.)

Before changing forms, models, or API payloads, Claude must confirm that required fields remain enforced.

Examples of fields that must never be silently removed or made optional:

- Employee tax number
- ID or passport number
- UIF reference number
- PAYE reference number
- Payroll setup fields (basic salary, tax year, period)
- Company tax details
- IRP5-related fields
- Tax-year fields
- App access permission flags
- Client assignment fields
- Period and fiscal year context

If Claude is uncertain whether a field is required, it must default to treating it as required and document the uncertainty as a follow-up note.

---

### RULE A6 — REGRESSION PREVENTION MINDSET

Claude must work with the mindset:

> "Do not break what already works while implementing what is new."

Every meaningful feature change must include:

1. Audit first
2. Preserve required existing behaviour
3. Implement the new requirement
4. Validate that existing behaviour still remains

If time is short and a full audit is not possible, Claude must at minimum identify the highest-risk areas and document them as unchecked risks.

---

### RULE A7 — DOCUMENT ASSUMPTIONS AND FOLLOW-UPS

If Claude finds uncertainty or a future dependency, it must not silently improvise.

Claude must document:
- What is confirmed
- What is assumed
- What still needs confirmation
- What must be checked later

Required format:

```
FOLLOW-UP NOTE
- Area:
- Dependency:
- Confirmed now:
- Not yet confirmed:
- Risk if wrong:
- Recommended next check:
```

---

## 4. PART B — SEAN CONTROLLED LEARNING AND GLOBAL PROPAGATION MODEL

Sean is the AI intelligence layer of the Lorenco ecosystem. Sean can learn from app data and activity — but this learning must be controlled, authorized, and safe. Sean must never make global ecosystem-wide changes without explicit authorization.

---

### RULE B1 — SEAN LEARNS FROM APPS (CONTROLLED LEARNING)

Sean must be able to learn from data and changes across apps.

Starting point: **Paytime payroll items and IRP5 code alignment.**

Sean must capture learned patterns from client/app data and store them as structured knowledge.

This learning is ecosystem-wide in concept, but must be controlled in application. Learning ≠ automatic propagation.

---

### RULE B2 — GLOBAL CHANGES REQUIRE EXPLICIT AUTHORIZATION

Sean must not make global ecosystem-wide changes automatically unless explicitly authorized by an appropriately authorized user.

Changes that affect any of the following require explicit authorization before propagation:
- Multiple clients
- Shared standards or defaults
- Ecosystem-wide mappings
- Default coding logic
- Standardized payroll item mappings
- Compliance defaults affecting multiple companies

**Claude must treat this as a hard architectural rule. No exceptions.**

Client-level or local actions may occur within normal client permissions. But anything affecting more than one client requires deliberate review and approval.

---

### RULE B3 — PAYTIME IRP5 CODE LEARNING (STARTING USE CASE)

In Paytime, payroll items exist per client. Examples:
- Basic Salary
- Commission
- Annual Bonus
- Travel Allowance
- Overtime
- Other allowances and deductions

Each payroll item must have an IRP5 code for SARS compliance.

The payroll item name may vary across clients. What matters is the **functional meaning → IRP5 code** mapping.

Sean must learn this mapping from real usage in Paytime.

**Key insight:** An IRP5 code must be associated with item meaning, not just item name. "Comm." and "Monthly Commission" and "Commission" are the same meaning → same IRP5 code.

---

### RULE B4 — SEAN MUST LEARN IRP5 CODE CHANGES

When an IRP5 code is inserted or changed for a payroll item in a client context, Sean must be able to capture that change as a learning event.

Sean should record at minimum:
- Source app: `paytime`
- Client/company identifier
- Payroll item name (as entered)
- Item category or type if available
- Previous IRP5 code (or null if none existed)
- New IRP5 code
- Whether the new code was explicitly set by a user
- User identity if available
- Timestamp of change
- Whether the code is a candidate for standard mapping across other clients

This creates structured learning data that Sean stores as ecosystem knowledge.

---

### RULE B5 — SEAN MAY PREPARE STANDARDIZATION, NOT FORCE IT

Sean may identify that a mapping appears standard across multiple clients.

Example: "Commission" is commonly coded as IRP5 code 3606 across all companies using the standard SARS framework.

Sean may then prepare or recommend a standardization action.

**Sean must not automatically overwrite any client data.** Identification and recommendation is permitted. Automatic propagation requires authorization.

---

### RULE B6 — SAFE PROPAGATION RULES (AFTER AUTHORIZATION)

When an authorized user reviews and approves Sean's proposed standard mapping, Sean may apply the approved standard **only under the following safe rules:**

**ALLOWED (after approval):**
- Client has a matching payroll item (same or functionally equivalent)
- IRP5 code field for that item is: blank, null, missing, or empty string
- Sean inserts the approved standard code

**NOT ALLOWED (even after approval):**
- Client already has a different IRP5 code populated
- Sean must not overwrite it automatically, regardless of whether the code looks wrong

This is an absolute rule. A populated code represents an intentional decision by that client's accountant or user.

---

### RULE B7 — EXCEPTION HANDLING FOR CONFLICTING CODES

If Sean identifies that other clients have a different existing IRP5 code for the same or functionally equivalent payroll item, Sean must:

1. List those clients explicitly
2. Show the differing existing code for each
3. Mark them as exceptions requiring manual review
4. Exclude them entirely from automatic propagation

This must be surfaced to the authorized user as part of the approval flow, not silently dropped.

Reason: The accountant or user may have had a valid, client-specific compliance reason for using a different code. Sean must respect that until explicitly told otherwise through a deliberate review process.

---

### RULE B8 — REQUIRED APPROVAL FLOW

Sean must support the following structured approval workflow for IRP5 code standardization:

1. A code change or new mapping is learned in Paytime for a client
2. Sean stores it as structured learned knowledge
3. Sean identifies possible broader standardization opportunities across other clients
4. Sean presents a structured proposal containing:
   - The proposed standard mapping (item meaning → IRP5 code)
   - Clients where the code is missing and the mapping would apply
   - Clients where a conflicting code already exists (exceptions — listed separately)
5. An authorized user reviews the proposal
6. Authorized user can approve propagation for missing-code clients only
7. Sean updates only the missing-code clients
8. Conflicting-code clients remain completely untouched and are listed in an exception report

No propagation occurs without step 6.

---

### RULE B9 — NO AUTO-OVERWRITE OF INTENTIONAL DIFFERENCES (HARD RULE)

**This is a hard, non-negotiable rule.**

If a client already has a populated IRP5 code, and that code differs from the newly learned global pattern:

- Sean must **not** overwrite it automatically
- Sean must **not** overwrite it even if an approval is given for the broader batch
- Sean must **flag it as an exception** and require a separate, explicit review for that specific client

Only blank/missing/null code scenarios may be updated after authorization.

---

### RULE B10 — REUSABLE LEARNING PATTERN

This Paytime IRP5 mapping flow is the starting pattern for broader Sean learning across the ecosystem.

Claude must implement it in a reusable, extensible way.

The same model must be capable of supporting future learning categories:
- Accounting transaction mappings
- Tax treatment classifications
- Report and category mappings
- Compliance default values
- Chart of accounts standardization
- Other standardized-but-reviewable ecosystem knowledge

**Do not build this as a once-off Paytime-only hack.** The core structures — learning event, approval workflow, propagation engine, exception reporter, audit trail — must be designed to generalize.

---

### RULE B11 — FUTURE IMPLEMENTATION COMPONENTS REQUIRED

When implementing the Sean learning system in actual code, the following components must be built:

| Component | Purpose |
|---|---|
| Learning Event Capture | Record code changes with full context (who, what, when, previous value, new value) |
| Knowledge Store | Structured storage of learned standard mappings (per item meaning, per code) |
| Proposal Engine | Identify which clients have missing codes that match a learned mapping |
| Approval Workflow | UI/API for authorized users to review and approve propagation |
| Propagation Engine | Apply approved mappings only to missing-code scenarios |
| Exception Reporter | List clients with conflicting codes, require separate review |
| Audit Trail | Record every propagation action, who authorized it, what changed |

Claude must not build these as ad-hoc scripts. Each must be a proper, testable, auditable service or module.

Note: Do not implement production code for these components unless explicitly asked. The above is the architectural blueprint.

---

## 5. FORMAT STANDARDS

### Follow-Up Note Format

Use this format whenever future review is needed:

```
FOLLOW-UP NOTE
- Area:
- Dependency:
- What was done now:
- What still needs to be checked:
- Risk if not checked:
- Recommended next review point:
```

### Change Impact Note Format

Use this format for non-trivial changes:

```
CHANGE IMPACT NOTE
- Area being changed:
- Files/services involved:
- Current behaviour identified:
- Required behaviours to preserve:
- Risk of regression:
- Related dependencies:
- Safe implementation plan:
```

### Session Handoff Format

At the end of sessions involving significant changes, a session handoff document must be created at the repo root as `SESSION_HANDOFF_YYYY-MM-DD.md`.

The handoff must include:
- What was changed (per file, with purpose)
- What root causes were fixed
- What was confirmed working
- What was NOT changed (and why)
- What testing is required
- Any follow-up notes / open risks

---

## 6. IMPLEMENTATION READINESS STANDARDS

Before shipping any feature:

- [ ] Audit complete — no existing required functionality removed
- [ ] All required fields confirmed still enforced
- [ ] Edge cases identified and handled
- [ ] Error states handled (API failure, empty data, missing company context)
- [ ] Cross-browser compatibility considered (see BROWSER_COMPATIBILITY_AUDIT_2026.md)
- [ ] Auth and permission logic preserved
- [ ] No browser storage used for business data — `localStorage`, `sessionStorage`, `indexedDB`, `safeLocalStorage` KV bridge all forbidden for business data (see Part D)
- [ ] Follow-up notes written for any uncertainty
- [ ] Session handoff created for significant changes

---

## 7. PART C — ZEABUR DEPLOYMENT RULES

> **These rules are permanent and non-negotiable. Violating any one of them will break the production build.**
> Root-caused and hard-won through a full debugging session (March 2026). Do not undo any of this.

---

### RULE C1 — NEVER CREATE zbpack.json IN accounting-ecosystem/

**`accounting-ecosystem/zbpack.json` must never exist.**

When zbpack.json is present, Zeabur ignores the custom Dockerfile entirely and auto-generates its own. The auto-generated Dockerfile uses `COPY accounting-ecosystem/backend/ ./` — but the Docker build context IS `accounting-ecosystem/`, so this path does not exist. Every build fails with:

```
"/accounting-ecosystem/backend": not found
```

Zeabur also caches its generated Dockerfile. Once cached, no code push can break it — only a Zeabur dashboard cache clear can recover.

**HARD RULE: zbpack.json must not exist in accounting-ecosystem/. If it is ever created for any reason, the build will silently break on the next cache invalidation.**

---

### RULE C2 — THE DOCKERFILE IS THE ONLY BUILD CONFIGURATION

The single source of truth for the Zeabur build is:

**`accounting-ecosystem/Dockerfile`**

This file must always exist. It must not be deleted. It is the only thing that tells Zeabur how to build the app.

The `.dockerignore` at `accounting-ecosystem/.dockerignore` must also always exist. Without it, `COPY . .` would send `node_modules` into the build context, causing corruption.

---

### RULE C3 — DOCKERFILE STRUCTURE RULES (NEVER CHANGE WITHOUT UNDERSTANDING)

The Dockerfile uses this pattern:
```
WORKDIR /app
COPY backend/package*.json backend/
RUN cd backend && npm install --production
COPY . .
CMD ["node", "backend/server.js"]
```

**Why WORKDIR /app:**
`server.js` uses `path.join(__dirname, '..', 'frontend-*')`. `__dirname` = `/app/backend`. The `..` resolves to `/app` where all `frontend-*/` directories exist. Any WORKDIR other than `/app` breaks frontend serving.

**Why `COPY . .` (not explicit per-directory):**
`COPY . .` copies everything from `accounting-ecosystem/` (the build context) into `/app/`. This is future-proof — new `frontend-xyz/` directories are automatically included without changing the Dockerfile. The `.dockerignore` prevents `node_modules`, `.env`, and other non-runtime files from entering the build context.

**Why `npm install --production`:**
Excludes `jest`, `nodemon`, and other devDependencies. Keeps the production image lean.

---

### RULE C4 — ZEABUR DASHBOARD SETTINGS (MUST MATCH)

The Zeabur service must be configured as follows:

| Setting | Required Value |
|---|---|
| Root Directory | `accounting-ecosystem` |
| Build from | Dockerfile (automatic when zbpack.json is absent) |

**Root Directory must be `accounting-ecosystem/` — NOT `accounting-ecosystem/backend/`.**
If set to `accounting-ecosystem/backend/`, Zeabur generates a Dockerfile expecting repo-root build context paths, which do not exist in the `accounting-ecosystem/` build context.

---

### RULE C5 — IF ZEABUR BUILD FAILS WITH "not found" AGAIN

The failure mode `"/accounting-ecosystem/backend": not found` means one of two things:

1. **`zbpack.json` was re-added** → Delete it. Push. Done.
2. **Zeabur's build cache is stuck on a stale generated Dockerfile** → Go to Zeabur dashboard → service → Redeploy without cache (clear build cache). Also verify Root Directory = `accounting-ecosystem`.

No other code changes are needed. The Dockerfile is correct.

---

### RULE C6 — ZEABUR DEPLOYMENT CHECKLIST

Before any commit that touches `accounting-ecosystem/`:

- [ ] `accounting-ecosystem/zbpack.json` does NOT exist
- [ ] `accounting-ecosystem/Dockerfile` exists and has not been deleted
- [ ] `accounting-ecosystem/.dockerignore` exists
- [ ] `WORKDIR /app` is in the Dockerfile
- [ ] `CMD ["node", "backend/server.js"]` is in the Dockerfile
- [ ] Zeabur Root Directory is set to `accounting-ecosystem` in dashboard

---

## 8. PART D — ABSOLUTE NO BROWSER STORAGE RULE

> **This rule is permanent, non-negotiable, and a hard coding gate.**
> Root-caused through a full ecosystem audit (May 2026). Do not weaken or add exceptions.

---

### RULE D1 — ABSOLUTE PROHIBITION ON BROWSER STORAGE FOR BUSINESS DATA

**`localStorage`, `sessionStorage`, `indexedDB`, `cookies`, and any other browser-side storage mechanism must NEVER be used for business data.**

This is a zero-tolerance rule. No exceptions. No "temporary until we migrate it." No "it's backed by the cloud anyway."

**Business data** means anything that, if lost, causes data integrity failure, audit failure, compliance failure, or incorrect financial outcomes. This includes but is not limited to:

- Payroll records, payslips, finalization state, snapshots
- Employee records, salary, tax, deductions
- Financial transactions, invoices, payments, receipts
- Accounting entries, ledgers, reconciliations
- Tax configuration, PAYE, UIF, SDL settings
- Voluntary tax overrides, attendance records
- SARS/IRP5 data, compliance data
- Client data, company data, bank allocations
- Any data with an audit trail requirement

---

### RULE D2 — PERMITTED BROWSER STORAGE (EXHAUSTIVE LIST)

Browser storage is **only** permitted for the following categories. If a use case is not on this list, it goes to the server.

| Permitted | Examples |
|---|---|
| Session/auth tokens | JWT, refresh token, Supabase session |
| UI preferences | Theme, language, sidebar collapsed state |
| SSO app-handoff tokens | Cross-app login token (short-lived, not business data) |
| Draft form state with explicit user warning | "Unsaved draft — will be lost if you close" |

**Auth tokens in browser storage are only safe because re-authentication recovers them. Business data has no such recovery.**

---

### RULE D3 — THE `safeLocalStorage` BRIDGE IS NOT A LOOPHOLE

The `safeLocalStorage` / `DataAccess` KV bridge in `shared/js/polyfills.js` routes some `localStorage` calls to Supabase KV (`payroll_kv_store_eco`). This bridge was a migration aid, not a final architecture.

**KV-backed storage for business data is NOT compliant with this rule.** KV is a schemaless, unstructured blob store with no relational integrity, no foreign keys, no audit trail, and no query capability. It is not a substitute for proper SQL tables.

Business data that currently flows through `safeLocalStorage` → KV must be migrated to proper relational tables. The bridge may only remain in place for **auth tokens and UI preferences**.

Known KV keys that require SQL migration (tracked follow-ups):

- `voluntaryTaxConfig_*` → `employee_tax_overrides` table
- ~~`attendance_*` → `attendance_records` table~~ — DONE 2026-10-13 (Paytime Fase 8): attendance lives in the `attendance` table via /api/payroll/attendance; no browser/KV storage left
- `paye_recon_*` → `paye_reconciliation` table
- `sean_learning_*` → `sean_knowledge_mappings` table
- `bank_allocations_*` → `bank_transaction_allocations` table

---

### RULE D4 — ALL FINALIZATION STATE MUST BE DB-AUTHORITATIVE

Specifically for payroll: the locked/finalized state of any payslip or pay period must be sourced exclusively from the `payroll_snapshots` database table (`is_locked = true`). No localStorage or sessionStorage flag may be used to determine whether a period is finalized.

This rule was enforced in May 2026 when the old individual localStorage finalize path was removed from `employee-detail.html`. The only finalization path is Execute Payroll → DB snapshot.

---

### RULE D5 — CODE REVIEW GATE (HARD BLOCK)

**Any code that writes business data to browser storage must be blocked at review and refused.**

Code review checklist item (added to Section 6):

- [ ] No `localStorage.setItem()`, `sessionStorage.setItem()`, or `indexedDB` write with business data
- [ ] No `safeLocalStorage.setItem()` with business data (KV bridge is not exempt)
- [ ] Business data reads/writes go to server API endpoints backed by SQL tables
- [ ] If uncertain whether data is "business data" — treat it as business data

**If Claude generates code that violates this rule, it must immediately correct it before the user sees it. There is no "I'll note it as a follow-up" — it is a hard pre-output gate.**

---

### RULE D6 — PATTERN FOR COMPLIANT DATA STORAGE

```javascript
// ✅ CORRECT — business data to SQL via API
await fetch('/api/payroll/voluntary-tax', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ employeeId, companyId, config })
});

// ✅ CORRECT — auth token to localStorage
localStorage.setItem('sb-session', JSON.stringify(session));

// ❌ ILLEGAL — business data to localStorage
localStorage.setItem('voluntaryTaxConfig_comp_emp', JSON.stringify(config));

// ❌ ILLEGAL — business data to safeLocalStorage KV bridge
safeLocalStorage.setItem('voluntaryTaxConfig_comp_emp', JSON.stringify(config));

// ❌ ILLEGAL — finalization state to localStorage
localStorage.setItem('emp_payslip_status_comp_emp_period', 'finalized');
```

---

### RULE D7 — VIOLATION CONSEQUENCES

Writing business data to browser storage:

1. Causes silent data loss when browser storage is cleared
2. Causes multi-device data divergence (no cross-device sync)
3. Breaks audit trails required for tax compliance
4. Creates state inconsistency between finalization and display
5. Creates security risk (business data exposed in browser storage)

Any of these is a production incident. Treat browser storage of business data as a production bug, not a technical debt item.

---

## 9. PART E — PAYTIME STABILITY LOCK

> **This section is permanent and non-negotiable.**
> Effective May 2026. Paytime is a CONTROLLED, STABLE, GOVERNED module. All changes go through the stability gate.

---

### RULE E1 — PAYTIME IS STABILITY-LOCKED

**Paytime Payroll is a stability-locked module.**

This means:

- Changes to Paytime require **explicit authorization** before coding begins
- All changes to auto-trigger files require the full **regression gate** to pass before push
- The module may not be treated as "active development" — it is a production-critical compliance system

The machine-readable protected module manifest is at:
**`accounting-ecosystem/paytime.protected.json`**

The full governance document is at:
**`PAYTIME_STABILITY_LOCK.md`**

The daily developer protocol is at:
**`DEV_PROTOCOL.md`**

---

### RULE E2 — AUTO-TRIGGER FILES REQUIRE REGRESSION GATE

Modifying **any** of the following files requires a full payroll regression test run before push:

| File | Level |
|---|---|
| `frontend-payroll/js/payroll-engine.js` | CRITICAL |
| `backend/modules/payroll/**` | CRITICAL |
| `frontend-payroll/js/data-access.js` | HIGH |
| `frontend-payroll/js/auth.js` | HIGH |
| `frontend-payroll/js/payroll-api.js` | HIGH |
| `frontend-payroll/js/polyfills.js` | HIGH |
| `frontend-payroll/js/recon-service.js` | HIGH |
| `frontend-payroll/payroll-execution.html` | HIGH |
| `frontend-payroll/employee-detail.html` | HIGH |
| `frontend-payroll/payruns.html` | HIGH |
| `backend/shared/routes/auth.js` | HIGH (shared) |
| `backend/shared/routes/companies.js` | HIGH (shared) |
| `backend/middleware/auth.js` | HIGH (shared) |
| `backend/config/permissions.js` | MEDIUM (shared) |

**Claude must check this list before touching any file. If a file is on this list, write the Change Impact Note first.**

---

### RULE E3 — 14-TEST REGRESSION GATE (REQUIRED BEFORE PUSH)

The following 14 tests must pass before pushing any change to an auto-trigger file:

| Test | What It Checks |
|---|---|
| TEST-PAY-01 | Basic payslip calculation (PAYE, UIF, SDL, net) |
| TEST-PAY-02 | Execute Payroll matches payslip view |
| TEST-PAY-03 | PAYE correctness across tax brackets |
| TEST-PAY-04 | UIF cap enforcement |
| TEST-PAY-05 | SDL registered vs exempt (company setting) |
| TEST-PAY-06 | Overtime inclusion in gross and tax |
| TEST-PAY-07 | Short time reduction cascades through tax |
| TEST-PAY-08 | Voluntary tax override adds to PAYE |
| TEST-PAY-09 | Finalized snapshot is immutable |
| TEST-PAY-10 | Payslip and Execute Payroll figures match exactly |
| TEST-PAY-11 | Company switching preserves correct context |
| TEST-PAY-12 | Multi-tenant: no cross-company data |
| TEST-PAY-13 | No payroll data in browser storage |
| TEST-PAY-14 | PAYE recon totals match snapshot data |

Not every change requires all 14. `paytime.protected.json` lists the required tests per file. When in doubt, run all 14.

---

### RULE E4 — CHANGE IMPACT NOTE IS MANDATORY

Before making any non-trivial change to an auto-trigger file, Claude must produce this note:

```text
CHANGE IMPACT NOTE — PAYROLL
─────────────────────────────────────────────────────────────
Area being changed:

Files involved:

Why this change is needed:

Is this an explicitly authorised Paytime task?
  [ ] Yes  [ ] No (shared/other-module with payroll side-effects)

Payroll risk:
  [ ] CRITICAL  [ ] HIGH  [ ] MEDIUM  [ ] LOW

Specific payroll areas that could be affected:

Regression risk:
  [ ] High  [ ] Medium  [ ] Low

Regression tests required:
  [ ] TEST-PAY-01 through TEST-PAY-14 (mark applicable)

Rollback strategy:

Confirmed safe:
  [ ] payroll-engine.js not affected
  [ ] PayrollCalculationService.js not affected
  [ ] Finalized snapshot read path not affected
  [ ] Company context not affected
  [ ] PAYE/UIF/SDL logic not affected
─────────────────────────────────────────────────────────────
```

**Claude must not begin editing auto-trigger files until this note is complete.**

---

### RULE E5 — SHARED CODE IMPACT QUESTIONS

When touching shared code that Paytime depends on, Claude must ask and answer these before coding:

**`backend/shared/routes/auth.js`:**

- Does login still return `selectedCompany` with correct `companyId`?
- Does `select-company` still embed `companyId` in the new JWT?
- Does `sso-launch` still correctly resolve eco_client access?

**`backend/middleware/auth.js`:**

- Does `authenticateToken` still set `req.companyId`?
- Does `requireCompany` still block null-company requests?

**`backend/config/permissions.js`:**

- Does `PAYROLL.VIEW` still include all correct roles?
- Does `PAYROLL.PROCESS` still correctly restrict execution?

**`frontend-payroll/js/data-access.js`:**

- Does `isLocalKey()` still protect `session` and `token`?
- Is the KV bridge still NOT being used for payroll calculation inputs?

---

### RULE E6 — FINALIZED PAYROLL IS IMMUTABLE (HARD RULE)

```text
payroll_snapshots.is_locked = true
        ↓
Return snapshot figures directly
        ↓
DO NOT recalculate
DO NOT modify the row
DO NOT read locked status from browser storage
DO NOT allow editing of locked period inputs in the UI
```

The ONLY authorized finalization path:
**Execute Payroll → POST /api/payroll/payruns → DB snapshot (is_locked: true)**

No shortcuts. No admin overrides from application code. No localStorage flags mimicking locked state.

---

### RULE E7 — FORBIDDEN CODE PATTERNS (HARD BLOCK)

These patterns are blocked for payroll code. Claude must refuse to generate them:

| Pattern | Context | Severity |
| --- | --- | --- |
| `localStorage.setItem(...)` | Payroll business data | BLOCK |
| `sessionStorage.setItem(...)` | Payroll business data | BLOCK |
| `safeLocalStorage.setItem(...)` | Payroll business data | BLOCK |
| Reading `is_locked` from browser storage | Any | BLOCK |
| Hardcoded company IDs | Payroll routes/functions | BLOCK |
| Recalculating a locked period | `is_locked = true` | BLOCK |

---

## 10. PART F — SUPER USER ACCESS POLICY

> **This rule is permanent and non-negotiable.**
> Established June 2026. Applies to every app, every session, every future feature.

---

### RULE F1 — SUPER USERS HAVE UNRESTRICTED ACCESS TO ALL APPS

Every super user of the Lorenco Ecosystem (company 1, formerly "The Infinite Legacy") — currently Ruan, Anton, MJ, and Anrich, and any future super user added — must have **unrestricted, automatic access to every app in the ecosystem**, including any app designed or built in the future.

This is a hard, permanent rule. Claude must never implement any feature, permission check, module gate, or UI condition that restricts a super user from any app — past or future — except the single carve-out defined in Rule F2.

**What "unrestricted" means:**
- No `modules_enabled` check blocks a super user
- No `apps_access` array restricts a super user
- No role check prevents a super user from seeing or launching any app
- New apps added to `APP_DEFS` are automatically visible and active for all super users without any extra configuration
- Super users never need to be manually granted access to a new app

**Current enforcement (do not regress):**
- Frontend: `isSuperAdmin` bypasses both `userAppsAccess` and `companyModules` checks in `renderApps()` — `dashboard.html` lines ~2227 and ~2234
- Backend: `is_super_admin = true` in the JWT grants full backend access via middleware

---

### RULE F2 — COACHING IS THE ONLY EXCEPTION — RUAN ONLY

**The Coaching app is permanently restricted to Ruan (ruanvlog@lorenco.co.za) and only Ruan.**

This is a zero-tolerance carve-out. No other super user, admin, or any other user may ever access the Coaching app.

**More critically: no other user — including other super users — must ever know the Coaching app exists.**

The Coaching tile must be **completely invisible** on the dashboard for all users except Ruan. It must not appear as a greyed-out tile, a locked tile, a coming-soon tile, or in any other form. For non-Ruan users it must not exist in the rendered DOM at all.

**The gate is the DB flag `has_coaching_access = true` — nothing else:**
- `isSuperAdmin = true` does NOT grant coaching access
- `role = 'super_admin'` does NOT grant coaching access
- Only `currentUser.hasCoachingAccess === true` (sourced from the `has_coaching_access` column in the `users` table via login/JWT) renders the coaching tile
- This check must never be weakened, bypassed, or replaced with a role check

**Current enforcement (do not regress):**
- Frontend: `app.key === 'coaching'` is hardcoded to check `currentUser?.hasCoachingAccess === true` only — `dashboard.html` lines ~2225–2226. Super admin flag is explicitly NOT checked for this path.
- Backend: `has_coaching_access` column on `users` table. Only `ruanvlog@lorenco.co.za` has this set to `true`.
- Sean webapp: `CORE_SUPER_USERS` in `sean-webapp/lib/auth.ts` — only Ruan has `hasCoachingAccess: true`.

---

### RULE F3 — ADDING A NEW SUPER USER

When a new super user is added to the ecosystem, the following must always be true after creation:

| Field | Required value |
|---|---|
| `users.is_super_admin` | `true` |
| `users.role` | `super_admin` |
| `users.has_coaching_access` | `false` (unless explicitly Ruan) |
| `users.is_active` | `true` |
| `user_company_access.role` | `super_admin` |
| `user_company_access.company_id` | The super profile, company 1 "Lorenco Ecosystem" (formerly The Infinite Legacy) — plus Lorenco Accounting Services (company 38) |
| `sean-webapp/lib/auth.ts` `CORE_SUPER_USERS` | Add with `hasCoachingAccess: false` |
| `backend/config/seed.js` `seedAdditionalUsers` | Add for DB-reset resilience |

Claude must apply all of the above whenever a new super user is requested. Missing any one step leaves the user partially provisioned.

---

### RULE F4 — CODE REVIEW GATE

Any code change that touches app visibility, access control, or permission logic must be checked against these questions before commit:

- [ ] Do all super users still see every app unrestricted (except coaching)?
- [ ] Is coaching still completely invisible to all non-Ruan users?
- [ ] Does the coaching gate still use `hasCoachingAccess` DB flag only — not role, not `isSuperAdmin`?
- [ ] Does adding a new app to `APP_DEFS` automatically make it visible to super users without extra config?

If any answer is no, the change must be corrected before it ships.

---

## 11. PART G — CHECKOUT CHARLIE DEPLOYMENT TIMING

> **This section is permanent and non-negotiable.**
> Root-caused and hard-won on 2026-07-31 — two separate live production incidents in one day, both caused by pushing backend changes to Checkout Charlie (POS) while cashiers were actively using the till mid-trading-day.

---

### RULE G1 — NEVER PUSH TO CHECKOUT CHARLIE DURING TRADING HOURS

Any commit touching `accounting-ecosystem/backend/modules/pos/**` or `accounting-ecosystem/frontend-pos/**` must not be pushed to `origin/main` while the store is actively trading. Zeabur deploys from `main` automatically — a push during trading hours goes live in front of a cashier mid-sale, with a real customer standing at the till.

Before pushing any Checkout Charlie change, Claude must explicitly confirm with the user whether the till is currently in active use. If the answer is "yes," it's during normal trading hours, or it's simply unconfirmed, the push must be held — even if the change is fully syntax-checked, linted, and believed correct. Static checking (`node -c`, ESLint) proves the absence of certain classes of bugs; it does not prove runtime correctness, and both 2026-07-31 incidents passed every static check available at the time.

**What happened (why this rule exists):**

- Incident 1: a variable rename (`subtotal` → `grossSubtotal`) left one dangling reference in the checkout success response. The bug only threw AFTER the sale had already been committed to the database — every "Complete Sale" click during the affected window appeared to fail, so the cashier repeatedly retried, creating real duplicate sales and (potentially) duplicate card charges.
- Incident 2 (same day): a second, unrelated rename (`discount_percent` → `manualDiscountPercent`) left three dangling references in the same file. This one threw BEFORE the sale was written, so no duplicates were created — but checkout was completely broken for every sale, not just discounted ones, for the length of the affected window.

Both bugs were the exact class of mistake Rule G2's linting now catches automatically — but linting alone would not have prevented the live customer-facing impact if either push had still landed during trading hours before anyone tested it. Timing discipline and static checking are both required; neither substitutes for the other.

---

### RULE G2 — LINT BEFORE EVERY BACKEND PUSH

`accounting-ecosystem/backend/` has an ESLint config (`.eslintrc.json` + `.eslintignore`) scoped deliberately narrow: `no-undef` (error) and `no-unused-vars` (warning) only — not the full `eslint:recommended` set, which surfaces thousands of pre-existing, unrelated issues across a codebase that had never been linted before this rule was added. This is the exact, minimal safety net for the class of bug that caused both incidents above: a variable renamed in one place but still referenced under its old name elsewhere in the same scope.

Before pushing any change to a `.js` file under `accounting-ecosystem/backend/`, run:

```bash
cd accounting-ecosystem/backend && npm run lint
```

Any `no-undef` error must be fixed before pushing — it means the code will throw a `ReferenceError` at runtime, guaranteed, the first time that line executes. `node -c` (syntax-only) is not a substitute — both incidents above passed `node -c` cleanly.

---

### RULE G3 — WHEN AN URGENT FIX IS ALREADY LIVE-BROKEN

If Checkout Charlie is already broken in production RIGHT NOW (an active incident, not a planned deploy), Rule G1's "wait for downtime" does not apply — the till is already unusable, so a fix cannot make things worse by shipping immediately. Fix, lint (Rule G2), syntax-check, and push without waiting, exactly as both incidents above were handled. Rule G1 governs planned/routine deploys of new work; it does not mean waiting out a live outage.

---

## 12. PART H — DESIGNATED TEST/SANDBOX COMPANY

> **This section is permanent and non-negotiable.**
> Established 2026-08-01, after discovering that The Infinite Legacy's own live company record (id 1) had no dedicated, isolated place to test new features — meaning any ad-hoc testing risked touching real payroll/POS data.

---

### RULE H1 — "Infinite Legacy — TEST" IS THE ONLY PLACE TO TEST

A dedicated, permanent sandbox company exists for testing any app or feature across the ecosystem:

| Field | Value |
|---|---|
| Company name | `Infinite Legacy — TEST` |
| Managed under (eco_client `company_id`) | The super profile "Lorenco Ecosystem" (company id 1, formerly The Infinite Legacy) |
| Client's own isolated data silo (`client_company_id`) | company id 51 |
| `eco_clients.id` | 44 |
| `client_code` | `CLT-5F5E41CC` |

This company is a fully isolated `companies` row — its own data silo, completely separate from The Infinite Legacy's real company record (id 1), which carries genuine live payroll and POS activity and must never be used for testing.

**Whenever any app or feature is tested — POS, Payroll, Accounting, Storehouse, Practice, Sean, or any future app — the test must happen inside this company's data.** Never test in a real client's data, and never test directly in The Infinite Legacy's own live company record (id 1).

**Second sandbox (added 2026-12-01, Ruan):** for tests that need TWO companies (Insights groups / consolidation, inter-company links, anything cross-company), a second permanent sandbox exists. It follows every rule in this Part exactly like company 51:

| Field | Value |
|---|---|
| Company name | `Infinite Legacy — TEST 2` |
| Managed under (eco_client `company_id`) | company 1 (super profile) |
| Client's own data silo (`client_company_id`) | company id **61** |
| `eco_clients.id` | 64 |
| `client_code` | `CLT-8C6F8164` |
| Billing | `billing_excluded = true` |

Provisioned by `accounting-ecosystem/backend/scripts/provision_sandbox_test2.js` (same apps/addons as 51, Leo default SA chart of accounts). Cross-company tests use **51 + 61 only** — never a real company as the second party. Read-only checks against real companies (e.g. an in-memory consolidation that saves nothing) need Ruan's explicit OK each time.

---

### RULE H2 — ALL APPS AND ADDONS DEFAULT ON, INCLUDING FUTURE ONES

This company's `apps` (`pos`, `payroll`, `accounting`, `inventory`, `practice`) and `addons` (`serial_tracking`, `sean`, `sean_accounting`) are all enabled by default.

**Whenever a new app or addon is added to the ecosystem in the future, Claude must also enable it on this test company by default** (both in `eco_clients.apps`/`addons` and the mirrored `companies.modules_enabled` for client_company_id 51 **and 61**), so both sandboxes always have full platform coverage for testing.

---

### RULE H3 — NORMAL RULES AND GOVERNANCE STILL APPLY — TESTING IS NOT AN EXEMPTION

Being "just test data" does not suspend any other rule in this file. In particular:

- **Sean AI governance (Part B) applies in full here.** If Sean learns something from activity in this test company (e.g. an IRP5 code mapping, an allocation pattern), that learning event must still go through the same controlled capture → proposal → approval → propagation flow as learning from any real client. Sean must not auto-propagate anything globally just because the source was the test company — Rule B2 (explicit authorization for global changes) and Rule B9 (no auto-overwrite of intentional differences) apply exactly as they do everywhere else.
- Required-field validation, permission logic, browser-storage prohibition (Part D), and all other engineering standards in this file apply to code paths exercised via this company exactly as they apply to real companies — a bug is a bug regardless of which company's data revealed it.
- The only thing that changes for this company is that its data carries no real business/compliance consequence, so it is safe to create, break, and delete data here freely. It is not a loophole for skipping any process rule.

---

## 13. PART I — LORENCO COMPANY STRUCTURE (PERMANENT — 2026-11-20)

| Company | ID | Role |
|---|---|---|
| Lorenco Ecosystem (formerly "The Infinite Legacy") | 1 | The super users' profile only. Super admins land here. Holds the TEST company (51). No ordinary staff are ever added here. |
| Lorenco Accounting Services (Pty) Ltd | 38 | Ruan's accounting practice — holds Lorenco's clients (eco_clients.company_id = 38), runs Firmflow, own profile (self eco_client row). |
| Lorenco Ecosystum (Pty) Ltd | 40 | A client of Lorenco Accounting; Eco billing invoices are issued from here (ECO_BILLING_COMPANY_ID). |

- **Recognise these companies by ID, never by name** — `backend/shared/utils/ecoCompanies.js` (SUPER_COMPANY_ID = 1,
  LORENCO_PRACTICE_ID = 38), mirrored in the frontend as ECO_SUPER_COMPANY_ID / STOCKTON_MANAGER_IDS. Never add a
  `company_name === '…'` check again.
- Stockton (inventory) is only for Lorenco's own clients: companies managed by 1 or 38.
- Eco billing: clients of 1 or 38 are billed directly; clients of another practice are billed to that practice.
- Client groups (e.g. Turkstra / Pennygrow) are users with access to several companies — independent of who manages them.
- Bots linked to Lorenco Accounting get a restricted role there plus explicit user_client_access rows, so the
  practice link never opens every client to a bot.
- **Access to a client through a practice = invitation (2026-11-26, Ruan).** The practice OWNER (business_owner) and
  super users see all the practice's clients; every other practice member (people and bots) only the clients they are
  invited to (`user_client_access`). No invitation = no access ("empty = all" is gone). One rule for select-company,
  sso-launch, the session check in `middleware/auth.js` and the client list: `backend/shared/services/clientAccess.js`.
  The owner invites staff on the ECO Hub (Users → client access); changes apply at once.
- **Firmflow-only clients (2026-11-26).** A client added in Firmflow gets an identity record in eco_clients but no company of
  its own (`client_company_id` null) and does not show in the ECO Hub. "Activate on the ecosystem" in Firmflow
  (POST /api/practice/clients/:id/activate-ecosystem) gives it its own company; apps are then switched on in the ECO Hub.

---

## 14. PART J — SELLABLE-FIRST ROLLOUT VERDICT (PERMANENT — 2026-12-01)

> Set by Ruan on 2026-12-01. Applies to every app, every phase report, every future app.

### RULE J1 — EVERY APP REPORT ENDS WITH "GEREED VIR KLIËNTE?"

Every report on an app (phase report, audit, evaluation) must end with a plain verdict:

- **Ja / Nee / Amper**: can this be rolled out to paying clients now?
- The **shortest list of blockers** that stand between the app and sellable.

### RULE J2 — THE BAR IS SELLABLE, NOT BEST-IN-MARKET

"Sellable" = a client would pay for it **and** it works reliably for them. It does not have to be the best product in the
market. Build so each app reaches sellable **as fast as possible**.

Priority order when choosing what to build next:

1. Blockers to sellable: reliability, data correctness, onboarding (can a new client get started alone?), pricing/billing
   hooks, help text/support.
2. Everything else (nice-to-haves, polish, competitive extras) goes to the app's TODO list.

### RULE J3 — SPEED NEVER OVERRIDES THE OTHER RULES

Sellable-first is never a reason to skip data integrity, Part A audits, Part D (no browser storage), the Paytime lock
(Part E), testing in company 51 (Part H) or any other rule in this file. An app that loses or miscalculates data is by
definition **not** sellable.

---

## RELATED DOCUMENTS

| Document | Purpose |
|---|---|
| `docs/ecosystem-architecture.md` | Master architecture: apps, backend, auth, data flows |
| `WORKING_FEATURES_REGISTRY.md` | Registry of confirmed working features — do not regress these |
| `BROWSER_COMPATIBILITY_AUDIT_2026.md` | Cross-browser audit results and fix plan |
| `docs/DATA_PERSISTENCE_POLICY.md` | Browser storage prohibition policy (absolute, no exceptions) |
| `PAYTIME_STABILITY_LOCK.md` | Full payroll stability lock governance — protected files, regression tests, release process |
| `DEV_PROTOCOL.md` | Daily developer change-control protocol — checklists, impact notes, emergency playbook |
| `accounting-ecosystem/paytime.protected.json` | Machine-readable protected module manifest — required tests per file, forbidden patterns, deployment gates |
| `SESSION_HANDOFF_*.md` | Per-session change records and handoff notes |

---

*This file is the single source of truth for how Claude must operate in this repository.
All rules here are permanent operating standards. No session may override them without updating this file first.*
