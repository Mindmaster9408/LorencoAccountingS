/**
 * Insights KPI targets API (Phase 3b, 2026-12-01) — mounted inside the
 * Insights router (after requireCompany), so every route is company-scoped.
 * The KPI VALUES come with GET /overview (section `kpis`); these routes only
 * handle the company's targets, switched-off KPIs and alert settings.
 *
 *   GET  /kpis/config?fyStart=YYYY-MM-01   library + settings + targets   [view]
 *   PUT  /kpis/config                      save targets/settings          [manage]
 *   GET  /kpis/changes                     change log                     [view]
 *   POST /kpis/alerts/preview              build this month's alert (no send) [manage]
 *
 * view   = GL_REPORTS.VIEW (owner_viewer reads like a business owner)
 * manage = INSIGHTS_TARGETS.MANAGE: accountant/practice + business owner (Ruan)
 */

const express = require('express');
const kpis = require('./services/kpiService');
const alerts = require('./services/kpiAlertService');
const { canViewBudgets, canManageTargets } = require('./services/packAccess');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof kpis.KpiError) return res.status(err.status).json({ error: err.message });
  if (err && /audit trail/i.test(err.message || '')) return res.status(409).json({ error: err.message });
  console.error(`[insights] kpis ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

function needView(req, res, next) {
  if (!canViewBudgets(req)) return res.status(403).json({ error: 'Your role does not include financial reports for this company.' });
  next();
}
function needManage(req, res, next) {
  if (!canManageTargets(req)) return res.status(403).json({ error: 'Only the accountant, the practice or the business owner can change KPI targets.' });
  next();
}

router.get('/kpis/config', needView, async (req, res) => {
  const fy = typeof req.query.fyStart === 'string' && req.query.fyStart ? req.query.fyStart : undefined;
  try {
    res.json({ ...(await kpis.getConfig(req.companyId, fy)), canManage: canManageTargets(req) });
  } catch (err) { fail(res, err, 'load the KPI settings'); }
});

router.put('/kpis/config', needManage, async (req, res) => {
  try {
    res.json({ ...(await kpis.saveConfig(req.companyId, req.user, req.body || {})), canManage: true });
  } catch (err) { fail(res, err, 'save the KPI settings'); }
});

router.get('/kpis/changes', needView, async (req, res) => {
  try {
    res.json({ changes: await kpis.listChanges(req.companyId, req.query.limit) });
  } catch (err) { fail(res, err, 'load the KPI change log'); }
});

// Shows what the monthly alert for last month would contain — nothing is sent or logged.
router.post('/kpis/alerts/preview', needManage, async (req, res) => {
  try {
    res.json(await alerts.sendCompanyAlert(req.companyId, { dryRun: true }));
  } catch (err) { fail(res, err, 'build the alert preview'); }
});

module.exports = router;
