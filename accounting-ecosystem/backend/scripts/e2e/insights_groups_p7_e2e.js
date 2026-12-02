// Insights Phase 7 E2E — finish groups. WRITES ONLY IN THE SANDBOXES 51 + 61 (CLAUDE.md Part H).
// A test group (51 parent + 61 at 70%): consolidation parity (summed member books = Leo's own lines),
// group targets + status, group budget, group commentary, group 3-way forecast, group low-cash + KPI
// e-mails (STUB sender — no real e-mail), group pack freezing all of it.
// Leaves (by design): the DEACTIVATED test group, its append-only change log, one withdrawn group pack.
// Cleans up: the group's targets, KPI settings, forecast settings and alert-log rows.
// Usage (from accounting-ecosystem/backend): node scripts/e2e/insights_groups_p7_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { fetchAccountBalances, aggregateLines } = require(B + '/modules/accounting/services/glReportData');
const cons = require(B + '/modules/insights/services/consolidationService');
const forecast = require(B + '/modules/insights/services/forecastService');
const alerts = require(B + '/modules/insights/services/groupAlertService');
const { budgetForPeriod } = require(B + '/modules/insights/services/budgetService');

const CO = 51, CO2 = 61;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, d) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, d !== undefined ? '\n      ' + JSON.stringify(d).slice(0, 500) : ''); } };
const pad = n => String(n).padStart(2, '0');
const r2 = n => Math.round(n * 100) / 100;
const near = (a, b, tol = 0.06) => a != null && b != null && Math.abs(a - b) <= tol;

/** The Phase 4 member books, the OLD way (every line) — to prove the summed version equal. */
async function oldMemberBooks(companyId, from, to) {
  const pl = await fetchAccountBalances(companyId, { fromDate: from, toDate: to, types: ['income', 'expense'] });
  const bs = await fetchAccountBalances(companyId, { asOfDate: to, types: ['asset', 'liability', 'equity'] });
  const plAll = await fetchAccountBalances(companyId, { asOfDate: to, types: ['income', 'expense'] });
  const I = cons._internal;
  const profit = I.plTotals(plAll.accounts, aggregateLines(plAll.lines)).netProfit;
  return { pl: I.plTotals(pl.accounts, aggregateLines(pl.lines)), bs: I.balanceSheetOf(bs.accounts, aggregateLines(bs.lines), profit) };
}

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  const owner = tok(36, 'business_owner', false, 'Client owner');
  let groupId = null, gPackId = null;
  try {
    const { rows: names } = await pg.query('SELECT id, company_name FROM companies WHERE id = ANY($1)', [[CO, CO2]]);
    if (names.length !== 2 || !names.every(n => /TEST/.test(n.company_name))) throw new Error('51 and 61 must both be TEST sandboxes');
    const now = new Date(); const y = now.getUTCFullYear(), m = now.getUTCMonth();
    const from = `${m === 0 ? y - 1 : y}-${pad(m === 0 ? 12 : m)}-01`, to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    let r = await call(ruan, 'POST', '/api/insights/groups', { name: 'E2E Phase 7 Group', parentCompanyId: CO, members: [{ companyId: CO2, ownershipPct: 70 }] });
    ok(r.status === 201, 'test group 51 + 61 created', r.body);
    groupId = r.body.group && r.body.group.id;
    const group = await cons.loadGroup(groupId);

    // ── consolidation: summed member books = Leo's every-line books ──
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    const c = r.body;
    ok(r.status === 200 && c.pl && c.bs, 'consolidation built', r.body && r.body.error);
    for (const id of [CO, CO2]) {
      const old = await oldMemberBooks(id, from, to);
      const same = c.pl.lines.every(l => near(l.values[id], old.pl[l.key]))
        && c.bs.sections.every(s => s.lines.every(l => near(l.values[id], old.bs[l.key])));
      ok(same, `company ${id}: P&L + balance-sheet column = Leo's own figures (summed in the database now)`);
    }
    ok(c.comparison && c.comparison.from && c.comparison.dashboard, 'comparison period consolidated too');
    ok(Array.isArray(c.ratios) && c.ratios.every(x => ['none', 'na'].includes(x.status)) && c.ratiosMeta && c.ratiosMeta.targets === 0, 'no group targets yet → no colours');
    ok(c.commentary && (c.commentary.available ? c.commentary.facts.some(f => f.key === 'net_profit') : true), 'group "What changed" facts', c.commentary);
    const b51 = await budgetForPeriod(CO, from, to, []), b61 = await budgetForPeriod(CO2, from, to, []);
    ok((b51 || b61) ? !!c.budget : c.budget === null, `group budget block follows the companies' budgets (${b51 ? '51' : ''}${b61 ? ' 61' : ''}${!b51 && !b61 ? 'none' : ''})`);

    // ── group targets ──
    r = await call(owner, 'PUT', `/api/insights/groups/${groupId}/kpis/config`, { fyStart: c.ratiosMeta.fyStart, targets: [{ key: 'gross_margin_pct', target: 1 }] });
    ok(r.status === 403 || r.status === 404, "a client's own owner cannot set group targets");
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/kpis/config`);
    ok(r.status === 200 && r.body.kpis.length > 0 && r.body.kpis.every(k => k.source === 'finance'), 'group config: finance ratios only', r.body.kpis && r.body.kpis.map(k => k.source));
    const fyStart = r.body.fyStart;
    const anyRatio = c.ratios.find(x => x.value != null);
    const tgts = anyRatio ? [{ key: anyRatio.key, target: anyRatio.direction === 'higher' ? anyRatio.value + 1000 : anyRatio.value - 1000 }] : [];
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}/kpis/config`, { fyStart, targets: tgts, alerts: { enabled: true, day: 1, recipients: ['e2e-group@example.test'] } });
    ok(r.status === 200 && r.body.settings.alertsEnabled === true, 'group targets + monthly e-mail saved', r.body);
    const sales = (await call(ruan, 'GET', '/api/insights/kpis/config')).body.kpis.find(k => k.source !== 'finance');
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}/kpis/config`, { fyStart, targets: [{ key: sales.key, target: 1 }] });
    ok(r.status === 400, 'a till/payroll/fleet target is refused for a group');
    if (anyRatio) {
      r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
      ok(r.body.ratios.find(x => x.key === anyRatio.key).status === 'red', 'unreachable target → that group ratio is red');
      const sent = [];
      let a = await alerts.sendGroupKpiAlert(group, { send: async mm => { sent.push(mm); return { success: true }; }, force: true });
      ok(a.status === 'sent' && sent.length === 1 && sent[0].to === 'e2e-group@example.test' && !/R\s?\d/.test(sent[0].html + sent[0].body), 'group KPI e-mail sent (stub), names only', a);
      a = await alerts.sendGroupKpiAlert(group, { send: async () => ({ success: true }) });
      ok(a.status === 'already_done', 'group KPI e-mail once per month');
    }
    const { rows: log } = await pg.query(`SELECT event FROM insights_group_changes WHERE group_id = $1`, [groupId]);
    ok(log.some(x => x.event === 'kpi_target') && log.some(x => x.event === 'kpi_settings'), 'group change log: target + settings');

    // ── group forecast: 3-way + low-cash e-mail ──
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/forecast`);
    const t = r.body.threeWay;
    ok(r.status === 200 && t && t.available && t.months.length === 12, 'group 12-month forecast available', r.body.threeWay);
    ok(t.opening.totals.balanced && t.months.every(mm => mm.totals.balanced), 'group 3-way: opening + every month balances');
    const f51 = await forecast.companyThreeWay(CO, { scenario: 'base' }), f61 = await forecast.companyThreeWay(CO2, { scenario: 'base' });
    ok(near(t.year.netProfit, r2((f51.available ? f51.year.netProfit : 0) + (f61.available ? f61.year.netProfit : 0))), 'group 12-month net profit = 51 + 61');
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}/forecast/settings`, { min_cash: 1e9, alerts_enabled: true, alert_recipients: ['e2e-group@example.test'] });
    ok(r.status === 200 && r.body.settings.min_cash === 1e9, 'group minimum cash + Monday e-mail switched on', r.body);
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/forecast/alerts/preview`);
    ok(r.body.status === 'dry_run' && r.body.weeksLow === 13 && r.body.wouldSend === true, 'group low-cash preview: below for 13 weeks', r.body);
    const sent2 = [];
    let a2 = await alerts.sendGroupCashAlert(group, { send: async mm => { sent2.push(mm); return { success: true }; } });
    ok(a2.status === 'sent' && sent2.length === 1 && /^Group /.test(sent2[0].subject) && !/R\s?\d/.test(sent2[0].html + sent2[0].body), 'group low-cash e-mail sent (stub), week only', a2);
    a2 = await alerts.sendGroupCashAlert(group, { send: async () => ({ success: true }) });
    ok(a2.status === 'already_done', 'group low-cash e-mail once per week');

    // ── group pack freezes the lot ──
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs`, { title: 'E2E Phase 7 group pack', periodFrom: from, periodTo: to });
    gPackId = r.body.pack && r.body.pack.id;
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gPackId}/publish`, { notify: false });
    const snap = r.body.pack && r.body.pack.snapshot;
    ok(r.status === 200 && snap && Array.isArray(snap.ratios) && 'budget' in snap && snap.commentary && snap.forecast && snap.forecast.threeWay && snap.forecast.threeWay.months.length === 12,
      'group pack froze ratios (with status), budget, commentary and the 12-month forecast', r.body.pack && Object.keys(r.body.pack.snapshot || {}));
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/packs/${gPackId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf'), 'group pack PDF renders');
    await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gPackId}/withdraw`, { reason: 'E2E test pack' });
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.message);
  } finally {
    try {
      if (groupId) {
        await pg.query('DELETE FROM insights_group_alert_log WHERE group_id = $1', [groupId]);
        await pg.query('DELETE FROM insights_group_kpi_targets WHERE group_id = $1', [groupId]);
        await pg.query('DELETE FROM insights_group_kpi_settings WHERE group_id = $1', [groupId]);
        await pg.query('DELETE FROM insights_forecast_settings WHERE group_id = $1', [groupId]);
        await call(ruan, 'POST', `/api/insights/groups/${groupId}/active`, { active: false });
        const { rows: [left] } = await pg.query(
          `SELECT (SELECT COUNT(*) FROM insights_group_kpi_targets WHERE group_id = $1)::int + (SELECT COUNT(*) FROM insights_forecast_settings WHERE group_id = $1)::int AS n,
                  (SELECT is_active FROM insights_groups WHERE id = $1) AS active`, [groupId]);
        ok(left.n === 0 && left.active === false, 'cleaned up: group deactivated, no targets / settings left');
      }
    } catch (e) { fail++; console.log('  ✘ cleanup:', e.message); }
    await pg.end(); srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
