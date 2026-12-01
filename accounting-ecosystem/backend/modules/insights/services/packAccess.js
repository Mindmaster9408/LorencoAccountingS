/**
 * Insights — who may read, build and comment (Phase 2, 2026-12-01; budgets Phase 3)
 *
 * owner_viewer (read-only business owner, Ruan 2026-12-01):
 *   * sees the same Insights dashboard sections as a business owner — finance,
 *     till sales, payroll totals, HR attention and fleet — EXCEPT HR
 *     disciplinary records;
 *   * reads published report packs and comments on them; never builds them.
 * forReading() is ONLY used to build read-only Insights views. It must never be
 * passed to code that writes.
 *
 * Packs are built by the accountant / practice (Ruan): INSIGHTS_PACKS.MANAGE,
 * plus a practice owner who reaches a client through the practice (role
 * business_owner with req.companyAccess.via_practice_id). A client's own
 * business_owner reads only.
 */

const { hasPermission } = require('../../../config/permissions');
const { OWNER_VIEWER } = require('../../../shared/services/restrictedRoles');

function readRole(role) {
  return role === OWNER_VIEWER ? 'business_owner' : role;
}

function forReading(user) {
  if (!user || user.role !== OWNER_VIEWER) return user;
  return { ...user, role: 'business_owner', ownerViewer: true };
}

function canViewPacks(req) {
  return !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'INSIGHTS_PACKS', 'VIEW');
}

function canCommentPacks(req) {
  return !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'INSIGHTS_PACKS', 'COMMENT');
}

function canManagePacks(req) {
  if (req.user?.isSuperAdmin) return true;
  const role = req.user?.role;
  if (hasPermission(role, 'INSIGHTS_PACKS', 'MANAGE')) return true;
  return role === 'business_owner' && !!req.companyAccess?.via_practice_id;
}

/**
 * Budgets (Phase 3, Ruan 2026-12-01): seeing a budget follows GL_REPORTS.VIEW
 * (owner_viewer reads like a business owner); capturing = INSIGHTS_BUDGETS.MANAGE
 * on the REAL role, so owner_viewer can never write.
 */
function canViewBudgets(req) {
  return !!req.user?.isSuperAdmin || hasPermission(readRole(req.user?.role), 'GL_REPORTS', 'VIEW');
}

function canManageBudgets(req) {
  return !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'INSIGHTS_BUDGETS', 'MANAGE');
}

/** KPI targets (Phase 3b): viewing the settings follows GL_REPORTS.VIEW; changing = INSIGHTS_TARGETS.MANAGE on the real role. */
function canManageTargets(req) {
  return !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'INSIGHTS_TARGETS', 'MANAGE');
}

/** Forecast (Phase 5): viewing follows GL_REPORTS.VIEW; own lines, scenarios + low-cash settings = INSIGHTS_FORECAST.MANAGE on the real role. */
function canManageForecast(req) {
  return !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'INSIGHTS_FORECAST', 'MANAGE');
}

module.exports = { readRole, forReading, canViewPacks, canCommentPacks, canManagePacks, canViewBudgets, canManageBudgets, canManageTargets, canManageForecast };
