// Insights Phase 5 E2E — forecasts, own lines, scenarios, low-cash e-mail, commentary, packs, group forecast.
// WRITES ONLY IN THE SANDBOXES 51 + 61 (CLAUDE.md Part H). Refuses to run if 51 already has forecast settings or lines.
// Leaves (by design): soft-removed test lines + the append-only forecast change log in 51 and in the test group,
// one withdrawn test pack (company) + one withdrawn group pack, one DEACTIVATED test group (51 + 61).
// Cleans up: 51's forecast settings row, its low-cash log rows, its commentary rows + their local-AI jobs.
// The low-cash e-mail uses a STUB sender — no real e-mail. Fictional values only.
// Usage (from accounting-ecosystem/backend): node scripts/e2e/insights_forecast_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const forecast = require(B + '/modules/insights/services/forecastService');
const alerts = require(B + '/modules/insights/services/forecastAlertService');
const commentary = require(B + '/modules/insights/services/commentaryService');
const { balancesAt } = require(B + '/modules/insights/services/overviewService');

const CO = 51, CO2 = 61;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, detail) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, detail !== undefined ? '\n      ' + JSON.stringify(detail).slice(0, 500) : ''); } };
const pad = n => String(n).padStart(2, '0');
const r2 = n => Math.round(n * 100) / 100;
const near = (a, b, tol = 0.06) => a != null && b != null && Math.abs(a - b) <= tol;
const sum = (arr, fn) => r2(arr.reduce((t, x) => t + fn(x), 0));

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null, groupId = null, packId = null, gPackId = null, alertFrom = 0, commentaryFrom = 0;
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  try {
    // ── guards ──
    const { rows: [pre] } = await pg.query(
      `SELECT (SELECT COUNT(*) FROM insights_forecast_settings WHERE company_id = $1)::int AS s, (SELECT COUNT(*) FROM insights_forecast_lines WHERE company_id = $1 AND deleted_at IS NULL)::int AS l`, [CO]);
    if (pre.s || pre.l) throw new Error(`51 already has forecast settings (${pre.s}) or lines (${pre.l}) — not touching them`);
    const { rows: names } = await pg.query('SELECT id, company_name FROM companies WHERE id = ANY($1)', [[CO, CO2]]);
    if (names.length !== 2 || !names.every(n => /TEST/.test(n.company_name))) throw new Error('51 and 61 must both be TEST sandboxes');
    alertFrom = Number((await pg.query('SELECT COALESCE(MAX(id), 0) AS m FROM insights_forecast_alert_log')).rows[0].m);
    commentaryFrom = Number((await pg.query('SELECT COALESCE(MAX(id), 0) AS m FROM insights_commentary')).rows[0].m);

    const { data: u } = await supabase.from('users').select('id').eq('username', 'e2e_owner_viewer_51').maybeSingle();
    if (u) {
      viewerId = u.id;
      await supabase.from('users').update({ is_active: true, role: 'owner_viewer' }).eq('id', viewerId);
      await supabase.from('user_company_access').update({ is_active: true, role: 'owner_viewer' }).eq('user_id', viewerId).eq('company_id', CO);
    }
    ok(!!viewerId, 'owner_viewer test login available');
    const viewer = tok(viewerId, 'owner_viewer', false, 'E2E Owner Viewer');
    const owner = tok(36, 'business_owner', false, 'Client owner');
    const shop = tok(37, 'store_manager');
    const today = forecast.todaySA();
    const inDays = n => forecast._internal.addDays(today, n);

    // ── 13-week forecast = Leo's own figures ──
    let r = await call(viewer, 'GET', '/api/insights/forecast');
    ok(r.status === 200 && r.body.canManage === false, 'owner_viewer reads the forecast (read-only)', r.status);
    const c = r.body.cash13;
    ok(c && c.available && c.weeks.length === 13, '13-week forecast available', c && c.reason);
    const bal = await balancesAt(CO, today);
    ok(near(c.openingCash, bal.cash), 'opening cash = the dashboard\'s net bank position today', [c.openingCash, bal.cash]);
    let chainOk = true, run = c.openingCash;
    for (const w of c.weeks) { if (!near(w.opening, run)) chainOk = false; run = r2(run + w.totalIn - w.totalOut); if (!near(w.closing, run)) chainOk = false; }
    ok(chainOk, 'every week: closing = opening + in − out');
    const { rows: [inv] } = await pg.query(
      `SELECT (SELECT COALESCE(SUM(balance_due), 0) FROM customer_invoices WHERE company_id = $1 AND journal_id IS NOT NULL AND balance_due > 0 AND status NOT IN ('draft','void','cancelled','paid'))::float AS cust,
              (SELECT COALESCE(SUM(balance_due), 0) FROM supplier_invoices WHERE company_id = $1 AND journal_id IS NOT NULL AND balance_due > 0 AND status NOT IN ('draft','void','cancelled','paid'))::float AS supp`, [CO]);
    ok(near(sum(c.weeks, w => w.receipts.customers) + c.afterForecast.customers + c.doubtful.amount, inv.cust, 0.5),
      'customer receipts + after 13 weeks + doubtful = all open customer invoices', [sum(c.weeks, w => w.receipts.customers), c.afterForecast.customers, c.doubtful.amount, inv.cust]);
    ok(near(sum(c.weeks, w => w.payments.suppliers) + c.afterForecast.suppliers, inv.supp, 0.5), 'supplier payments + after 13 weeks = all open supplier invoices', [inv.supp]);

    // ── 3-way ──
    const t = r.body.threeWay;
    ok(t && t.available && t.months.length === 12, '3-way forecast available (12 months)', t && t.reason);
    ok(t.opening.totals.balanced && t.months.every(m => m.totals.balanced), 'opening + every forecast month balances', t.months.filter(m => !m.totals.balanced).map(m => m.month));
    ok(t.months.every(m => near(m.bs.cash - m.bs.overdraft, m.cashFlow.closingCash)), 'cash-flow closing cash = balance-sheet cash every month');
    const openBal = await balancesAt(CO, t.opening.date);
    ok(near(t.opening.bs.cash - t.opening.bs.overdraft, openBal.cash), '3-way opening cash = Leo\'s net bank at the end of last month', [t.opening.bs.cash, t.opening.bs.overdraft, openBal.cash]);

    // ── access ──
    r = await call(viewer, 'POST', '/api/insights/forecast/lines', { label: 'x', kind: 'loan_in', amount: 1, start_date: inDays(7) });
    ok(r.status === 403, 'owner_viewer cannot add lines');
    r = await call(shop, 'GET', '/api/insights/forecast');
    ok(r.status === 403, 'store_manager cannot see the forecast');
    r = await call(owner, 'GET', '/api/insights/context');
    ok(r.body.permissions && r.body.permissions.manageForecast === true, 'context: business owner manages the forecast');

    // ── own lines ──
    r = await call(owner, 'POST', '/api/insights/forecast/lines', { label: 'E2E bank loan', kind: 'loan_in', amount: 100000, start_date: inDays(10), scenarios: ['base', 'best'] });
    ok(r.status === 201, 'business owner adds a loan line (base + best)', r.body);
    const loanId = r.body.line && r.body.line.id;
    r = await call(owner, 'POST', '/api/insights/forecast/lines', { label: 'E2E rent increase', kind: 'expense', amount: 5000, start_date: inDays(3), recurrence: 'weekly', end_date: inDays(3 + 7 * 3) });
    ok(r.status === 201, 'weekly expense line (4 weeks)', r.body);
    const rentId = r.body.line && r.body.line.id;
    r = await call(owner, 'POST', '/api/insights/forecast/lines', { label: '', kind: 'loan_in', amount: 5, start_date: inDays(3) });
    ok(r.status === 400, 'line without a description refused');
    r = await call(owner, 'GET', '/api/insights/forecast');
    const c2 = r.body.cash13;
    ok(near(c2.totals.closing, r2(c.totals.closing + 100000 - 4 * 5000)), 'base closing moves by +100 000 − 4 × 5 000', [c.totals.closing, c2.totals.closing]);
    r = await call(owner, 'GET', '/api/insights/forecast?scenario=worst');
    const w2 = r.body.cash13;
    ok(!w2.rows.manual.some(m => m.label === 'E2E bank loan') && w2.rows.manual.some(m => m.label === 'E2E rent increase'), 'worst case leaves the loan out, keeps the rent');
    ok(w2.scenario.name === 'worst' && w2.scenario.params.collectionPct === 85, 'worst case uses its defaults (85% collected)');
    const feb = r.body.threeWay.months;
    ok(feb.every(m => m.totals.balanced), 'worst-case 3-way still balances every month');

    r = await call(owner, 'PUT', `/api/insights/forecast/lines/${loanId}`, { label: 'E2E bank loan', kind: 'loan_in', amount: 120000, start_date: inDays(10), scenarios: ['base'] });
    ok(r.status === 200 && r.body.line.amount === 120000, 'line changed');
    r = await call(owner, 'DELETE', `/api/insights/forecast/lines/${rentId}`);
    ok(r.status === 200, 'line removed');
    r = await call(owner, 'GET', '/api/insights/forecast');
    ok(r.body.lines.length === 1 && near(r.body.cash13.totals.closing, r2(c.totals.closing + 120000)), 'removed line gone; changed amount used', r.body.lines.map(l => l.label));
    try { await pg.query('DELETE FROM insights_forecast_lines WHERE id = $1', [rentId]); ok(false, 'DB blocks deleting a forecast line'); }
    catch (e) { ok(/never deleted/.test(e.message), 'DB blocks deleting a forecast line'); }
    try { await pg.query(`UPDATE insights_forecast_lines SET deleted_at = NULL WHERE id = $1`, [rentId]); ok(false, 'DB blocks reviving a removed line'); }
    catch (e) { ok(/cannot be changed/.test(e.message), 'DB blocks reviving a removed line'); }
    try { await pg.query(`UPDATE insights_forecast_changes SET detail = 'x' WHERE company_id = $1`, [CO]); ok(false, 'change log is append-only'); }
    catch (e) { ok(/audit trail/.test(e.message), 'change log is append-only'); }
    r = await call(viewer, 'GET', '/api/insights/forecast/changes');
    ok(r.status === 200 && ['line_added', 'line_changed', 'line_removed'].every(ev => r.body.changes.some(x => x.event === ev)), 'change log: added, changed, removed');

    // ── settings + scenarios ──
    r = await call(owner, 'PUT', '/api/insights/forecast/settings', { scenarios: { base: { receiptsPct: 50 } } });
    ok(r.status === 400, 'base scenario cannot be changed');
    r = await call(owner, 'PUT', '/api/insights/forecast/settings', { scenarios: { worst: { collectionPct: 50, delayWeeks: 3 } }, basis: 'trend' });
    ok(r.status === 200 && r.body.settings.scenarios.worst.collectionPct === 50 && r.body.settings.basis === 'trend', 'worst-case settings + basis saved');
    r = await call(owner, 'GET', '/api/insights/forecast?scenario=worst');
    ok(r.body.cash13.scenario.params.collectionPct === 50 && r.body.threeWay.months.every(m => m.basis === 'trend'), 'saved scenario + basis are used');

    // ── low-cash e-mail ──
    r = await call(owner, 'PUT', '/api/insights/forecast/settings', { min_cash: 1e9, alerts_enabled: true, alert_recipients: ['e2e-cash@example.test'] });
    ok(r.status === 200 && r.body.settings.min_cash === 1e9, 'minimum cash + e-mail switched on');
    r = await call(owner, 'POST', '/api/insights/forecast/alerts/preview');
    ok(r.body.status === 'dry_run' && r.body.weeksLow === 13 && r.body.wouldSend === true, 'preview: below the minimum for all 13 weeks, would send', r.body);
    const sent = [];
    const stub = async m => { sent.push(m); return { success: true }; };
    let a = await alerts.sendCompanyAlert(CO, { send: stub });
    ok(a.status === 'sent' && sent.length === 1 && sent[0].to === 'e2e-cash@example.test', 'low-cash e-mail sent (stub)', a);
    ok(!/R\s?\d/.test(sent[0].html + sent[0].body), 'the e-mail holds no amounts');
    a = await alerts.sendCompanyAlert(CO, { send: stub });
    ok(a.status === 'already_done' && sent.length === 1, 'once per week only');
    r = await call(owner, 'PUT', '/api/insights/forecast/settings', { min_cash: -1e12 });
    a = await alerts.sendCompanyAlert(CO, { send: stub, force: true });
    ok(a.status === 'nothing_low' && sent.length === 1, 'nothing sent when the forecast stays above the minimum');

    // ── commentary ──
    const now = new Date();
    const py = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear(), pm = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
    const from = `${py}-${pad(pm)}-01`, to = `${py}-${pad(pm)}-${pad(new Date(Date.UTC(py, pm, 0)).getUTCDate())}`;
    r = await call(owner, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    const cm = r.body.commentary;
    ok(r.body.finance.available ? cm && cm.available && cm.facts.length > 0 : cm && !cm.available, 'overview carries the rules commentary', cm);
    if (cm && cm.available) {
      ok(cm.facts.some(f => f.key === 'net_profit'), 'a net-profit fact is always there');
      const { rows: crow } = await pg.query('SELECT id, ai_status FROM insights_commentary WHERE company_id = $1 AND id > $2 ORDER BY id DESC LIMIT 1', [CO, commentaryFrom]);
      if (require(B + '/shared/services/localAiQueue').enabled()) {
        ok(crow.length === 1 && cm.rewriteStatus === 'queued', 'local AI on: one rewrite queued for this period', crow);
        const job = { ref_id: crow[0].id, company_id: CO };
        const bad = await commentary.complete(job, { fields: { text: 'Revenue will reach R9,999,999 next month.' }, model: 'e2e' });
        ok(bad.status === 'blocked', 'a rewrite with a number not in the facts is blocked');
        const goodText = cm.facts.map(f => f.text).join(' ');
        const good = await commentary.complete(job, { fields: { text: goodText }, model: 'e2e' });
        ok(good.status === 'done', 'a rewrite with only the facts\' numbers is accepted');
        r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
        ok(r.body.commentary.rewrite && r.body.commentary.rewrite.text === goodText, 'owner_viewer sees the checked rewrite');
        await pg.query(`UPDATE local_ai_jobs SET status = 'done', done_at = NOW(), updated_at = NOW() WHERE kind = 'insights_commentary' AND company_id = $1 AND ref_id = $2 AND status = 'queued'`, [CO, crow[0].id]);
      } else {
        ok(crow.length === 0 && cm.rewriteStatus === 'off', 'local AI off: rules text only, nothing queued');
      }
    }

    // ── report pack: forecast + commentary frozen ──
    r = await call(ruan, 'POST', '/api/insights/packs', { title: 'E2E forecast pack', periodFrom: from, periodTo: to, sections: { finance: true, sales: false, people: false, fleet: false, forecast: true }, sectionNotes: { forecast: 'E2E note on the forecast' } });
    ok(r.status === 201, 'pack with the forecast section created', r.body);
    packId = r.body.pack && r.body.pack.id;
    r = await call(ruan, 'POST', `/api/insights/packs/${packId}/publish`, { notify: false });
    ok(r.status === 200, 'pack published', r.body);
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}`);
    const snap = r.body.pack && r.body.pack.snapshot;
    ok(snap && snap.forecast && snap.forecast.available && snap.forecast.cash13.weeks.length === 13 && snap.forecast.threeWay.months.length === 12, 'pack froze the 13-week + 3-way forecast');
    ok(snap.forecast.cash13.rows.manual.some(m => m.label === 'E2E bank loan'), 'frozen forecast includes the own lines (base)');
    ok(snap.commentary && (snap.commentary.available === !!(cm && cm.available)), 'pack froze the commentary');
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf') && Buffer.from(r.body).slice(0, 5).toString() === '%PDF-', 'pack PDF with the forecast renders');
    await call(ruan, 'POST', `/api/insights/packs/${packId}/withdraw`, { reason: 'E2E test pack' });

    // ── group forecast (51 + 61) ──
    r = await call(ruan, 'POST', '/api/insights/groups', { name: 'E2E Forecast Group', parentCompanyId: CO, members: [{ companyId: CO2, ownershipPct: 70 }] });
    ok(r.status === 201, 'test group 51 + 61 created', r.body);
    groupId = r.body.group && r.body.group.id;
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/forecast`);
    const g = r.body.cash13;
    const c61 = await forecast.companyCash13(CO2, { scenario: 'base', excludeLinked: new Set([CO, CO2]) });
    const c51 = await forecast.companyCash13(CO, { scenario: 'base', excludeLinked: new Set([CO, CO2]) });
    ok(r.status === 200 && g.available && near(g.openingCash, r2((c51.available ? c51.openingCash : 0) + (c61.available ? c61.openingCash : 0))), 'group opening cash = 51 + 61 at 100%', [g && g.openingCash, c51.openingCash, c61.openingCash]);
    ok(near(g.totals.closing, r2((c51.available ? c51.totals.closing : 0) + (c61.available ? c61.totals.closing : 0))), 'group closing = sum of the companies (own lines included)');
    // Phase 7 (f161284) added group low-cash e-mails on purpose — the full send
    // path is covered by insights_groups_p7_e2e.js; here only: the setting saves.
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}/forecast/settings`, { alerts_enabled: true });
    ok(r.status === 200 && r.body.settings && r.body.settings.alerts_enabled === true, 'group low-cash e-mail can be switched on (phase 7)', r.body);
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/forecast/lines`, { label: 'E2E group loan', kind: 'loan_in', amount: 50000, start_date: inDays(5) });
    ok(r.status === 201, 'group line added');
    const gLine = r.body.line && r.body.line.id;
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/forecast`);
    ok(near(r.body.cash13.totals.closing, r2(g.totals.closing + 50000)), 'group line counted once at group level');
    r = await call(owner, 'POST', `/api/insights/groups/${groupId}/forecast/lines`, { label: 'x', kind: 'loan_in', amount: 1, start_date: inDays(5) });
    ok(r.status === 403 || r.status === 404, "a client's own owner cannot change the group forecast");
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs`, { title: 'E2E group forecast pack', periodFrom: from, periodTo: to });
    gPackId = r.body.pack && r.body.pack.id;
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gPackId}/publish`, { notify: false });
    ok(r.status === 200 && r.body.pack.snapshot.forecast && r.body.pack.snapshot.forecast.available, 'group pack froze the group cash forecast', r.body.pack && r.body.pack.snapshot && r.body.pack.snapshot.forecast);
    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/packs/${gPackId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf'), 'group pack PDF renders');
    await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gPackId}/withdraw`, { reason: 'E2E test pack' });
    await call(ruan, 'DELETE', `/api/insights/groups/${groupId}/forecast/lines/${gLine}`);
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.message);
  } finally {
    // restore 51: no settings row, own lines removed (kept, logged), alert log + commentary rows of this run gone
    try {
      const { rows: left } = await pg.query('SELECT id FROM insights_forecast_lines WHERE company_id = $1 AND deleted_at IS NULL', [CO]);
      for (const l of left) await forecast.removeLine({ companyId: CO }, { userId: 1, fullName: 'E2E cleanup' }, l.id);
      await pg.query('DELETE FROM insights_forecast_settings WHERE company_id = $1', [CO]);
      await pg.query('DELETE FROM insights_forecast_alert_log WHERE company_id = $1 AND id > $2', [CO, alertFrom]);
      await pg.query(`DELETE FROM local_ai_jobs WHERE kind = 'insights_commentary' AND company_id = $1 AND ref_id IN (SELECT id FROM insights_commentary WHERE company_id = $1 AND id > $2)`, [CO, commentaryFrom]);
      await pg.query('DELETE FROM insights_commentary WHERE company_id = $1 AND id > $2', [CO, commentaryFrom]);
      if (groupId) await call(ruan, 'POST', `/api/insights/groups/${groupId}/active`, { active: false });
      if (viewerId) {
        await supabase.from('users').update({ is_active: false }).eq('id', viewerId);
        await supabase.from('user_company_access').update({ is_active: false }).eq('user_id', viewerId).eq('company_id', CO);
      }
      const { rows: [after] } = await pg.query(
        `SELECT (SELECT COUNT(*) FROM insights_forecast_settings WHERE company_id = $1)::int AS s, (SELECT COUNT(*) FROM insights_forecast_lines WHERE company_id = $1 AND deleted_at IS NULL)::int AS l`, [CO]);
      ok(after.s === 0 && after.l === 0, '51 restored: no settings, no active lines');
    } catch (e) { fail++; console.log('  ✘ cleanup:', e.message); }
    await pg.end(); srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
