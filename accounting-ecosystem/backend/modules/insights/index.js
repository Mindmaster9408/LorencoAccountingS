/**
 * ============================================================================
 * Insights (`insights`) — Module Router
 * ============================================================================
 * Owner reporting app (Syft-style). Concept + decisions:
 * docs/future-build/OWNER_REPORTING_APP_CONCEPT.md. Will carry the name
 * "Commander" later, once that name is moved off the Firmflow copy — the
 * internal key stays `insights` so that move needs no data migration.
 *
 * Mounted at /api/insights in server.js behind authenticateToken +
 * requireModule('insights') + auditMiddleware, like every other module.
 * requireModule() enforces companies.modules_enabled, per-user app grants and
 * the super-admin bypass (CLAUDE.md Rule F1).
 *
 * The dashboard is READ-ONLY. Numbers come from Ledger Leo's, Checkout
 * Charlie's and Paytime's own report code (see services/overviewService.js) —
 * never from a parallel calculation.
 * Phase 2 (2026-12-01): report packs (packRoutes.js) are the only writes —
 * packs, comments and e-mail log in their own insights_* tables (migration 196).
 * Read-only owners (role owner_viewer) see the dashboard + published packs.
 * Phase 3 (2026-12-01): budgets (budgetRoutes.js, migration 197) — captured by
 * the accountant/practice or the business owner; budget vs actual on the
 * dashboard, in packs (frozen) and per budget.
 * Phase 3b (2026-12-01): key ratios (kpiLibrary.js) with targets + opt-in
 * monthly "in the red" e-mail (kpiRoutes.js, kpiAlertService.js, migration 198).
 * Phase 4 (2026-12-01): saved groups + consolidation with eliminations and a
 * minority line, group dashboard and group packs (groupRoutes.js, migration 199).
 * Phase 5 (2026-12-01): 13-week cash + 12-month 3-way forecasts with own lines and
 * scenarios, low-cash e-mail, group cash forecast (forecastRoutes.js, migration 201)
 * and plain-language commentary (commentaryService.js; rules + local-AI rewrite).
 * ============================================================================
 */

const express = require('express');
const { supabase } = require('../../config/database');
const { requireCompany } = require('../../middleware/auth');
const { buildOverview, _internal: { isValidDate } } = require('./services/overviewService');
const { buildGroup, groupCandidates } = require('./services/groupService');
const { canViewPacks, canCommentPacks, canManagePacks, canViewBudgets, canManageBudgets, canManageTargets, canManageForecast } = require('./services/packAccess');

const router = express.Router();
const MAX_RANGE_DAYS = 3 * 366; // keeps one request bounded

router.get('/status', (req, res) => {
  res.json({ module: 'insights', status: 'active', version: '0.6.0' });
});

router.use(requireCompany);

// Company name + who is looking — the page keeps nothing but its auth token
// in browser storage (CLAUDE.md Part D).
router.get('/context', async (req, res) => {
  try {
    const { data: company } = await supabase
      .from('companies')
      .select('id, company_name, trading_name, modules_enabled')
      .eq('id', req.companyId)
      .maybeSingle();
    res.json({
      company: company
        ? { id: company.id, name: company.trading_name || company.company_name }
        : { id: req.companyId, name: null },
      user: {
        name: req.user?.fullName || req.user?.username || null,
        role: req.user?.role || null,
        isSuperAdmin: !!req.user?.isSuperAdmin,
      },
      permissions: {
        viewPacks: canViewPacks(req),
        commentPacks: canCommentPacks(req),
        managePacks: canManagePacks(req),
        viewBudgets: canViewBudgets(req),
        manageBudgets: canManageBudgets(req),
        manageTargets: canManageTargets(req),
        manageForecast: canManageForecast(req),
        readOnly: req.user?.role === 'owner_viewer',
      },
    });
  } catch (err) {
    console.error('[insights] context:', err.message);
    res.status(500).json({ error: 'Could not load company context' });
  }
});

/**
 * GET /api/insights/overview?from=YYYY-MM-DD&to=YYYY-MM-DD
 *     [&store=…&category=…&paymentMethod=…]   (sales slicers, optional)
 */
router.get('/overview', async (req, res) => {
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD dates' });
  }
  if (from > to) {
    return res.status(400).json({ error: 'from must be on or before to' });
  }
  const days = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000;
  if (days > MAX_RANGE_DAYS) {
    return res.status(400).json({ error: 'Date range may be at most 3 years' });
  }

  const pick = v => (typeof v === 'string' && v.trim() && v.length <= 200 ? v.trim() : null);
  const filters = {
    store: pick(req.query.store),
    category: pick(req.query.category),
    paymentMethod: pick(req.query.paymentMethod),
  };

  try {
    const overview = await buildOverview({
      companyId: req.companyId, user: req.user, from, to, filters,
    });
    res.json({ ...overview, filters });
  } catch (err) {
    console.error('[insights] overview:', err.message);
    res.status(500).json({ error: 'Could not build the dashboard' });
  }
});

/**
 * GET /api/insights/group?from=YYYY-MM-DD&to=YYYY-MM-DD[&companies=1,2,3]
 * Consolidated figures over the user's own companies (see services/groupService.js).
 */
router.get('/group', async (req, res) => {
  // Light mode: just the list of companies (decides whether the page shows the Group button).
  if (req.query.candidatesOnly === '1') {
    try {
      const list = await groupCandidates(req.user);
      return res.json({ candidates: list.map(c => ({ companyId: c.companyId, name: c.name })) });
    } catch (err) {
      console.error('[insights] group candidates:', err.message);
      return res.status(500).json({ error: 'Could not list your companies' });
    }
  }
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) {
    return res.status(400).json({ error: 'from and to are required as YYYY-MM-DD dates' });
  }
  if (from > to) return res.status(400).json({ error: 'from must be on or before to' });
  const days = (Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000;
  if (days > MAX_RANGE_DAYS) return res.status(400).json({ error: 'Date range may be at most 3 years' });

  const companyIds = typeof req.query.companies === 'string' && req.query.companies.trim()
    ? req.query.companies.split(',').map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 100)
    : null;
  try {
    res.json(await buildGroup({ user: req.user, from, to, companyIds }));
  } catch (err) {
    console.error('[insights] group:', err.message);
    res.status(500).json({ error: 'Could not build the group view' });
  }
});

// Report packs (Phase 2)
router.use(require('./packRoutes'));
// Budgets + budget vs actual (Phase 3)
router.use(require('./budgetRoutes'));
// KPI targets, settings and alerts (Phase 3b)
router.use(require('./kpiRoutes'));
// Saved groups, consolidation, group packs (Phase 4)
router.use(require('./groupRoutes'));
// Forecasts (Phase 5) — company + group
router.use(require('./forecastRoutes'));

module.exports = router;
