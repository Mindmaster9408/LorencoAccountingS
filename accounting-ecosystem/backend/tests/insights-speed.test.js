/**
 * Insights Phase 6 — speed work must not change a single figure.
 * The new path (SQL sums per account + per month → financeFromAggregates) is
 * compared with the old path (every line → aggregateLines / balanceSeries) on
 * fictional books, including a period that starts mid-month and a reversal.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const { aggregateLines } = require('../modules/accounting/services/glReportData');
const { classifyAccountBalance, buildProfitLossTotals, aggregateLinesByMonth, monthRangeLabels } = require('../modules/accounting/services/profitLossService');
const { _internal: O } = require('../modules/insights/services/overviewService');
const { _internal: FD } = require('../modules/insights/services/financeData');
const { _internal: P } = require('../modules/insights/services/peopleFleetSections');

const accounts = [
  { id: 1, code: '1000', name: 'Bank', type: 'asset', reporting_group: 'bank_cash' },
  { id: 2, code: '1100', name: 'Debtors', type: 'asset', reporting_group: 'debtors' },
  { id: 3, code: '2000', name: 'Creditors', type: 'liability', reporting_group: 'creditors' },
  { id: 4, code: '2100', name: 'Overdraft', type: 'liability', reporting_group: 'bank_cash' },
  { id: 5, code: '4000', name: 'Sales', type: 'income', sub_type: 'operating_income', reporting_group: 'operating_income' },
  { id: 6, code: '5000', name: 'Purchases', type: 'expense', sub_type: 'cost_of_sales', reporting_group: 'cost_of_sales' },
  { id: 7, code: '6000', name: 'Rent', type: 'expense', sub_type: 'operating_expense', reporting_group: 'occupancy' },
  { id: 8, code: '6900', name: 'Depreciation', type: 'expense', sub_type: 'depreciation_amort', reporting_group: 'depreciation' },
];

// fictional lines over 18 months, incl. a journal and its reversal
const lines = [];
const add = (date, acc, debit, credit) => lines.push({ account_id: acc, debit, credit, date });
for (let i = 0; i < 18; i++) {
  const d = new Date(Date.UTC(2025, 5 + i, 3 + (i % 20))).toISOString().slice(0, 10);
  const d2 = new Date(Date.UTC(2025, 5 + i, 18)).toISOString().slice(0, 10);
  add(d, 2, 1150 + i * 10, 0); add(d, 5, 0, 1000 + i * 10); add(d, 3, 0, 150);            // sale on credit (VAT simplified)
  add(d2, 1, 900, 0); add(d2, 2, 0, 900);                                                // receipt
  add(d2, 6, 400 + i, 0); add(d2, 3, 0, 400 + i);                                        // purchase
  add(d2, 7, 250, 0); add(d2, (i % 3 === 0) ? 4 : 1, 0, 250);                            // rent from bank or overdraft
  add(d2, 8, 30, 0); add(d2, 1, 0, 30);
}
add('2026-03-10', 7, 999, 0); add('2026-03-10', 1, 0, 999);     // posted …
add('2026-03-12', 7, 0, 999); add('2026-03-12', 1, 999, 0);     // … and reversed

/** What the two SQL queries in financeData.js return for these lines. */
function sqlRows(w) {
  const by = {};
  const put = (acc, k, l) => { const r = by[acc] || (by[acc] = { account_id: acc }); r[k + '_d'] = (r[k + '_d'] || 0) + l.debit; r[k + '_c'] = (r[k + '_c'] || 0) + l.credit; };
  for (const l of lines) {
    if (l.date > (w.to > w.cto ? w.to : w.cto)) continue;
    if (l.date >= w.from && l.date <= w.to) put(l.account_id, 'cur', l);
    if (l.date >= w.cfrom && l.date <= w.cto) put(l.account_id, 'prev', l);
    if (l.date <= w.to) put(l.account_id, 'now', l);
    if (l.date <= w.cto) put(l.account_id, 'bprev', l);
    if (l.date < w.trendFrom) put(l.account_id, 'before', l);
    if (!by[l.account_id]) by[l.account_id] = { account_id: l.account_id };
  }
  const months = {};
  for (const l of lines) {
    if (l.date < w.trendFrom || l.date > w.to) continue;
    const k = l.account_id + '|' + l.date.slice(0, 7);
    const r = months[k] || (months[k] = { account_id: l.account_id, m: l.date.slice(0, 7), d: 0, c: 0 });
    r.d += l.debit; r.c += l.credit;
  }
  return { sums: Object.values(by), months: Object.values(months) };
}

function newPath(w) {
  const { sums, months } = sqlRows(w);
  const fa = { accounts, cur: FD.aggOf(sums, 'cur'), prev: FD.aggOf(sums, 'prev'), balNow: FD.aggOf(sums, 'now'),
    balPrev: FD.aggOf(sums, 'bprev'), before: FD.aggOf(sums, 'before'), months: FD.monthsOf(months) };
  return O.financeFromAggregates(fa, monthRangeLabels(w.trendFrom, w.to));
}

function oldPath(w) {
  const plAcc = accounts.filter(a => a.type === 'income' || a.type === 'expense');
  const bsAcc = accounts.filter(a => a.type === 'asset' || a.type === 'liability');
  const within = (f, t) => lines.filter(l => (!f || l.date >= f) && l.date <= t);
  const pl = (f, t) => { const agg = aggregateLines(within(f, t)); const entries = plAcc.map(a => classifyAccountBalance(a, agg[a.id])); return { totals: buildProfitLossTotals(entries).totals, entries }; };
  const monthKeys = monthRangeLabels(w.trendFrom, w.to);
  const balNow = O.balanceGroups(bsAcc, aggregateLines(within(null, w.to)));
  balNow.series = O.balanceSeries(bsAcc, within(null, w.to), monthKeys);
  return { curD: pl(w.from, w.to), prevD: pl(w.cfrom, w.cto), balNow, balPrev: O.balanceGroups(bsAcc, aggregateLines(within(null, w.cto))),
    linesByMonth: aggregateLinesByMonth(within(w.trendFrom, w.to)) };
}

const round = o => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v instanceof Map ? Object.fromEntries(v) : v)));

describe.each([
  ['a whole month', { from: '2026-10-01', to: '2026-10-31', cfrom: '2026-09-01', cto: '2026-09-30', trendFrom: '2025-11-01' }],
  ['12 months', { from: '2025-11-01', to: '2026-10-31', cfrom: '2024-11-01', cto: '2025-10-31', trendFrom: '2025-11-01' }],
  ['a mid-month range with the reversal inside', { from: '2026-03-11', to: '2026-03-25', cfrom: '2026-02-24', cto: '2026-03-10', trendFrom: '2025-04-01' }],
])('old path = new path: %s', (_, w) => {
  const a = newPath(w), b = oldPath(w);
  test('P&L totals + account entries', () => {
    expect(round(a.curD.totals)).toEqual(round(b.curD.totals));
    expect(round(a.prevD.totals)).toEqual(round(b.prevD.totals));
    expect(round(a.curD.entries.map(e => [e.id, e.balance]))).toEqual(round(b.curD.entries.map(e => [e.id, e.balance])));
  });
  test('balances now / at the comparison end + month-end series', () => {
    expect(round({ ...a.balNow, series: undefined })).toEqual(round({ ...b.balNow, series: undefined }));
    expect(round(a.balPrev)).toEqual(round(b.balPrev));
    expect(round(a.balNow.series)).toEqual(round(b.balNow.series));
  });
  test('monthly P&L for the trend', () => {
    const keys = monthRangeLabels(w.trendFrom, w.to);
    const plAcc = accounts.filter(x => x.type === 'income' || x.type === 'expense');
    expect(round(O.monthlyTotals(plAcc, a.linesByMonth, keys))).toEqual(round(O.monthlyTotals(plAcc, b.linesByMonth, keys)));
  });
});

describe('payroll: six figures instead of the whole payslip', () => {
  test('summarisePayroll gives the same totals from slim rows', () => {
    const full = [
      { employee_id: 1, period_key: '2026-10', created_at: '2026-10-25T10:00:00Z', calculation_output: { gross: 20000, net: 16000, paye: 3000, uif: 177.12, uif_employer: 177.12, sdl: 200, lines: [{ a: 1 }] } },
      { employee_id: 1, period_key: '2026-10', created_at: '2026-10-26T10:00:00Z', calculation_output: { gross: '21000.50', net: 16800, paye: 3100, uif: 177.12, uif_employer: 177.12, sdl: 210 } },
      { employee_id: 2, period_key: '2026-10', created_at: '2026-10-25T10:00:00Z', calculation_output: { gross: 9000, net: 8000, paye: 500, uif: 90, uif_employer: 90, sdl: 90 } },
    ];
    const slim = full.map(r => ({ employee_id: r.employee_id, period_key: r.period_key, created_at: r.created_at, ...['gross', 'net', 'paye', 'uif', 'uif_employer', 'sdl'].reduce((o, k) => (o[k] = r.calculation_output[k], o), {}) }));
    expect(round(P.summarisePayroll(P.fromSlim(slim)))).toEqual(round(P.summarisePayroll(full)));
    expect(P.SNAPSHOT_FIELDS).toMatch(/uif_employer:calculation_output->uif_employer/);
  });
});
