/**
 * ============================================================================
 * Leo user access levels — Leo-only restriction on top of the ECO role
 * ============================================================================
 * 2026-12-10, Ruan: a client's staff must work in Ledger Leo on customers and
 * suppliers ONLY (capture + post), while Lorenco stays the accountant and their
 * ECO role (till / PO work in Charlie) stays exactly as it is.
 *
 * Why not a new ECO role: a user has ONE role per company (user_company_access),
 * and that role also drives Charlie, Paytime etc. Changing it would cost them
 * their till access. So the restriction lives in Leo's own table
 * (accounting_user_access, migration 217) and is applied ONLY to /api/accounting.
 *
 * Enforcement, two layers (both server-side; the hidden menu is cosmetic):
 *   1. leoAccessGuard (mounted first in modules/accounting/index.js): a hard
 *      path allow-list. Anything not listed → 403. Default DENY — a new Leo
 *      route is closed to restricted users until it is added here on purpose.
 *   2. middleware/auth.js authenticate() maps the user to Leo role
 *      'arap_clerk', whose PERMISSIONS entries cover only AR/AP work. Voids,
 *      reversals and PO approval stay with the accountant.
 *
 * Super admins are never restricted. No row = unchanged Leo behaviour.
 * Adding an endpoint = add it to ROUTES below + tests/leo-user-access.test.js.
 * ============================================================================
 */

const LEVEL_CUSTOMERS_SUPPLIERS = 'customers_suppliers';
const VALID_LEVELS = [LEVEL_CUSTOMERS_SUPPLIERS];
const RESTRICTED_LEO_ROLE = 'arap_clerk';

const MOUNT = '/api/accounting';

// Paths are relative to /api/accounting. prefix: the path and everything below
// it; exact: only that path. methods omitted = all methods.
const ROUTES = [
  { exact: '/user-access/me', methods: ['GET'] },        // menu: "what may I see?"
  { exact: '/status', methods: ['GET'] },                 // module ping used by the ECO dashboard
  { prefix: '/company', methods: ['GET'] },               // company name + currency in the top bar
  { prefix: '/customer-invoices' },                       // invoices, receipts, customers, aging
  { prefix: '/customer-statements' },
  { prefix: '/quotes' },
  { prefix: '/credit-notes' },                            // customer credit notes
  { prefix: '/items' },                                   // products & services
  { prefix: '/pos/customers' },                           // customer list (pos-bridge customers)
  { prefix: '/suppliers' },                               // suppliers, POs, invoices, payments, aging, credit notes, OCR drafts
  { prefix: '/supplier-statements' },
  { exact: '/accounts', methods: ['GET'] },               // income/expense account picker on invoice lines
  { exact: '/bank/accounts', methods: ['GET'] },          // "paid into / paid from" picker on receipts + payments
  { prefix: '/vat-settings', methods: ['GET'] },          // VAT rate on supplier credit notes
];

/** Path relative to /api/accounting, lower-cased, no query, no trailing slash. */
function normalisePath(url) {
  let p = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  while (p.includes('//')) p = p.replace('//', '/');
  if (p.startsWith(MOUNT)) p = p.slice(MOUNT.length) || '/';
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  // A path that tries to climb out ("/suppliers/../journals") is never allowed.
  if (p.split('/').some(seg => seg === '..' || seg === '.')) return null;
  return p;
}

function isPathAllowed(level, method, url) {
  if (!level) return true;                       // not restricted
  if (level !== LEVEL_CUSTOMERS_SUPPLIERS) return false; // unknown level → deny
  const path = normalisePath(url);
  if (path === null) return false;
  const m = String(method || 'GET').toUpperCase();
  return ROUTES.some(r => {
    const hit = r.exact ? path === r.exact : (path === r.prefix || path.startsWith(r.prefix + '/'));
    if (!hit) return false;
    return !r.methods || r.methods.includes(m) || m === 'OPTIONS' || (m === 'HEAD' && r.methods.includes('GET'));
  });
}

// ── Lookup with a short cache (same 60 s window as the ECO session check) ──
const _cache = new Map();
const TTL_MS = 60_000;

function _db() { return require('../../../config/database').supabase; }

async function getAccessLevel(companyId, userId) {
  const cid = parseInt(companyId, 10);
  const uid = parseInt(userId, 10);
  if (!cid || !uid) return null;
  const key = `${cid}_${uid}`;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.ts < TTL_MS) return hit.level;

  const { data, error } = await _db()
    .from('accounting_user_access')
    .select('access_level')
    .eq('company_id', cid)
    .eq('user_id', uid)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const level = data ? data.access_level : null;
  _cache.set(key, { level, ts: Date.now() });
  return level;
}

function invalidate(companyId, userId) {
  _cache.delete(`${parseInt(companyId, 10)}_${parseInt(userId, 10)}`);
}

/**
 * Router-level guard. Runs after the ECO authenticateToken (req.user set).
 * Fails CLOSED on a DB error: we cannot tell who is restricted, and Leo cannot
 * work without the database anyway.
 */
async function leoAccessGuard(req, res, next) {
  const user = req.user;
  if (!user) return next();                               // routes return 401 themselves
  if (user.isSuperAdmin || user.is_super_admin) return next();
  const companyId = req.companyId || user.companyId;
  const userId = user.userId || user.id;
  let level;
  try {
    level = await getAccessLevel(companyId, userId);
  } catch (err) {
    console.error('[accounting] leoAccessGuard lookup failed:', err.message);
    return res.status(503).json({ error: 'Could not verify your Leo access — please try again.' });
  }
  if (!level) return next();
  req.leoAccessLevel = level;
  if (!isPathAllowed(level, req.method, req.originalUrl)) {
    return res.status(403).json({
      error: 'Your Leo access is limited to customers and suppliers.',
      code: 'LEO_ACCESS_RESTRICTED',
    });
  }
  return next();
}

module.exports = {
  LEVEL_CUSTOMERS_SUPPLIERS,
  VALID_LEVELS,
  RESTRICTED_LEO_ROLE,
  isPathAllowed,
  getAccessLevel,
  invalidate,
  leoAccessGuard,
  _internal: { normalisePath, ROUTES, _cache },
};
