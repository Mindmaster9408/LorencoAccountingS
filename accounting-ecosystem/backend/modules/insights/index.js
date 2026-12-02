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
 * Phase 6 (2026-12-02): sellable blockers — faster dashboard (financeData.js: SQL sums,
 * sections in parallel), a getting-started checklist and Wolfie, the Insights help bot.
 * Phase 7 (2026-12-02): finish groups — group budget (sum of members), group targets +
 * monthly e-mail, group low-cash e-mail, group 3-way forecast, group commentary,
 * faster consolidation (groupInsightsService.js, groupKpiRoutes.js, migration 205).
 * Phase 8 (2026-12-02): owner experience — drill-down to Leo lines (drillRoutes.js),
 * automatic monthly pack draft + figure-free owner e-mail (packAutomationService.js,
 * migration 206), mobile-friendly page.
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
  res.json({ module: 'insights', status: 'active', version: '0.9.0' });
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
        setup: canManagePacks(req) || canManageBudgets(req),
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

/**
 * GET /api/insights/getting-started — the 7-step checklist (Phase 6). Only for the
 * people who set Insights up; a read-only owner never sees it.
 */
router.get('/getting-started', async (req, res) => {
  if (!canManagePacks(req) && !canManageBudgets(req)) return res.status(403).json({ error: 'Only the accountant, the practice or the business owner sets up Insights.' });
  try {
    res.json(await require('./services/gettingStartedService').gettingStarted(req.companyId));
  } catch (err) {
    console.error('[insights] getting started:', err.message);
    res.status(500).json({ error: 'Could not load the checklist' });
  }
});

// ── Phase 8: pack automation (before packRoutes, whose /packs/:id would catch /packs/automation) ──
// GET/PUT /packs/automation — automatic monthly draft + owner e-mail settings   [pack builders]
// POST    /packs/automation/preview — what this month's draft / owner e-mail would be (nothing made or sent)
{
  const auto = require('./services/packAutomationService');
  const needBuilder = (req, res, next) => (canManagePacks(req) ? next() : res.status(403).json({ error: 'Only the accountant or practice that builds packs can change this.' }));
  const failAuto = (res, err, what) => {
    if (err instanceof auto.AutomationError) return res.status(err.status).json({ error: err.message });
    console.error(`[insights] automation ${what}:`, err && err.message);
    return res.status(500).json({ error: `Could not ${what}` });
  };
  router.get('/packs/automation', needBuilder, async (req, res) => {
    try { res.json({ settings: await auto.loadAutomation(req.companyId) }); } catch (err) { failAuto(res, err, 'load the automation settings'); }
  });
  router.put('/packs/automation', needBuilder, async (req, res) => {
    try { res.json({ settings: await auto.saveAutomation(req.companyId, req.user, req.body || {}) }); } catch (err) { failAuto(res, err, 'save the automation settings'); }
  });
  router.post('/packs/automation/preview', needBuilder, async (req, res) => {
    try {
      res.json({ draft: await auto.runDraft(req.companyId, { dryRun: true }), ownerSummary: await auto.runOwnerSummary(req.companyId, { dryRun: true }) });
    } catch (err) { failAuto(res, err, 'build the preview'); }
  });
}

// Drill-down: figure → accounts → Leo journal lines (Phase 8, read-only)
router.use(require('./drillRoutes'));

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
// Group key-ratio targets + monthly group e-mail (Phase 7)
router.use(require('./groupKpiRoutes'));

module.exports = router;
