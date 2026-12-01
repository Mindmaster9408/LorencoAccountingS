/**
 * Insights budgets API (Phase 3, 2026-12-01) — mounted inside the Insights
 * router (after requireCompany), so every route is company-scoped.
 *
 *   GET    /budgets                      list + segments + FY start month   [view]
 *   POST   /budgets                      new budget for a financial year    [manage]
 *   GET    /budgets/:id                  budget, accounts, cells            [view]
 *   PUT    /budgets/:id                  save changed cells / rename        [manage]
 *   DELETE /budgets/:id                  delete (logged)                    [manage]
 *   GET    /budgets/:id/last-year        last year's actuals per month      [manage]
 *   GET    /budgets/:id/vs-actual        budget vs actual, month by month   [view]
 *   GET    /budgets/:id/changes          change log                         [view]
 *
 * view   = GL_REPORTS.VIEW (owner_viewer reads like a business owner)
 * manage = INSIGHTS_BUDGETS.MANAGE: accountant/practice + business owner (Ruan)
 */

const express = require('express');
const budgets = require('./services/budgetService');
const { canViewBudgets, canManageBudgets } = require('./services/packAccess');
const { fetchFyStartMonth } = require('../accounting/services/glReportData');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof budgets.BudgetError) return res.status(err.status).json({ error: err.message });
  if (err && /audit trail|does not match its budget|same company/i.test(err.message || '')) {
    return res.status(409).json({ error: err.message });
  }
  console.error(`[insights] budgets ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

function budgetId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: 'Invalid budget id' }); return null; }
  return id;
}

function needView(req, res, next) {
  if (!canViewBudgets(req)) return res.status(403).json({ error: 'Your role does not include financial reports for this company.' });
  next();
}
function needManage(req, res, next) {
  if (!canManageBudgets(req)) return res.status(403).json({ error: 'Only the accountant, the practice or the business owner can change budgets.' });
  next();
}

router.get('/budgets', needView, async (req, res) => {
  try {
    const [list, segments, fyStartMonth] = await Promise.all([
      budgets.listBudgets(req.companyId),
      budgets.listSegments(req.companyId),
      fetchFyStartMonth(req.companyId),
    ]);
    res.json({ budgets: list, segments, fyStartMonth, canManage: canManageBudgets(req) });
  } catch (err) { fail(res, err, 'list the budgets'); }
});

router.post('/budgets', needManage, async (req, res) => {
  try {
    res.status(201).json(await budgets.createBudget(req.companyId, req.user, req.body || {}));
  } catch (err) { fail(res, err, 'create the budget'); }
});

router.get('/budgets/:id', needView, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  try {
    res.json({ ...(await budgets.getBudget(req.companyId, id)), canManage: canManageBudgets(req) });
  } catch (err) { fail(res, err, 'load the budget'); }
});

router.put('/budgets/:id', needManage, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  try {
    res.json(await budgets.saveBudget(req.companyId, req.user, id, req.body || {}));
  } catch (err) { fail(res, err, 'save the budget'); }
});

router.delete('/budgets/:id', needManage, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  try {
    res.json(await budgets.deleteBudget(req.companyId, req.user, id));
  } catch (err) { fail(res, err, 'delete the budget'); }
});

router.get('/budgets/:id/last-year', needManage, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  try {
    res.json(await budgets.lastYearActuals(req.companyId, id));
  } catch (err) { fail(res, err, "load last year's figures"); }
});

router.get('/budgets/:id/vs-actual', needView, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  const t = req.query.through;
  const throughMonth = t === undefined || t === '' ? undefined : Number(t);
  if (throughMonth !== undefined && (!Number.isInteger(throughMonth) || throughMonth < 0 || throughMonth > 11)) {
    return res.status(400).json({ error: 'through must be a month number 0–11' });
  }
  try {
    res.json(await budgets.budgetVsActual(req.companyId, id, { throughMonth }));
  } catch (err) { fail(res, err, 'compare the budget with actuals'); }
});

router.get('/budgets/:id/changes', needView, async (req, res) => {
  const id = budgetId(req, res); if (!id) return;
  try {
    res.json({ changes: await budgets.listChanges(req.companyId, id, req.query.limit) });
  } catch (err) { fail(res, err, 'load the change log'); }
});

module.exports = router;
