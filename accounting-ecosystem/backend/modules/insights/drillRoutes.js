/**
 * Insights drill-down API (Phase 8, 2026-12-02) — mounted inside the Insights
 * router (after requireCompany), so every route is scoped to the token's company.
 *
 *   GET /drill/accounts?line=&from=&to=          accounts behind a dashboard figure
 *   GET /drill/lines?accountId=&from=&to=&offset= journal lines on one account (100 per page)
 *
 * view = GL_REPORTS.VIEW — owner_viewer reads like a business owner (Ruan: owners may drill down too).
 * Read-only; nothing here writes.
 */

const express = require('express');
const drill = require('./services/drillService');
const { canViewBudgets } = require('./services/packAccess');
const { _internal: { isValidDate } } = require('./services/overviewService');

const router = express.Router();
const MAX_RANGE_DAYS = 3 * 366;

function needView(req, res, next) {
  if (!canViewBudgets(req)) return res.status(403).json({ error: 'Your role does not include financial reports for this company.' });
  next();
}
function period(req, res) {
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) { res.status(400).json({ error: 'from and to are required as YYYY-MM-DD dates' }); return null; }
  if (from > to) { res.status(400).json({ error: 'from must be on or before to' }); return null; }
  if ((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000 > MAX_RANGE_DAYS) { res.status(400).json({ error: 'Date range may be at most 3 years' }); return null; }
  return { from, to };
}
function fail(res, err, what) {
  if (err instanceof drill.DrillError) return res.status(err.status).json({ error: err.message });
  console.error(`[insights] drill ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

router.get('/drill/accounts', needView, async (req, res) => {
  const p = period(req, res); if (!p) return;
  try { res.json(await drill.drillAccounts(req.companyId, String(req.query.line || ''), p.from, p.to)); }
  catch (err) { fail(res, err, 'load the accounts'); }
});

router.get('/drill/lines', needView, async (req, res) => {
  const p = period(req, res); if (!p) return;
  const id = Number(req.query.accountId);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid account' });
  try { res.json(await drill.drillLines(req.companyId, id, p.from, p.to, req.query.offset)); }
  catch (err) { fail(res, err, 'load the transactions'); }
});

module.exports = router;
