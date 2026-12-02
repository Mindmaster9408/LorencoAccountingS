/**
 * Insights forecast API (Phase 5, 2026-12-01) — mounted inside the Insights
 * router (after requireCompany). Company routes are scoped to the company in
 * the token; group routes decide access per group (groupRoutes.withGroup).
 *
 *   GET    /forecast?scenario=&asOf=          13-week + 3-way + settings + lines  [view]
 *   PUT    /forecast/settings                 scenarios, basis, min cash, e-mail  [manage]
 *   POST   /forecast/lines                    own line                           [manage]
 *   PUT    /forecast/lines/:lid               change own line                    [manage]
 *   DELETE /forecast/lines/:lid               remove own line (kept, logged)     [manage]
 *   GET    /forecast/changes                  change log                         [view]
 *   POST   /forecast/alerts/preview           this week's low-cash check (no send) [manage]
 *   GET    /groups/:id/forecast?scenario=     consolidated 13-week               [group view]
 *   PUT    /groups/:id/forecast/settings      scenarios                          [group manage]
 *   POST   /groups/:id/forecast/lines         group line                         [group manage]
 *   PUT    /groups/:id/forecast/lines/:lid                                       [group manage]
 *   DELETE /groups/:id/forecast/lines/:lid                                       [group manage]
 *   GET    /groups/:id/forecast/changes                                          [group view]
 *   POST   /groups/:id/forecast/alerts/preview  this week's group low-cash check   [group manage]
 *
 * view   = GL_REPORTS.VIEW (owner_viewer reads like a business owner)
 * manage = INSIGHTS_FORECAST.MANAGE: accountant/practice + business owner (Ruan)
 */

const express = require('express');
const forecast = require('./services/forecastService');
const alerts = require('./services/forecastAlertService');
const { canViewBudgets, canManageForecast } = require('./services/packAccess');
const { withGroup, needManage: needGroupManage } = require('./groupRoutes');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof forecast.ForecastError) return res.status(err.status).json({ error: err.message });
  if (err && /audit trail|cannot be changed|never deleted|cannot move/i.test(err.message || '')) return res.status(409).json({ error: err.message });
  if (err && err.code === '23514') return res.status(400).json({ error: 'That value is not allowed' });
  console.error(`[insights] forecast ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

function needView(req, res, next) {
  if (!canViewBudgets(req)) return res.status(403).json({ error: 'Your role does not include financial reports for this company.' });
  next();
}
function needManage(req, res, next) {
  if (!canManageForecast(req)) return res.status(403).json({ error: 'Only the accountant, the practice or the business owner can change the forecast.' });
  next();
}
function lineId(req, res) {
  const n = Number(req.params.lid);
  if (!Number.isInteger(n) || n <= 0) { res.status(400).json({ error: 'Invalid line id' }); return null; }
  return n;
}
const scenarioOf = req => (forecast.SCENARIOS.includes(req.query.scenario) ? req.query.scenario : 'base');

/** Labels the page needs to build its forms (from the engine, so they never drift). */
function meta() {
  return {
    scenarios: forecast.SCENARIOS.map(k => ({ key: k, label: forecast.SCENARIO_LABELS[k] })),
    defaults: forecast.DEFAULT_SCENARIOS,
    kinds: Object.entries(forecast.KINDS).map(([key, v]) => ({ key, label: v.label, direction: v.sign > 0 ? 'in' : 'out' })),
    recurrences: forecast.RECURRENCES,
    bases: forecast.BASES.map(k => ({ key: k, label: k === 'auto' ? 'Automatic (budget → last year → 3-month average)' : forecast.BASIS_LABELS[k] })),
  };
}

// ─── Company ─────────────────────────────────────────────────────────────────

router.get('/forecast', needView, async (req, res) => {
  const scope = { companyId: req.companyId };
  try {
    const settings = await forecast.loadSettings(scope);
    const opts = { asOf: req.query.asOf, scenario: scenarioOf(req), settings };
    // one after the other: each builds several queries in parallel itself
    const cash13 = await forecast.companyCash13(req.companyId, opts);
    const threeWay = await forecast.companyThreeWay(req.companyId, opts);
    res.json({
      cash13, threeWay, settings, lines: await forecast.loadLines(scope),
      canManage: canManageForecast(req), meta: meta(),
    });
  } catch (err) { fail(res, err, 'build the forecast'); }
});

router.put('/forecast/settings', needManage, async (req, res) => {
  try { res.json({ settings: await forecast.saveSettings({ companyId: req.companyId }, req.user, req.body || {}) }); }
  catch (err) { fail(res, err, 'save the forecast settings'); }
});

router.post('/forecast/lines', needManage, async (req, res) => {
  try { res.status(201).json({ line: await forecast.addLine({ companyId: req.companyId }, req.user, req.body || {}) }); }
  catch (err) { fail(res, err, 'add the forecast line'); }
});

router.put('/forecast/lines/:lid', needManage, async (req, res) => {
  const id = lineId(req, res); if (!id) return;
  try { res.json({ line: await forecast.updateLine({ companyId: req.companyId }, req.user, id, req.body || {}) }); }
  catch (err) { fail(res, err, 'change the forecast line'); }
});

router.delete('/forecast/lines/:lid', needManage, async (req, res) => {
  const id = lineId(req, res); if (!id) return;
  try { res.json(await forecast.removeLine({ companyId: req.companyId }, req.user, id)); }
  catch (err) { fail(res, err, 'remove the forecast line'); }
});

router.get('/forecast/changes', needView, async (req, res) => {
  try { res.json({ changes: await forecast.listChanges({ companyId: req.companyId }, req.query.limit) }); }
  catch (err) { fail(res, err, 'load the forecast change log'); }
});

// What this week's low-cash check would do — nothing is sent or logged.
router.post('/forecast/alerts/preview', needManage, async (req, res) => {
  try { res.json(await alerts.sendCompanyAlert(req.companyId, { dryRun: true })); }
  catch (err) { fail(res, err, 'build the low-cash preview'); }
});

// ─── Group ───────────────────────────────────────────────────────────────────

router.get('/groups/:id/forecast', withGroup, async (req, res) => {
  const scope = { groupId: req.group.id };
  try {
    const settings = await forecast.loadSettings(scope);
    const cash13 = await forecast.groupCash13(req.group, { asOf: req.query.asOf, scenario: scenarioOf(req), settings });
    // Phase 7: the group's 12-month 3-way forecast
    const threeWay = await forecast.groupThreeWay(req.group, { asOf: req.query.asOf, scenario: scenarioOf(req), settings });
    res.json({ cash13, threeWay, settings, lines: await forecast.loadLines(scope), canManage: !!req.groupCanManage, meta: meta() });
  } catch (err) { fail(res, err, 'build the group forecast'); }
});

router.put('/groups/:id/forecast/settings', withGroup, needGroupManage, async (req, res) => {
  try { res.json({ settings: await forecast.saveSettings({ groupId: req.group.id }, req.user, req.body || {}) }); }
  catch (err) { fail(res, err, 'save the group forecast settings'); }
});

router.post('/groups/:id/forecast/lines', withGroup, needGroupManage, async (req, res) => {
  try { res.status(201).json({ line: await forecast.addLine({ groupId: req.group.id }, req.user, req.body || {}) }); }
  catch (err) { fail(res, err, 'add the group forecast line'); }
});

router.put('/groups/:id/forecast/lines/:lid', withGroup, needGroupManage, async (req, res) => {
  const id = lineId(req, res); if (!id) return;
  try { res.json({ line: await forecast.updateLine({ groupId: req.group.id }, req.user, id, req.body || {}) }); }
  catch (err) { fail(res, err, 'change the group forecast line'); }
});

router.delete('/groups/:id/forecast/lines/:lid', withGroup, needGroupManage, async (req, res) => {
  const id = lineId(req, res); if (!id) return;
  try { res.json(await forecast.removeLine({ groupId: req.group.id }, req.user, id)); }
  catch (err) { fail(res, err, 'remove the group forecast line'); }
});

// Phase 7: what this week's group low-cash e-mail would do — nothing is sent or logged.
router.post('/groups/:id/forecast/alerts/preview', withGroup, needGroupManage, async (req, res) => {
  try { res.json(await require('./services/groupAlertService').sendGroupCashAlert(req.group, { dryRun: true })); }
  catch (err) { fail(res, err, 'build the group low-cash preview'); }
});

router.get('/groups/:id/forecast/changes', withGroup, async (req, res) => {
  try { res.json({ changes: await forecast.listChanges({ groupId: req.group.id }, req.query.limit) }); }
  catch (err) { fail(res, err, 'load the group forecast change log'); }
});

module.exports = router;
