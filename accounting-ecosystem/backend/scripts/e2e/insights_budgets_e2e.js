// Insights Phase 3 E2E — budgets + budget vs actual. WRITES IN COMPANY 51 ONLY (Rule H1).
// Creates a budget for 51's CURRENT financial year, checks it against Leo's actuals, freezes it in a
// report pack, then deletes the budget. Leaves: the budget change log (append-only by design) and one
// withdrawn test pack. Re-uses the deactivated owner_viewer test login (user e2e_owner_viewer_51) and
// deactivates it again at the end. Fictional amounts only.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const { fetchFyStartMonth } = require(B + '/modules/accounting/services/glReportData');

const CO = 51;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m, detail) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, detail !== undefined ? '\n      ' + JSON.stringify(detail).slice(0, 400) : ''); } };
const pad = n => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m 1-12
const near = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.01;

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null, budgetId = null;
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  try {
    // ── logins ──
    const { data: u } = await supabase.from('users').select('id').eq('username', 'e2e_owner_viewer_51').maybeSingle();
    if (u) {
      viewerId = u.id;
      await supabase.from('users').update({ is_active: true, role: 'owner_viewer' }).eq('id', viewerId);
      await supabase.from('user_company_access').update({ is_active: true, role: 'owner_viewer' }).eq('user_id', viewerId).eq('company_id', CO);
    }
    ok(!!viewerId, 'owner_viewer test login available (run insights_packs_e2e.js once first)');
    const viewer = tok(viewerId, 'owner_viewer', false, 'E2E Owner Viewer');
    const owner = tok(36, 'business_owner', false, 'Client owner');   // direct business_owner of 51
    const shop = tok(37, 'store_manager');

    // ── which financial year ──
    const sm = await fetchFyStartMonth(CO);
    const now = new Date();
    const fyYear = (now.getUTCMonth() + 1) >= sm ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const fyStart = `${fyYear}-${pad(sm)}-01`;
    const { rows: clash } = await pg.query('SELECT id FROM insights_budgets WHERE company_id = $1 AND fy_start = $2 AND segment_value_id IS NULL', [CO, fyStart]);
    if (clash.length) throw new Error(`51 already has a whole-company budget for ${fyStart} (id ${clash[0].id}) — not touching it`);

    // ── access ──
    let r = await call(viewer, 'GET', '/api/insights/budgets');
    ok(r.status === 200 && r.body.canManage === false, 'owner_viewer can list budgets, cannot manage', r.body);
    r = await call(viewer, 'POST', '/api/insights/budgets', { fyStart });
    ok(r.status === 403, 'owner_viewer cannot create a budget');
    r = await call(shop, 'GET', '/api/insights/budgets');
    ok(r.status === 403, 'store_manager cannot see budgets');
    r = await call(viewer, 'GET', '/api/insights/context');
    ok(r.body.permissions && r.body.permissions.viewBudgets === true && r.body.permissions.manageBudgets === false, 'context: owner_viewer views, does not manage budgets');

    // ── create ──
    r = await call(owner, 'POST', '/api/insights/budgets', { fyStart: `${fyYear}-${pad(sm === 12 ? 1 : sm + 1)}-01` });
    ok(r.status === 400, 'a budget must start in the company\'s FY start month');
    r = await call(owner, 'POST', '/api/insights/budgets', { fyStart, segmentValueId: 999999 });
    ok(r.status === 400, 'a foreign segment is refused');
    r = await call(owner, 'POST', '/api/insights/budgets', { fyStart, name: 'E2E budget' });
    ok(r.status === 201 && r.body.budget.id, "client's own business_owner creates a budget (Ruan's decision)", r.body);
    budgetId = r.body.budget.id;
    const months = r.body.budget.months;
    r = await call(ruan, 'POST', '/api/insights/budgets', { fyStart });
    ok(r.status === 409, 'second whole-company budget for the same year refused');

    // ── capture ──
    r = await call(ruan, 'GET', `/api/insights/budgets/${budgetId}`);
    const accounts = r.body.accounts || [];
    const rev = accounts.find(a => a.section === 'operating_income' && a.active);
    const exp = accounts.find(a => a.section === 'operating_expense' && a.active);
    ok(rev && exp, 'budget offers income and expense accounts', accounts.length);
    const cells = [];
    for (let i = 0; i < 12; i++) { cells.push({ accountId: rev.id, monthIndex: i, amount: 10000 }); cells.push({ accountId: exp.id, monthIndex: i, amount: 4000 }); }
    r = await call(viewer, 'PUT', `/api/insights/budgets/${budgetId}`, { cells });
    ok(r.status === 403, 'owner_viewer cannot save amounts');
    r = await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells, name: 'E2E budget (renamed)' });
    ok(r.status === 200 && r.body.changed === 24 && r.body.renamed === true && r.body.lines.length === 24, '24 cells saved + renamed', r.body.changed);
    r = await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells });
    ok(r.status === 200 && r.body.changed === 0, 'saving the same amounts again changes nothing');
    const { rows: foreign } = await pg.query("SELECT id FROM accounts WHERE company_id <> $1 AND type = 'income' LIMIT 1", [CO]);
    r = await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells: [{ accountId: foreign[0].id, monthIndex: 0, amount: 1 }] });
    ok(r.status === 400, "another company's account is refused");
    r = await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells: [{ accountId: rev.id, monthIndex: 0, amount: 'abc' }] });
    ok(r.status === 400, 'a non-number is refused');

    r = await call(viewer, 'GET', `/api/insights/budgets/${budgetId}/last-year`);
    ok(r.status === 403, "owner_viewer cannot load last year's figures (capture tool)");
    r = await call(ruan, 'GET', `/api/insights/budgets/${budgetId}/last-year`);
    ok(r.status === 200 && r.body.months.length === 12 && r.body.months[0] === months[0].replace(/^\d{4}/, y => String(+y - 1)), "last year's actuals cover the previous 12 months", r.body.months);

    // ── DB guards ──
    await pg.query('BEGIN');
    try {
      await pg.query('UPDATE insights_budget_changes SET new_amount = 1 WHERE budget_id = $1', [budgetId]);
      ok(false, 'DB trigger blocks editing the change log');
    } catch (e) { ok(/audit trail/.test(e.message), 'DB trigger blocks editing the change log'); }
    await pg.query('ROLLBACK');
    await pg.query('BEGIN');
    try {
      await pg.query('DELETE FROM insights_budget_changes WHERE budget_id = $1', [budgetId]);
      ok(false, 'DB trigger blocks deleting the change log');
    } catch (e) { ok(/audit trail/.test(e.message), 'DB trigger blocks deleting the change log'); }
    await pg.query('ROLLBACK');
    await pg.query('BEGIN');
    try {
      await pg.query('INSERT INTO insights_budget_lines (budget_id, company_id, account_id, month_index, amount) VALUES ($1, $2, $3, 0, 1)', [budgetId, CO, foreign[0].id]);
      ok(false, "DB refuses a line on another company's account");
    } catch (e) { ok(/same company/.test(e.message), "DB refuses a line on another company's account"); }
    await pg.query('ROLLBACK');

    // ── dashboard: budget vs actual ──
    // a month inside the FY that has started: the previous full month if it is in this FY, else the current month
    let mi = months.findIndex(m => m === `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`);
    if (mi > 0) mi -= 1;
    const [y, m] = months[mi].split('-').map(Number);
    const from = `${months[mi]}-01`, to = `${months[mi]}-${pad(lastDay(y, m))}`;
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    const fb = r.body.finance && r.body.finance.budget;
    ok(fb && near(fb.revenue.budget, 10000) && near(fb.netProfit.budget, 6000) && fb.prorated === false && fb.coverage === 1, 'dashboard: full-month budget (revenue 10 000, net 6 000)', fb);
    ok(fb && near(fb.revenue.actual, r.body.finance.kpis.revenue.value) && near(fb.netProfit.actual, r.body.finance.kpis.netProfit.value), 'dashboard: budget "actual" = the dashboard\'s own Leo figures');
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${months[mi]}-15`);
    const half = r.body.finance && r.body.finance.budget;
    ok(half && near(half.revenue.budget, Math.round(10000 * 15 / lastDay(y, m) * 100) / 100) && half.prorated === true, 'dashboard: part-month budget pro-rated by days', half && half.revenue);
    ok(r.body.finance.budget.trend.revenue.filter(v => v === 10000).length >= 1, 'dashboard trend carries the monthly budget line');

    // ── per-budget comparison ──
    r = await call(viewer, 'GET', `/api/insights/budgets/${budgetId}/vs-actual?through=${mi}`);
    const sumRev = r.body.summary && r.body.summary.find(s => s.key === 'operatingIncome');
    const sumNp = r.body.summary && r.body.summary.find(s => s.key === 'netProfit');
    ok(r.status === 200 && near(sumRev.ytd.budget, 10000 * (mi + 1)) && near(sumRev.fullYearBudget, 120000), 'vs-actual: budget to date and full year', sumRev && sumRev.ytd);
    const ytdTo = to;
    const ov = await call(ruan, 'GET', `/api/insights/overview?from=${months[0]}-01&to=${ytdTo}`);
    ok(near(sumRev.ytd.actual, ov.body.finance.kpis.revenue.value) && near(sumNp.ytd.actual, ov.body.finance.kpis.netProfit.value),
      'vs-actual: actual to date = Leo P&L for the same dates (parity)', { vs: sumRev.ytd.actual, leo: ov.body.finance.kpis.revenue.value });
    r = await call(viewer, 'GET', `/api/insights/budgets/${budgetId}/vs-actual?through=12`);
    ok(r.status === 400, 'vs-actual refuses a month outside 0–11');

    r = await call(viewer, 'GET', `/api/insights/budgets/${budgetId}/changes`);
    const ev = (r.body.changes || []).reduce((a, c) => { a[c.event] = (a[c.event] || 0) + 1; return a; }, {});
    ok(ev.line === 24 && ev.created === 1 && ev.renamed === 1, 'change log: created + renamed + 24 cells', ev);

    // ── report pack freezes the budget ──
    r = await call(ruan, 'POST', '/api/insights/packs', { title: 'E2E budget pack', periodFrom: from, periodTo: to, sections: { finance: true, sales: false, people: false, fleet: false } });
    const packId = r.body.pack && r.body.pack.id;
    r = await call(ruan, 'POST', `/api/insights/packs/${packId}/publish`, { notify: false });
    const frozen = r.body.pack && r.body.pack.snapshot.finance.budget;
    ok(frozen && near(frozen.revenue.budget, 10000), 'published pack froze the budget figures', frozen && frozen.revenue);
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf'), 'pack PDF with budget block downloads');

    // ── clearing cells ──
    r = await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells: [{ accountId: exp.id, monthIndex: 0, amount: null }] });
    ok(r.status === 200 && r.body.changed === 1 && r.body.lines.length === 23, 'clearing a cell deletes that line');

    // budget edited after publishing: the pack keeps its frozen figures
    await call(ruan, 'PUT', `/api/insights/budgets/${budgetId}`, { cells: [{ accountId: rev.id, monthIndex: mi, amount: 55555 }] });
    r = await call(viewer, 'GET', `/api/insights/packs/${packId}`);
    ok(near(r.body.pack.snapshot.finance.budget.revenue.budget, 10000), 'pack keeps its frozen budget after the budget changes');
    await call(ruan, 'POST', `/api/insights/packs/${packId}/withdraw`, { reason: 'E2E test pack' });

    // ── delete ──
    r = await call(viewer, 'DELETE', `/api/insights/budgets/${budgetId}`);
    ok(r.status === 403, 'owner_viewer cannot delete a budget');
    r = await call(owner, 'DELETE', `/api/insights/budgets/${budgetId}`);
    ok(r.status === 200, 'business_owner deletes the budget');
    const { rows: left } = await pg.query("SELECT event, budget_id FROM insights_budget_changes WHERE company_id = $1 AND event = 'deleted' ORDER BY id DESC LIMIT 1", [CO]);
    ok(left[0] && left[0].event === 'deleted' && left[0].budget_id === null, 'change log survives the delete (budget_id nulled)', left[0]);
    const { rows: gone } = await pg.query('SELECT COUNT(*)::int AS n FROM insights_budget_lines WHERE budget_id = $1', [budgetId]);
    ok(gone[0].n === 0, 'budget lines removed with the budget');
    budgetId = null;
    r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    ok(r.body.finance && r.body.finance.budget === null, 'dashboard has no budget line once the budget is gone');
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  } finally {
    if (budgetId) { await call(ruan, 'DELETE', `/api/insights/budgets/${budgetId}`).catch(() => {}); console.log('  (test budget deleted)'); }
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
