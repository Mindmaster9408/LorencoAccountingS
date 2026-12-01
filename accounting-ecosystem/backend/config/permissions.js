/**
 * ============================================================================
 * Role-Based Access Control (RBAC) - Unified Ecosystem
 * ============================================================================
 * Merged permissions from POS and Payroll systems.
 *
 * Role Hierarchy:
 *   super_admin (100)      — Platform-wide access
 *   business_owner (95)    — Full company access
 *   practice_manager (95)  — Business Owner equivalent (accounting practice context)
 *   administrator (95)     — Business Owner equivalent (general admin context)
 *   accountant (90)        — Finance + payroll access
 *   corporate_admin/finance/ops (90) — Corporate-tier, multi-store oversight
 *   regional_manager (88)  — Multi-district oversight, near-corporate access
 *   district_manager (85)  — Multi-store oversight, near-corporate access
 *   store_manager (70)     — Store-level POS management
 *   payroll_admin (70)     — Payroll management
 *   regional_analyst (60)  — Regional reporting/support, not full management
 *   assistant_manager (50) — Limited management
 *   district_trainer (55)  — District training/support, not full management
 *   cashier (20)           — POS terminal only
 *   receiving_clerk (25)   — Full PO lifecycle + till, no Reports/Dashboard
 *   trainee (5)            — Supervised access
 *
 * regional_manager/district_manager/corporate_finance/corporate_ops were
 * already offered as selectable roles in the frontend user-creation dropdowns
 * (frontend-pos/index.html) and already listed in pin.js's PIN_ELIGIBLE_ROLES,
 * but were never added here — hasPermission() defaults to deny for any role
 * not present in a permission array, so every user assigned one of these
 * roles had effectively zero POS access until this entry was added (2026-07-24).
 * ============================================================================
 */

const ROLE_LEVELS = {
  super_admin: 100,
  business_owner: 95,
  practice_manager: 95,
  administrator: 95,
  accountant: 90,
  corporate_admin: 90,
  corporate_finance: 90,
  corporate_ops: 90,
  regional_manager: 88,
  district_manager: 85,
  store_manager: 70,
  payroll_admin: 70,
  regional_analyst: 60,
  leave_admin: 50,       // Leave-only Paytime access — no payroll/salary visibility
  assistant_manager: 50,
  district_trainer: 55,
  shift_supervisor: 40,
  senior_cashier: 30,
  cashier: 20,
  // Deliberately NOT in SUPERVISOR_ROLES/MANAGEMENT_ROLES/ALL_ROLES below —
  // originally a narrow-purpose role (2026-08-03) for staff who receive/
  // book-in Purchase Order deliveries only; widened 2026-08-06 to the full
  // PO lifecycle (create/approve/dispatch/receive/close) plus basic till
  // work, after live training turned up she couldn't accept an order with
  // the receive-only version. Still must never see Reports, the Dashboard,
  // or any sales/revenue figures — that's the one constraint that has NOT
  // changed, so this role still stays out of SUPERVISOR_ROLES itself.
  // Granted only the specific permissions it needs, explicitly, in the
  // PERMISSIONS block below.
  receiving_clerk: 25,
  // READ-ONLY business owner (Insights Phase 2, 2026-12-01, Ruan). Sees the
  // Insights dashboard and published report packs and may comment — nothing
  // else. Deliberately in NO role group below and in no permission array except
  // INSIGHTS_PACKS. A hard server-side allow-list (shared/services/restrictedRoles.js,
  // called from middleware/auth.js authenticateToken) blocks every other API.
  owner_viewer: 10,
  trainee: 5,
  // Legacy mappings
  admin: 70,
};

const MANAGEMENT_ROLES = ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'corporate_admin', 'corporate_finance', 'corporate_ops', 'regional_manager', 'district_manager', 'store_manager', 'payroll_admin', 'admin'];
const SUPERVISOR_ROLES = [...MANAGEMENT_ROLES, 'leave_admin', 'regional_analyst', 'district_trainer', 'assistant_manager', 'shift_supervisor'];
const ALL_ROLES = [...SUPERVISOR_ROLES, 'senior_cashier', 'cashier', 'trainee'];

// Margin/tax-sensitive reports (VAT, Gross Profit, Forensic Audit, Sales
// Audit Trail) — narrower than MANAGEMENT_ROLES. store_manager keeps every
// other management right (REFUND, ADJUST, PO_APPROVE, EXPORT, etc.) but not
// these specific reports — found live 2026-07-31, Ruan's call that margin/
// ownership-tier data shouldn't be visible at store level. Derived from
// MANAGEMENT_ROLES (not hand-written) so it can never drift the way
// frontend-pos/index.html's role-mirror lists already had to be corrected.
const REPORTS_FINANCIAL_ROLES = MANAGEMENT_ROLES.filter(r => r !== 'store_manager');

const PERMISSIONS = {
  // ===== SHARED =====
  COMPANIES: {
    VIEW: MANAGEMENT_ROLES,
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
    EDIT: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
    DELETE: ['super_admin'],
  },
  USERS: {
    VIEW: MANAGEMENT_ROLES,
    CREATE: MANAGEMENT_ROLES,
    EDIT: MANAGEMENT_ROLES,
    DELETE: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
  },
  EMPLOYEES: {
    VIEW: MANAGEMENT_ROLES,
    CREATE: MANAGEMENT_ROLES,
    EDIT: MANAGEMENT_ROLES,
    DELETE: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
  },
  AUDIT: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    EXPORT: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
  },

  // ===== POS MODULE =====
  PRODUCTS: {
    // +receiving_clerk: needed so the base product list loads at login
    // (used by the Till screen for every role); she has no Till/Sales access.
    VIEW: [...ALL_ROLES, 'receiving_clerk'],
    CREATE: MANAGEMENT_ROLES,
    EDIT: MANAGEMENT_ROLES,
    DELETE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'store_manager'],
    PRICE_CHANGE: MANAGEMENT_ROLES,
  },
  SALES: {
    // +receiving_clerk (2026-08-06): can now help out at the till on request —
    // base ring-up rights only, not VOID/REFUND/DISCOUNT (supervisor-tier).
    VIEW: [...ALL_ROLES, 'receiving_clerk'],
    CREATE: [...ALL_ROLES.filter(r => r !== 'trainee'), 'receiving_clerk'],
    VOID: SUPERVISOR_ROLES,
    REFUND: MANAGEMENT_ROLES,
    DISCOUNT: SUPERVISOR_ROLES,
  },
  CUSTOMERS: {
    VIEW: ALL_ROLES,
    CREATE: SUPERVISOR_ROLES,
    EDIT: SUPERVISOR_ROLES,
    DELETE: MANAGEMENT_ROLES,
    // Setting/changing a customer's standard discount percentage is
    // margin-affecting — deliberately a stricter gate than general
    // CUSTOMERS.EDIT (which includes shift supervisors).
    MANAGE_DISCOUNT: MANAGEMENT_ROLES,
  },
  // ===== STOREHOUSE / INVENTORY MODULE (Codebox 11) =====
  // Each permission maps to the ecosystem roles allowed to perform that action.
  // Role hierarchy: super_admin(100) > business_owner/practice_manager/administrator(95) >
  //   accountant/corporate_admin(90) > store_manager/payroll_admin(70) >
  //   assistant_manager(50) > shift_supervisor(40) > ...
  INVENTORY: {
    // Basic read access — items, stock levels, movement history
    // +receiving_clerk: needs the Stock tab (quantities/value) to work
    // Purchase Order receiving; does NOT grant Reports/Dashboard (separate
    // REPORTS.VIEW permission, deliberately not extended to this role).
    VIEW:              [...SUPERVISOR_ROLES, 'receiving_clerk'],

    // Receive stock (quick receive, PO receive)
    RECEIVE:           [...MANAGEMENT_ROLES, 'assistant_manager', 'shift_supervisor'],

    // Manual stock adjustments — high-risk, restricted to management
    ADJUST:            MANAGEMENT_ROLES,

    // Create/edit/deactivate items, warehouses, suppliers, UOM config
    CONFIGURE:         MANAGEMENT_ROLES,

    // Purchase order lifecycle
    PO_CREATE:         [...MANAGEMENT_ROLES, 'assistant_manager'],
    PO_APPROVE:        MANAGEMENT_ROLES,

    // Work order lifecycle — create/update/release/start/pause/resume
    WO_MANAGE:         [...MANAGEMENT_ROLES, 'assistant_manager'],
    // WO complete + close finalize cost — restricted to management
    WO_COMPLETE:       MANAGEMENT_ROLES,
    WO_CLOSE:          MANAGEMENT_ROLES,

    // Stock counts — conduct = create/record/submit, approve = approve/reject/apply
    COUNT_CONDUCT:     SUPERVISOR_ROLES,
    COUNT_APPROVE:     MANAGEMENT_ROLES,

    // Costing and valuation visibility — restricted to management
    COST_VIEW:         MANAGEMENT_ROLES,

    // Reports — operational reports for supervisors, cost reports gated by COST_VIEW
    REPORTS_VIEW:      SUPERVISOR_ROLES,

    // Warehouse transfers
    TRANSFER:          MANAGEMENT_ROLES,     // approve/receive transfers
    TRANSFER_CREATE:   [...MANAGEMENT_ROLES, 'assistant_manager'],  // create transfers

    // Sales orders and fulfillment
    SO_MANAGE:         [...MANAGEMENT_ROLES, 'assistant_manager'],

    // Production — issue materials, manage batches
    PRODUCTION_MANAGE: [...MANAGEMENT_ROLES, 'assistant_manager'],
  },
  // ===== INTER-STORE TRANSFERS (Codebox 85) =====
  // Deliberately a separate namespace from INVENTORY.TRANSFER/TRANSFER_CREATE
  // above, which gate the older, unrelated intra-store zone-movement feature
  // (floor/backroom/wastage/spoilage — pos_stock_transfers). Reusing those
  // here would silently couple two different features' access control the
  // moment either one's role list is ever adjusted for its own reasons.
  TRANSFERS: {
    CREATE:           SUPERVISOR_ROLES,     // prepare a transfer, count items for dispatch
    DISPATCH:         SUPERVISOR_ROLES,     // lock counted items and send
    RECEIVE:          SUPERVISOR_ROLES,     // independently count and confirm received stock
    APPROVE:          MANAGEMENT_ROLES,     // higher-level sign-off where required
    // Stricter than CREATE/DISPATCH by design — the ticket's rule that a user
    // should not normally both dispatch and resolve their own discrepancy is
    // enforced by this being a management-only tier above supervisor.
    RESOLVE_VARIANCE: MANAGEMENT_ROLES,
    VIEW_REPORTS:     SUPERVISOR_ROLES,
  },
  // ===== PURCHASE ORDER + DELIVERY FULFILMENT ENGINE (Codebox 87) =====
  // Deliberately a separate namespace from INVENTORY.PO_CREATE/PO_APPROVE
  // above, which reserve that action pair for the future standalone
  // Storehouse/Inventory module (Codebox 11) — an unrelated, unbuilt
  // feature. Coupling the two the moment either role list changes for its
  // own reasons would be a silent cross-feature regression, the same
  // reasoning documented for TRANSFERS vs INVENTORY.TRANSFER above.
  PURCHASE_ORDERS: {
    // +receiving_clerk (2026-08-06, widened from receive-only): now handles
    // the full PO lifecycle end to end — Ruan's call after training turned
    // up that she needed to accept an order and couldn't. Still excluded
    // from SUPERVISOR_ROLES itself, so REPORTS/Dashboard stay closed.
    CREATE:  [...SUPERVISOR_ROLES, 'receiving_clerk'],   // customer side: draft + submit a PO
    APPROVE: [...MANAGEMENT_ROLES, 'receiving_clerk'],   // supplier side: accept/reject; customer side: cancel after acceptance
    DISPATCH: [...SUPERVISOR_ROLES, 'receiving_clerk'],  // supplier side: dispatch a delivery against an accepted PO
    RECEIVE:  [...SUPERVISOR_ROLES, 'receiving_clerk'],  // customer side: receive a delivery, including partial deliveries
    CLOSE:    [...MANAGEMENT_ROLES, 'receiving_clerk'],  // force-close a PO short of full quantity (accept partial as final)
    VIEW:     [...SUPERVISOR_ROLES, 'receiving_clerk'],
  },
  TILLS: {
    // +receiving_clerk: can open/close a till and record payouts when
    // helping out at the till (2026-08-06) — not TILLS.MANAGE (reconciliation
    // oversight), which stays management-only.
    VIEW: [...ALL_ROLES, 'receiving_clerk'],
    OPEN: [...ALL_ROLES.filter(r => r !== 'trainee'), 'receiving_clerk'],
    CLOSE: [...ALL_ROLES.filter(r => r !== 'trainee'), 'receiving_clerk'],
    PAID_OUT: [...ALL_ROLES.filter(r => r !== 'trainee'), 'receiving_clerk'], // recording cash removed from the drawer mid-shift — same trust level as closing a till
    MANAGE: MANAGEMENT_ROLES,
  },
  REPORTS: {
    VIEW: SUPERVISOR_ROLES,
    VIEW_FINANCIAL: REPORTS_FINANCIAL_ROLES,
    EXPORT: MANAGEMENT_ROLES,
  },
  SETTINGS: {
    // +receiving_clerk: read-only — needs company stock policy (e.g.
    // allow-negative-stock) to receive deliveries correctly.
    VIEW: [...ALL_ROLES, 'receiving_clerk'],
    EDIT: MANAGEMENT_ROLES,
  },

  // ===== ACCOUNTING MODULE =====
  ACCOUNTS: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    EDIT: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    DELETE: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
  },
  JOURNALS: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    POST: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    REVERSE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  BANK: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    ALLOCATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    RECONCILE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  GL_REPORTS: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    EXPORT: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
    CLOSE_PERIOD: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },

  // ===== PAYROLL MODULE =====
  PAYROLL: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    APPROVE: ['super_admin', 'business_owner', 'practice_manager', 'administrator'],
    PROCESS: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  PAYSLIPS: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    GENERATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin'],
    // UNLOCK: who may authorize manager-unlock of a finalized payslip.
    // Accountants included because they routinely perform corrections under business owner delegation.
    UNLOCK: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  ATTENDANCE: {
    VIEW: SUPERVISOR_ROLES,
    RECORD: ALL_ROLES.filter(r => r !== 'trainee'),
    EDIT: MANAGEMENT_ROLES,
  },
  // Leave management — accessible to leave_admin (cannot access PAYROLL.VIEW)
  LEAVE: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin', 'leave_admin'],
    CREATE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin', 'leave_admin'],
    APPROVE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'payroll_admin', 'leave_admin'],
  },
  // Insights report packs (Phase 2, 2026-12-01). MANAGE = build/publish/withdraw.
  // Ruan: only the accountant/practice builds packs. business_owner is NOT in
  // MANAGE: a client's own owner only reads. A practice owner reaching a client
  // through the practice also has role business_owner — modules/insights/services/
  // packAccess.js allows that case explicitly (req.companyAccess.via_practice_id).
  INSIGHTS_PACKS: {
    VIEW: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'owner_viewer'],
    COMMENT: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant', 'owner_viewer'],
    MANAGE: ['super_admin', 'practice_manager', 'administrator', 'accountant'],
  },
  // Insights Phase 3 budgets (2026-12-01, Ruan): accountant/practice AND the
  // client's own business owner capture budgets. Seeing a budget follows
  // GL_REPORTS.VIEW (it sits next to the P&L figures); owner_viewer reads only.
  INSIGHTS_BUDGETS: {
    MANAGE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  // Insights Phase 3b KPI targets + alert settings (2026-12-01, Ruan): same
  // people as budgets. Seeing KPIs follows the dashboard sections they use.
  INSIGHTS_TARGETS: {
    MANAGE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
  // Insights Phase 5 forecast lines, scenarios + low-cash e-mail settings
  // (2026-12-01, Ruan): same people as budgets. Seeing the forecast follows
  // GL_REPORTS.VIEW; owner_viewer reads only.
  INSIGHTS_FORECAST: {
    MANAGE: ['super_admin', 'business_owner', 'practice_manager', 'administrator', 'accountant'],
  },
};

/**
 * Check if a role has a specific permission
 * @param {string} role
 * @param {string} category - e.g. 'PRODUCTS'
 * @param {string} action - e.g. 'CREATE'
 * @returns {boolean}
 */
function hasPermission(role, category, action) {
  if (!PERMISSIONS[category] || !PERMISSIONS[category][action]) return false;
  return PERMISSIONS[category][action].includes(role);
}

/**
 * Check if roleA can manage roleB.
 * Rules:
 *   - super_admin can manage any role including other super_admins.
 *   - owner-equivalent (business_owner / practice_manager / administrator)
 *     can assign any role up to and including their own level (95), which
 *     allows them to create/promote other owner-equivalent users.
 *     They cannot assign super_admin (platform-only role).
 *   - All other roles can only manage roles strictly below their own level.
 */
const OWNER_VIEWER_GRANTORS = ['business_owner', 'practice_manager', 'administrator', 'accountant'];

function canManageRole(managerRole, targetRole) {
  if (managerRole === 'super_admin') return true;
  if (targetRole === 'super_admin') return false; // only super_admin can assign super_admin
  // owner_viewer sees the company's financials in Insights. Only roles that may see
  // them themselves may hand that out — otherwise e.g. a store manager could create
  // an owner_viewer login and read the P&L through it.
  if (targetRole === 'owner_viewer') return OWNER_VIEWER_GRANTORS.includes(managerRole);
  const managerLevel = ROLE_LEVELS[managerRole] || 0;
  const targetLevel  = ROLE_LEVELS[targetRole]  || 0;
  if (isOwnerEquivalent(managerRole)) return targetLevel <= managerLevel;
  return managerLevel > targetLevel;
}

/**
 * Get all available roles
 */
function getAllRoles() {
  return Object.entries(ROLE_LEVELS)
    .filter(([role]) => role !== 'admin') // exclude legacy alias
    .map(([role, level]) => ({ role, level }))
    .sort((a, b) => b.level - a.level);
}

/**
 * Check if a role is Business Owner equivalent (level 95).
 * Prefer this over scattered role-string comparisons.
 */
function isOwnerEquivalent(role) {
  return ['business_owner', 'practice_manager', 'administrator'].includes(role);
}

/**
 * Get permissions summary for a role
 */
function getRolePermissions(role) {
  const perms = {};
  for (const [category, actions] of Object.entries(PERMISSIONS)) {
    perms[category] = {};
    for (const [action, roles] of Object.entries(actions)) {
      perms[category][action] = roles.includes(role);
    }
  }
  return perms;
}

module.exports = {
  ROLE_LEVELS,
  PERMISSIONS,
  MANAGEMENT_ROLES,
  SUPERVISOR_ROLES,
  ALL_ROLES,
  hasPermission,
  canManageRole,
  isOwnerEquivalent,
  getAllRoles,
  getRolePermissions,
};
