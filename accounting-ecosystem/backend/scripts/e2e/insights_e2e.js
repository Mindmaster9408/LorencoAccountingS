// Insights metrics E2E — same middleware chain as server.js. Company 51 for writes-free checks; group = read-only.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL; // Leo pool → same Supabase Postgres as on Render (local DATABASE_URL is another DB)
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { payrollTotals } = require(B + '/modules/insights/services/peopleFleetSections');
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, companyId, role, sa) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/insights`;
  const get = (t, path) => fetch(base + path, { headers: { Authorization: 'Bearer ' + t } }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  try {
    const owner = tok(36, 51, 'business_owner');
    let r = await get(owner, '/overview?from=2025-12-01&to=2026-12-01');
    ok(r.status === 200, 'overview 200 for owner in 51');
    const pp = r.body.people, fl = r.body.fleet;
    ok(pp && pp.available && pp.headcount >= 1, `people section (headcount ${pp && pp.headcount})`);
    ok(pp && pp.payroll && Array.isArray(pp.payroll.trend.months) && pp.payroll.trend.months.length >= 12, 'payroll block + 12-month trend');
    ok(pp && pp.hr && pp.hr.counts && typeof pp.hr.counts.expired === 'number', `HR attention counts (${JSON.stringify(pp && pp.hr && pp.hr.counts)})`);
    ok(fl && fl.available && fl.runningCosts.value > 0, `fleet section, running costs R${fl && fl.runningCosts.value}`);
    ok(fl && Array.isArray(fl.trend) && fl.breakdown.total === fl.runningCosts.value, 'fleet breakdown adds up');
    ok(r.body.finance && r.body.sales, 'finance + sales sections still present');

    // role limits: cashier cannot open Insights data sections; store_manager: no payroll, sees fleet
    r = await get(tok(37, 51, 'store_manager'), '/overview?from=2025-12-01&to=2026-12-01');
    ok(r.status === 200 && r.body.people.available === false && r.body.people.reason === 'no_permission', 'store_manager: no people/payroll section');
    ok(r.body.fleet.available === true, 'store_manager: fleet visible');

    // group: non-super owner with one company
    r = await get(owner, '/group?candidatesOnly=1');
    ok(r.status === 200 && r.body.candidates.length === 1, 'owner of one company: 1 candidate (Group button hidden)');

    // group: super admin over own memberships (read-only)
    const ruan = tok(1, 51, 'business_owner', true);
    r = await get(ruan, '/group?candidatesOnly=1');
    const ids = (r.body.candidates || []).map(c => c.companyId).sort((a, b) => a - b);
    ok(JSON.stringify(ids) === JSON.stringify([1, 2, 7, 38, 51]), 'super admin candidates = own memberships ' + JSON.stringify(ids));
    r = await get(ruan, '/group?from=2026-03-01&to=2026-11-30&companies=2,7,999');
    ok(r.status === 200 && r.body.companies.length === 2, 'group limited to chosen companies (999 ignored)');
    const c7 = (r.body.companies || []).find(c => c.companyId === 7), c2 = (r.body.companies || []).find(c => c.companyId === 2);
    const p7 = (await payrollTotals(7, '2026-03-01', '2026-11-30')).totals.costToCompany;
    const p2 = (await payrollTotals(2, '2026-03-01', '2026-11-30')).totals.costToCompany;
    ok(c7 && c7.payrollCost === p7, 'company 7 group payroll = Paytime-rule total');
    ok(c2 && c2.payrollCost === p2, 'company 2 group payroll = Paytime-rule total');
    ok(r.body.totals.payrollCost === Math.round((p7 + p2) * 100) / 100, 'group total = sum');
    ok(c7 && c7.revenue != null && c7.cash != null, `company 7 Leo figures present (revenue R${c7 && c7.revenue})`);
    ok(Array.isArray(r.body.notes) && /not eliminated/.test(r.body.notes[0]), 'intercompany note present');
    r = await get(ruan, '/group?from=2026-12-01&to=2026-11-01');
    ok(r.status === 400, 'bad range refused');
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally { console.log(`\nRESULT ${pass}/${pass + fail}`); srv.close(); process.exit(fail ? 1 : 0); }
})();
