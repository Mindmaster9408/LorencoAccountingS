/**
 * ============================================================================
 * Restricted roles — hard server-side allow-list
 * ============================================================================
 * 'owner_viewer' (Insights Phase 2, 2026-12-01, Ruan): a READ-ONLY business
 * owner who may only see Insights (dashboard + published report packs) and
 * comment on packs.
 *
 * Why an allow-list and not just "not in any permission array": many existing
 * GET routes only check that the caller is logged in to the company (they
 * trust apps_access / the role level). An owner_viewer must never reach
 * payroll, ledger or till data through one of those. So the token itself is
 * limited here, in ONE place, before any route runs:
 *   middleware/auth.js authenticateToken → isRequestAllowedForRole()
 *   shared/routes/auth.js sso-launch     → isAppAllowedForRole()
 * The role inside a token is re-checked against the membership on every request
 * (middleware/auth.js _finishSession), so a demoted user cannot keep an old,
 * wider token.
 *
 * Adding an endpoint for owner_viewer = add it to OWNER_VIEWER_ROUTES below
 * and to tests/insights-packs.test.js. Default is DENY.
 * ============================================================================
 */

const OWNER_VIEWER = 'owner_viewer';

const OWNER_VIEWER_APPS = ['insights'];

// prefix: the path itself and anything below it; exact: only that path.
const OWNER_VIEWER_ROUTES = [
  { prefix: '/api/insights' },                                   // the app itself (its own checks apply)
  { exact: '/api/auth/me', methods: ['GET'] },
  { exact: '/api/auth/companies', methods: ['GET'] },             // company switcher on the Eco dashboard
  { exact: '/api/auth/select-company', methods: ['POST'] },
  { exact: '/api/auth/sso-launch', methods: ['POST'] },           // sso-launch itself only allows OWNER_VIEWER_APPS
  { exact: '/api/auth/logout', methods: ['POST'] },
  { prefix: '/api/auth/2fa' },                                    // own two-factor settings
  { exact: '/api/users/me', methods: ['GET', 'PUT'] },           // own profile + password
  { prefix: '/api/help' },                                        // help articles
];

function isRestrictedRole(role) {
  return role === OWNER_VIEWER;
}

/** Path without query string, lower-cased (Express routing is case-insensitive), no trailing slash. */
function normalisePath(url) {
  let p = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  while (p.includes('//')) p = p.replace('//', '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * @returns {boolean} true when the request may proceed. Roles other than the
 * restricted ones are never affected.
 */
function isRequestAllowedForRole(role, method, url) {
  if (!isRestrictedRole(role)) return true;
  const path = normalisePath(url);
  const m = String(method || 'GET').toUpperCase();
  return OWNER_VIEWER_ROUTES.some(r => {
    const hit = r.exact ? path === r.exact : (path === r.prefix || path.startsWith(r.prefix + '/'));
    if (!hit) return false;
    return !r.methods || r.methods.includes(m) || (m === 'HEAD' && r.methods.includes('GET')) || m === 'OPTIONS';
  });
}

function isAppAllowedForRole(role, app) {
  if (!isRestrictedRole(role)) return true;
  return OWNER_VIEWER_APPS.includes(app);
}

module.exports = {
  OWNER_VIEWER,
  OWNER_VIEWER_APPS,
  isRestrictedRole,
  isRequestAllowedForRole,
  isAppAllowedForRole,
  _internal: { normalisePath, OWNER_VIEWER_ROUTES },
};
