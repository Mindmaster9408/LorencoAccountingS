// Insights Phase 3b E2E — key ratios, targets, alerts. WRITES IN COMPANY 51 ONLY (Rule H1).
// Sets targets/settings on 51 and restores them (no targets, all KPIs on, alerts off) at the end.
// Leaves: the KPI change log (append-only by design) and one withdrawn test pack. The alert
// e-mail is tested with a STUB sender — no real e-mail. Its log rows for 51 are removed at the end.
// Re-uses the owner_viewer test login and deactivates it again. Fictional values only.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const { fetchFyStartMonth } = require(B + '/modules/accounting/services/glReportData');
const alerts = require(B + '/modules/insights/services/kpiAlertService');

const CO = 51;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m, detail) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, detail !== undefined ? '\n      ' + JSON.stringify(detail).slice(0, 400) : ''); } };
const pad = n => String(n).padStart(2, '0');
const near = (a, b, tol = 0.051) => a != null && b != null && Math.abs(a - b) <= tol;

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null, fyStart = null, alertLogFrom = 0, packId = null;
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  try {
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

    // the period = last full month (same month the alert evaluates)
    const now = new Date();
    const py = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear(), pm = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
    const from = `${py}-${pad(pm)}-01`, to = `${py}-${pad(pm)}-${pad(new Date(Date.UTC(py, pm, 0)).getUTCDate())}`;
    const days = new Date(Date.UTC(py, pm, 0)).getUTCDate();
    const sm = await fetchFyStartMonth(CO);
    fyStart = `${pm >= sm ? py : py - 1}-${pad(sm)}-01`;
    const { rows: existing } = await pg.query('SELECT COUNT(*)::int AS n FROM insights_kpi_targets WHERE company_id = $1', [CO]);
    if (existing[0].n) throw new Error(`51 already has ${existing[0].n} KPI target(s) — not touching them`);
    const { rows: mx } = await pg.query('SELECT COALESCE(MAX(id), 0) AS m FROM insights_kpi_alert_log');
    alertLogFrom = Number(mx[0].m);

    // ── values = the dashboard's own figures ──
    let r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    const ov = r.body, kp = ov.kpis;
    ok(kp && kp.available && kp.items.length > 0, 'overview carries key ratios', kp && kp.reason);
    const item = k => kp.items.find(i => i.key === k);
    const fk = ov.finance && ov.finance.kpis;
    ok(item('gross_margin_pct') && near(item('gross_margin_pct').value, fk.grossMarginPct.value), 'gross margin = the finance card', [item('gross_margin_pct'), fk && fk.grossMarginPct]);
    ok(fk.revenue.value > 0 ? near(item('net_margin_pct').value, Math.round(fk.netProfit.value / fk.revenue.value * 1000) / 10) : item('net_margin_pct').value === null,
      'net margin = net profit ÷ revenue from the cards');
    ok(fk.revenue.value > 0 ? item('debtor_days').value === Math.round(fk.debtors.value / fk.revenue.value * days) : item('debtor_days').value === null,
      'debtor days = debtors ÷ revenue × days from the cards', item('debtor_days'));
    ok(item('gross_margin_pct').series && item('gross_margin_pct').series.length === 12, '12-month sparkline series');
    ok(kp.items.every(i => i.status === 'none' || i.status === 'na'), 'no targets yet → no traffic lights');
    ok(!kp.items.some(i => i.source === 'sales') || (ov.sales && ov.sales.available), 'retail KPIs only when there are till sales');

    // ── access ──
    r = await call(viewer, 'GET', `/api/insights/kpis/config?fyStart=${fyStart}`);
    ok(r.status === 200 && r.body.canManage === false && r.body.kpis.length >= 19, 'owner_viewer reads the targets', r.body.kpis && r.body.kpis.length);
    r = await call(viewer, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: 1 }] });
    ok(r.status === 403, 'owner_viewer cannot set targets');
    r = await call(shop, 'GET', '/api/insights/kpis/config');
    ok(r.status === 403, 'store_manager cannot see targets');
    r = await call(viewer, 'GET', '/api/insights/context');
    ok(r.body.permissions && r.body.permissions.manageTargets === false, 'context: owner_viewer does not manage targets');

    // ── validation ──
    r = await call(owner, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: 40, warning: 45 }] });
    ok(r.status === 400, 'warning level on the wrong side of the target refused');
    r = await call(owner, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'made_up', target: 1 }] });
    ok(r.status === 400, 'unknown KPI refused');
    r = await call(owner, 'PUT', '/api/insights/kpis/config', { fyStart, alerts: { enabled: true, recipients: ['not-an-email'], day: 5 } });
    ok(r.status === 400, 'bad alert e-mail refused');
    r = await call(owner, 'PUT', '/api/insights/kpis/config', { fyStart: `${py}-${pad(sm === 12 ? 1 : sm + 1)}-01`, targets: [] });
    ok(r.status === 400, 'targets must use the company FY start');

    // ── targets → traffic lights ──
    const gm = item('gross_margin_pct').value;
    r = await call(owner, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: gm - 1, warning: gm - 5 }] });
    ok(r.status === 200 && r.body.changed === 1, "client's own business_owner sets a target (Ruan's decision)", r.body);
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    ok(r.body.kpis.items.find(i => i.key === 'gross_margin_pct').status === 'green', 'value above target → green');
    await call(ruan, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: gm + 10, warning: gm - 0.5 }] });
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    ok(r.body.kpis.items.find(i => i.key === 'gross_margin_pct').status === 'amber', 'value in the warning band → amber');
    const dd = item('debtor_days').value;
    const lowerKey = dd != null ? 'debtor_days' : 'opex_ratio_pct';
    const lowerVal = dd != null ? dd : item('opex_ratio_pct').value;
    await call(ruan, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: gm + 10, warning: gm + 5 }, { key: lowerKey, target: lowerVal - 10, warning: lowerVal - 5 }] });
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    const st = k => r.body.kpis.items.find(i => i.key === k).status;
    ok(st('gross_margin_pct') === 'red' && st(lowerKey) === 'red', 'higher-is-better and lower-is-better both go red', [st('gross_margin_pct'), st(lowerKey)]);

    // ── switch a KPI off ──
    r = await call(ruan, 'PUT', '/api/insights/kpis/config', { fyStart, enabled: { interest_cover: false } });
    ok(r.status === 200 && r.body.kpis.find(k => k.key === 'interest_cover').enabled === false, 'KPI switched off');
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    ok(!r.body.kpis.items.some(i => i.key === 'interest_cover'), 'switched-off KPI is not on the dashboard');

    // ── change log + DB guard ──
    r = await call(viewer, 'GET', '/api/insights/kpis/changes');
    const ev = (r.body.changes || []).filter(c => new Date(c.created_at) > new Date(Date.now() - 10 * 60000))
      .reduce((a, c) => { a[c.event] = (a[c.event] || 0) + 1; return a; }, {});
    ok(ev.target >= 4 && ev.settings >= 1, 'change log records targets and settings', ev);
    await pg.query('BEGIN');
    try { await pg.query('DELETE FROM insights_kpi_changes WHERE company_id = $1', [CO]); ok(false, 'DB trigger blocks deleting the KPI change log'); }
    catch (e) { ok(/audit trail/.test(e.message), 'DB trigger blocks deleting the KPI change log'); }
    await pg.query('ROLLBACK');

    // ── alerts ──
    r = await call(ruan, 'PUT', '/api/insights/kpis/config', { fyStart, alerts: { enabled: true, recipients: ['kpi.alert.e2e@example.test'], day: 1 } });
    ok(r.status === 200 && r.body.settings.alertsEnabled === true, 'alerts switched on with a fictional recipient');
    r = await call(viewer, 'POST', '/api/insights/kpis/alerts/preview', {});
    ok(r.status === 403, 'owner_viewer cannot preview alerts');
    r = await call(ruan, 'POST', '/api/insights/kpis/alerts/preview', {});
    ok(r.status === 200 && r.body.red.includes('Gross margin') && r.body.wouldSend === true, 'preview lists the red KPIs (nothing sent)', r.body);
    const sent = [];
    const stub = async m => { sent.push(m); return { success: true }; };
    let a = await alerts.sendCompanyAlert(CO, { send: stub });
    ok(a.status === 'sent' && sent.length === 1 && sent[0].to === 'kpi.alert.e2e@example.test', 'alert sent once to the recipient (stub)', a);
    ok(!/\d+(\.\d+)?%|R\s?\d/.test(sent[0].body) && sent[0].body.includes('Gross margin'), 'alert names the KPI, holds no figures');
    a = await alerts.sendCompanyAlert(CO, { send: stub });
    ok(a.status === 'already_done' && sent.length === 1, 'second run in the same month does nothing');

    // ── pack freezes only KPIs of the chosen sections ──
    r = await call(ruan, 'POST', '/api/insights/packs', { title: 'E2E KPI pack', periodFrom: from, periodTo: to, sections: { finance: true, sales: false, people: false, fleet: false } });
    packId = r.body.pack && r.body.pack.id;
    r = await call(ruan, 'POST', `/api/insights/packs/${packId}/publish`, { notify: false });
    const fk2 = r.body.pack && r.body.pack.snapshot.kpis;
    ok(fk2 && fk2.available && fk2.items.every(i => i.source === 'finance') && fk2.items.find(i => i.key === 'gross_margin_pct').status === 'red',
      'pack froze the finance KPIs with their status', fk2 && fk2.items.map(i => i.key));
    await call(ruan, 'PUT', '/api/insights/kpis/config', { fyStart, targets: [{ key: 'gross_margin_pct', target: null }] });
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}`);
    ok(r.body.pack.snapshot.kpis.items.find(i => i.key === 'gross_margin_pct').status === 'red', 'pack keeps its frozen status after the target changes');
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf'), 'pack PDF with key ratios downloads');
    await call(ruan, 'POST', `/api/insights/packs/${packId}/withdraw`, { reason: 'E2E test pack' });
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  } finally {
    // restore 51: no targets, all KPIs on, alerts off; remove this run's alert log rows
    if (fyStart) {
      await pg.query('DELETE FROM insights_kpi_targets WHERE company_id = $1', [CO]).catch(() => {});
      await pg.query(`UPDATE insights_kpi_settings SET disabled_kpis = '{}', alerts_enabled = FALSE, alert_recipients = '{}', alert_day = 5 WHERE company_id = $1`, [CO]).catch(() => {});
      await pg.query('DELETE FROM insights_kpi_alert_log WHERE company_id = $1 AND id > $2', [CO, alertLogFrom]).catch(() => {});
      console.log('  (51 restored: no targets, all KPIs on, alerts off)');
    }
    if (viewerId) {
      await supabase.from('user_company_access').update({ is_active: false }).eq('user_id', viewerId).eq('company_id', CO);
      await supabase.from('users').update({ is_active: false }).eq('id', viewerId);
      console.log('  (test login deactivated)');
    }
    await pg.end(); srv.close();
    console.log(`\nRESULT ${pass}/${pass + fail}`);
    process.exit(fail ? 1 : 0);
  }
})();
