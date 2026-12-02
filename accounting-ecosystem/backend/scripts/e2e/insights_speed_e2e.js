// Insights Phase 6 E2E — the faster dashboard gives EXACTLY Leo's figures. READ-ONLY, sandboxes 51 + 61 only.
// For several date windows: financeAggregates() (SQL sums) → financeFromAggregates() vs the old path
// (glReportData.fetchAccountBalances = every line → aggregateLines / balanceSeries). Payroll: slim vs full
// snapshot read; the getting-started checklist. Prints pass/fail and timings only — no figures. Writes nothing.
// Usage (from accounting-ecosystem/backend): node scripts/e2e/insights_speed_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const { supabase } = require(B + '/config/database');
const { fetchAccountBalances, aggregateLines } = require(B + '/modules/accounting/services/glReportData');
const { classifyAccountBalance, buildProfitLossTotals, aggregateLinesByMonth, monthRangeLabels } = require(B + '/modules/accounting/services/profitLossService');
const { financeAggregates } = require(B + '/modules/insights/services/financeData');
const O = require(B + '/modules/insights/services/overviewService');
const { _internal: P } = require(B + '/modules/insights/services/peopleFleetSections');
const { fetchAllRows } = require(B + '/modules/payroll/services/fetchAllRows');

let pass = 0, fail = 0; const ok = (c, m, d) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, d !== undefined ? '\n      ' + JSON.stringify(d).slice(0, 300) : ''); } };
const round = o => JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v instanceof Map ? Object.fromEntries(v) : v));
const pad = x => String(x).padStart(2, '0');

async function oldPath(co, w) {
  const monthKeys = monthRangeLabels(w.trendFrom, w.to);
  const pl = async (f, t) => {
    const { accounts, lines } = await fetchAccountBalances(co, { fromDate: f, toDate: t, types: ['income', 'expense'] });
    const agg = aggregateLines(lines);
    const entries = accounts.map(a => classifyAccountBalance(a, agg[a.id]));
    return { totals: buildProfitLossTotals(entries).totals, entries };
  };
  const bal = async (asOf, series) => {
    const { accounts, lines } = await fetchAccountBalances(co, { asOfDate: asOf, types: ['asset', 'liability'] });
    const g = O._internal.balanceGroups(accounts, aggregateLines(lines));
    if (series) g.series = O._internal.balanceSeries(accounts, lines, monthKeys);
    return g;
  };
  const trend = await fetchAccountBalances(co, { fromDate: w.trendFrom, toDate: w.to, types: ['income', 'expense'] });
  return { curD: await pl(w.from, w.to), prevD: await pl(w.cfrom, w.cto), balNow: await bal(w.to, true), balPrev: await bal(w.cto, false),
    monthly: O._internal.monthlyTotals(trend.accounts, aggregateLinesByMonth(trend.lines), monthKeys) };
}

(async () => {
  const { data: cos } = await supabase.from('companies').select('id, company_name').in('id', [51, 61]);
  if ((cos || []).length !== 2 || !cos.every(c => /TEST/.test(c.company_name))) { console.log('51 and 61 must be TEST sandboxes'); process.exit(1); }
  const now = new Date(); const y = now.getUTCFullYear(), m = now.getUTCMonth();
  const lm = { from: `${m === 0 ? y - 1 : y}-${pad(m === 0 ? 12 : m)}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
  const windows = [
    ['last month', lm.from, lm.to],
    ['last 12 months', `${y - 1}-${pad(m + 1)}-01`, lm.to],
    ['mid-month range', `${lm.from.slice(0, 8)}11`, `${lm.from.slice(0, 8)}25`],
  ];
  for (const co of [51, 61]) {
    for (const [label, from, to] of windows) {
      const cmp = O._internal.comparisonPeriod(from, to);
      const w = { from, to, cfrom: cmp.from, cto: cmp.to, trendFrom: O._internal.trendStart(to) };
      const keys = monthRangeLabels(w.trendFrom, w.to);
      let s = Date.now();
      const fa = await financeAggregates(co, w);
      const a = O._internal.financeFromAggregates(fa, keys);
      const tNew = Date.now() - s;
      s = Date.now();
      const b = await oldPath(co, w);
      const tOld = Date.now() - s;
      const same = round(a.curD.totals) === round(b.curD.totals) && round(a.prevD.totals) === round(b.prevD.totals)
        && round({ ...a.balNow, series: undefined }) === round({ ...b.balNow, series: undefined }) && round(a.balPrev) === round(b.balPrev)
        && round(a.balNow.series) === round(b.balNow.series)
        && round(O._internal.monthlyTotals(a.plAccounts, a.linesByMonth, keys)) === round(b.monthly)
        && round(a.curD.entries.map(e => [e.id, e.balance]).sort()) === round(b.curD.entries.map(e => [e.id, e.balance]).sort());
      ok(same, `company ${co}, ${label}: new = Leo's own path (P&L, entries, balances, month-ends, trend) — new ${tNew} ms, old ${tOld} ms`);
    }
    // payroll: slim vs full snapshot read
    const q = fields => fetchAllRows(() => supabase.from('payroll_snapshots').select(fields).eq('company_id', co).eq('is_locked', true));
    const [full, slim] = await Promise.all([q('employee_id, period_key, calculation_output, created_at'), q(P.SNAPSHOT_FIELDS)]);
    ok(!full.error && !slim.error && round(P.summarisePayroll(full.data)) === round(P.summarisePayroll(P.fromSlim(slim.data))),
      `company ${co}: payroll totals from 6 fields = from the whole payslip (${(full.data || []).length} locked payslips)`, full.error || slim.error);
    // whole overview timing (super-admin reader, nothing queued)
    const SYS = { userId: null, role: 'super_admin', isSuperAdmin: true, fullName: 'speed e2e' };
    const s = Date.now();
    const ov = await O.buildOverview({ companyId: co, user: SYS, from: lm.from, to: lm.to, filters: {} });
    ok(ov && ov.finance, `company ${co}: whole dashboard built in ${Date.now() - s} ms`);
    const gs = await require(B + '/modules/insights/services/gettingStartedService').gettingStarted(co);
    ok(gs.total === 7 && gs.items.length === 7 && gs.done === gs.items.filter(i => i.done).length && gs.items[0].done === !!(ov.finance && ov.finance.available !== false && ov.finance.reason !== 'no_data'),
      `company ${co}: getting-started checklist ${gs.done}/${gs.total} (Leo books step matches the dashboard)`, gs.items.map(i => [i.key, i.done]));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('  ✘ crashed:', e.message); process.exit(1); });
