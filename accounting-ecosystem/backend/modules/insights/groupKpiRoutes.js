/**
 * Insights group key-ratio targets API (Phase 7, 2026-12-02). Access is decided
 * per group (groupRoutes.withGroup): view = may see every member; manage = the
 * accountant / practice that manages every member.
 *
 *   GET  /groups/:id/kpis/config?fyStart=YYYY-MM-01   library + group targets + settings  [view]
 *   PUT  /groups/:id/kpis/config                      save targets / settings              [manage]
 *   POST /groups/:id/kpis/alerts/preview              last month's e-mail (no send)        [manage]
 */

const express = require('express');
const gk = require('./services/groupKpiService');
const { KpiError } = require('./services/kpiService');
const alerts = require('./services/groupAlertService');
const { withGroup, needManage } = require('./groupRoutes');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof KpiError) return res.status(err.status).json({ error: err.message });
  if (err && /audit trail/i.test(err.message || '')) return res.status(409).json({ error: err.message });
  console.error(`[insights] group kpis ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

router.get('/groups/:id/kpis/config', withGroup, async (req, res) => {
  const fy = typeof req.query.fyStart === 'string' && req.query.fyStart ? req.query.fyStart : undefined;
  try { res.json({ ...(await gk.getGroupConfig(req.group, fy)), canManage: !!req.groupCanManage }); }
  catch (err) { fail(res, err, 'load the group targets'); }
});

router.put('/groups/:id/kpis/config', withGroup, needManage, async (req, res) => {
  try { res.json({ ...(await gk.saveGroupConfig(req.group, req.user, req.body || {})), canManage: true }); }
  catch (err) { fail(res, err, 'save the group targets'); }
});

router.post('/groups/:id/kpis/alerts/preview', withGroup, needManage, async (req, res) => {
  try { res.json(await alerts.sendGroupKpiAlert(req.group, { dryRun: true })); }
  catch (err) { fail(res, err, 'build the group alert preview'); }
});

module.exports = router;
