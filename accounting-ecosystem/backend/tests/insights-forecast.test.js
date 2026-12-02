/**
 * Insights Phase 5 — forecasting engine, commentary rules + rewrite check,
 * low-cash e-mail, pack PDF. Pure logic only; fictional figures.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const F = require('../modules/insights/services/forecastService');
const { _internal: X } = F;
const { _internal: C } = require('../modules/insights/services/commentaryService');
const { _internal: A } = require('../modules/insights/services/forecastAlertService');
const { _internal: cons } = require('../modules/insights/services/consolidationService');
const { renderPackPdf, renderGroupPackPdf } = require('../modules/insights/services/packPdf');
const access = require('../modules/insights/services/packAccess');

const ASOF = '2026-12-01';   // a Tuesday; week 1 = 2–8 Dec
const base = X.scenarioParams({}, 'base');

describe('13-week blocks', () => {
  test('7-day blocks start the day after asOf', () => {
    const b = X.weekBlocks(ASOF);
    expect(b).toHaveLength(13);
    expect(b[0]).toMatchObject({ start: '2026-12-02', end: '2026-12-08' });
    expect(b[12].end).toBe('2027-03-02');
    expect(X.blockOf(b, '2026-12-01')).toBe(-1);
    expect(X.blockOf(b, '2026-12-08')).toBe(0);
    expect(X.blockOf(b, '2026-12-09')).toBe(1);
    expect(X.blockOf(b, '2027-03-03')).toBe(13);
  });
});

describe('rhythm of past bank movements', () => {
  const lb = X.lookback(ASOF);
  const flows = [];
  // salaries: -30 000 on the 25th of every month
  for (const m of ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']) flows.push({ accountId: 1, code: '6100', name: 'Salaries', date: `${m}-25`, amount: -30000 });
  // cash sales: +2 000 every Friday
  for (let d = '2026-06-05'; d <= '2026-11-30'; d = X.addDays(d, 7)) flows.push({ accountId: 2, code: '4100', name: 'Cash sales', date: d, amount: 2000 });
  // VAT to SARS every second month on the 25th
  for (const m of ['2026-07', '2026-09', '2026-11']) flows.push({ accountId: 3, code: '2200', name: 'VAT', date: `${m}-25`, amount: -9000 });
  // once-off: a laptop
  flows.push({ accountId: 4, code: '1500', name: 'Computer equipment', date: '2026-08-14', amount: -18000 });
  const pats = X.detectPatterns(flows, lb.from, lb.to);
  const by = id => pats.find(p => p.accountId === id);

  test('look-back = the 6 complete months before asOf', () => {
    expect(lb).toEqual({ from: '2026-06-01', to: '2026-11-30' });
  });
  test('monthly, weekly, every second month and once-off are told apart', () => {
    expect(by(1)).toMatchObject({ pattern: 'monthly', amount: -30000, day: 25 });
    expect(by(2).pattern).toBe('weekly');
    expect(by(2).amount).toBeCloseTo(52000 / (183 / 7), 0);   // 26 Fridays over the window, per week
    expect(by(3)).toMatchObject({ pattern: 'bimonthly', amount: -9000, lastMonth: '2026-11' });
    expect(by(4)).toMatchObject({ pattern: 'irregular', total: -18000 });
  });
  test('repeating on the forecast weeks', () => {
    const b = X.weekBlocks(ASOF);
    const sal = X.patternInBlocks(by(1), b);
    // 25 Dec → block 3 (23–29 Dec), 25 Jan → block 7, 25 Feb → block 12
    expect(sal.map((v, i) => (v ? i : null)).filter(v => v !== null)).toEqual([3, 7, 12]);
    expect(sal[3]).toBe(-30000);
    const vat = X.patternInBlocks(by(3), b);
    // last paid Nov → next Jan only (not Dec, not Feb) inside the window
    expect(vat.map((v, i) => (v ? i : null)).filter(v => v !== null)).toEqual([7]);
    expect(X.patternInBlocks(by(4), b).every(v => v === 0)).toBe(true);
    expect(X.patternInBlocks(by(2), b).every(v => v > 0)).toBe(true);
  });
});

describe('invoices', () => {
  const b = X.weekBlocks(ASOF);
  const inv = [
    { id: 1, due_date: '2026-12-15', balance_due: 1000 },     // future → block 1
    { id: 2, due_date: '2026-11-20', balance_due: 4000 },     // overdue 11 days → 1000 in blocks 0–3
    { id: 3, due_date: '2026-07-01', balance_due: 5000 },     // > 90 days → doubtful
    { id: 4, due_date: '2027-06-30', balance_due: 700 },      // after 13 weeks
  ];
  test('base: due date, overdue spread over 4 weeks, doubtful left out', () => {
    const r = X.customerReceipts(inv, b, ASOF, base);
    expect(r.amounts.slice(0, 5)).toEqual([1000, 2000, 1000, 1000, 0]);
    expect(r).toMatchObject({ after: 700, doubtful: 5000, doubtfulCount: 1, uncollected: 0, total: 10700 });
  });
  test('worst case collects less and later', () => {
    const r = X.customerReceipts(inv, b, ASOF, X.scenarioParams({}, 'worst'));   // 85%, 2 weeks later
    expect(r.amounts[1]).toBe(0);
    expect(r.amounts[3]).toBe(850 + 850);         // invoice 1 (15 Dec + 14 days = 29 Dec → block 3) + overdue share
    expect(r.amounts[2]).toBe(850);               // overdue share k=0 moved 2 weeks
    expect(r.uncollected).toBe(r2(0.15 * 5700));
  });
  test('suppliers: overdue paid in week 1', () => {
    const r = X.supplierPayments([{ due_date: '2026-11-01', balance_due: 300 }, { due_date: '2026-12-20', balance_due: 200 }, { due_date: '2027-05-01', balance_due: 50 }], b, ASOF);
    expect(r.amounts[0]).toBe(300);
    expect(r.amounts[2]).toBe(200);
    expect(r).toMatchObject({ after: 50, overdue: 300, total: 550 });
  });
});
function r2(n) { return Math.round(n * 100) / 100; }

describe('own lines', () => {
  test('once, weekly, monthly (short months clamp)', () => {
    expect(X.occurrences({ recurrence: 'once', start_date: '2026-12-10' }, '2026-12-02', '2027-03-02')).toEqual(['2026-12-10']);
    expect(X.occurrences({ recurrence: 'weekly', start_date: '2026-11-25' }, '2026-12-02', '2026-12-20')).toEqual(['2026-12-02', '2026-12-09', '2026-12-16']);
    expect(X.occurrences({ recurrence: 'monthly', start_date: '2026-12-31', end_date: '2027-03-31' }, '2026-12-02', '2027-12-31'))
      .toEqual(['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31']);
  });
  test('scenario filter and sign by kind', () => {
    const b = X.weekBlocks(ASOF);
    const rows = X.linesInBlocks([
      { id: 1, label: 'Bank loan', kind: 'loan_in', amount: 200000, start_date: '2026-12-15', recurrence: 'once', scenarios: ['base', 'best', 'worst'] },
      { id: 2, label: 'New bakkie', kind: 'asset_purchase', amount: 450000, start_date: '2027-01-10', recurrence: 'once', scenarios: ['best'] },
      { id: 3, label: 'Gone', kind: 'expense', amount: 1, start_date: '2026-12-15', recurrence: 'once', scenarios: ['base'], deleted_at: '2026-12-01' },
    ], b, 'base');
    expect(rows).toHaveLength(1);
    expect(rows[0].amounts[1]).toBe(200000);
    const best = X.linesInBlocks([{ id: 2, label: 'New bakkie', kind: 'asset_purchase', amount: 450000, start_date: '2027-01-10', recurrence: 'once', scenarios: ['best'] }], b, 'best');
    expect(best[0].amounts[5]).toBe(-450000);
  });
});

describe('the 13-week forecast', () => {
  const lb = X.lookback(ASOF);
  const patterns = X.detectPatterns(
    ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'].map(m => ({ accountId: 1, code: '6100', name: 'Salaries', date: `${m}-25`, amount: -30000 })),
    lb.from, lb.to);
  const f = X.build13Week({
    asOf: ASOF, openingCash: 50000, params: base, minCash: 10000,
    customers: [{ due_date: '2026-12-10', balance_due: 20000 }], suppliers: [{ due_date: '2026-11-30', balance_due: 5000 }],
    patterns, lines: [{ id: 9, label: 'Bank loan', kind: 'loan_in', amount: 25000, start_date: '2027-01-05', recurrence: 'once', scenarios: ['base'] }],
    glDebtors: 26000, glCreditors: 5000,
  });
  test('closing = opening + money in − money out, week after week', () => {
    let run = 50000;
    for (const w of f.weeks) {
      expect(w.opening).toBe(run);
      run = r2(run + w.totalIn - w.totalOut);
      expect(w.closing).toBe(run);
    }
    expect(f.totals.closing).toBe(r2(50000 + 20000 - 5000 + 25000 - 3 * 30000));
  });
  test('lowest point, weeks below the minimum and reconciliation notes', () => {
    expect(f.weeks[0]).toMatchObject({ totalIn: 0, totalOut: 5000 });
    expect(f.weeks[1].receipts.customers).toBe(20000);
    expect(f.weeks[3].payments.other).toBe(30000);
    expect(f.lowest.closing).toBe(r2(50000 + 20000 - 5000 + 25000 - 90000));
    expect(f.belowMin.length).toBeGreaterThan(0);
    expect(f.notes.join(' ')).toMatch(/Debtors in Ledger Leo/);
    expect(f.notes.join(' ')).not.toMatch(/Creditors in Ledger Leo/);
  });
  test('a group adds companies together, group lines on top', () => {
    const g = X.sum13Week([{ companyId: 51, name: 'A', f }, { companyId: 61, name: 'B', f }], {
      asOf: ASOF, params: base,
      groupLines: [{ id: 1, label: 'Group loan', kind: 'loan_in', amount: 1000, start_date: '2026-12-03', recurrence: 'once', scenarios: ['base'] }],
    });
    expect(g.openingCash).toBe(100000);
    expect(g.weeks[0].receipts.manual).toBe(1000);
    expect(g.totals.closing).toBe(r2(2 * f.totals.closing + 1000));
    expect(g.rows.otherPayments.map(r => r.companyName)).toEqual(['A', 'B']);
    expect(g.companies.map(c => c.companyId)).toEqual([51, 61]);
  });
});

describe('the 3-way forecast balances every month', () => {
  const open = { ...cons.emptyBs(), cash: 100000, overdraft: 0, debtors: 60000, creditors: 30000, ppe: 200000, inventory: 20000,
    long_term_loans: 150000, share_capital: 100, reserves: 79900, profit_to_date: 20000 };
  // assets 380 000 = liabilities 180 000 + equity 100 000 + ... check:
  open.reserves = 380000 - 180000 - 100 - 20000;
  const months = Array.from({ length: 12 }, (_, i) => X.addMonths('2026-12', i));
  const pl = { operatingIncome: 100000, costOfSales: 50000, grossProfit: 50000, otherIncome: 0, operatingExpenses: 30000, depreciation: 2000,
    operatingProfit: 18000, financeCosts: 1000, netProfit: 17000 };
  const t = X.buildThreeWay({
    months, opening: { date: '2026-11-30', bs: open },
    plByMonth: months.map(m => ({ month: m, basis: 'trend', pl })),
    history: { revenue3: 100000, costs3: 80000 }, params: X.scenarioParams({}, 'worst'), bsTotals: cons.bsTotals,
    lines: [
      { id: 1, label: 'Truck', kind: 'asset_purchase', amount: 90000, start_date: '2027-02-01', recurrence: 'once', scenarios: ['worst'] },
      { id: 2, label: 'Loan', kind: 'loan_in', amount: 60000, start_date: '2027-02-01', recurrence: 'once', scenarios: ['worst'] },
      { id: 3, label: 'Drawings', kind: 'drawings', amount: 5000, start_date: '2026-12-20', recurrence: 'monthly', scenarios: ['worst'] },
      { id: 4, label: 'Extra contract', kind: 'income', amount: 8000, start_date: '2027-03-01', recurrence: 'once', scenarios: ['worst'] },
    ],
  });
  test('opening balances; every month balances; cash flow closes on the balance sheet cash', () => {
    expect(cons.bsTotals(open).balanced).toBe(true);
    for (const m of t.months) {
      expect(m.totals.balanced).toBe(true);
      expect(r2(m.bs.cash - m.bs.overdraft)).toBe(m.cashFlow.closingCash);
    }
  });
  test('worst case pushes debtor days out; lines land where they belong', () => {
    expect(t.ratios.debtorDays).toBe(18 + 14);       // 60 000 / 100 000 × 30 + 2 weeks
    expect(t.ratios.creditorDays).toBe(11);          // 30 000 / 80 000 × 30
    const feb = t.months.find(m => m.month === '2027-02');
    expect(feb.cashFlow.capex).toBe(-90000);
    expect(feb.cashFlow.loans).toBe(60000);
    expect(feb.bs.long_term_loans).toBe(210000);
    const mar = t.months.find(m => m.month === '2027-03');
    expect(mar.pl.netProfit).toBe(17000 + 8000);
    expect(t.months[0].cashFlow.drawings).toBe(-5000);
    expect(t.year.netProfit).toBe(12 * 17000 + 8000);
  });
});

describe('validation', () => {
  const today = ASOF;
  test('lines', () => {
    expect(X.validateLine({ label: ' Loan ', kind: 'loan_in', amount: '1000.456', start_date: '2027-01-01' }, { today }))
      .toMatchObject({ label: 'Loan', amount: 1000.46, recurrence: 'once', end_date: null, scenarios: ['base', 'best', 'worst'] });
    expect(X.validateLine({ label: 'x', kind: 'expense', amount: 5, start_date: '2027-01-01', recurrence: 'monthly', end_date: '2027-06-01', scenarios: ['worst', 'base'] }, { today }).scenarios)
      .toEqual(['base', 'worst']);
    for (const bad of [
      { kind: 'loan_in', amount: 1, start_date: '2027-01-01' },
      { label: 'a', kind: 'gift', amount: 1, start_date: '2027-01-01' },
      { label: 'a', kind: 'loan_in', amount: 0, start_date: '2027-01-01' },
      { label: 'a', kind: 'loan_in', amount: 1, start_date: '2040-01-01' },
      { label: 'a', kind: 'loan_in', amount: 1, start_date: '2027-01-01', recurrence: 'daily' },
      { label: 'a', kind: 'loan_in', amount: 1, start_date: '2027-01-01', recurrence: 'weekly', end_date: '2026-12-01' },
      { label: 'a', kind: 'loan_in', amount: 1, start_date: '2027-01-01', scenarios: ['dream'] },
    ]) expect(() => X.validateLine(bad, { today })).toThrow(F.ForecastError);
  });
  test('scenarios and settings', () => {
    expect(X.validateScenarios({ worst: { collectionPct: 70, delayWeeks: 4 } })).toEqual({ worst: { collectionPct: 70, delayWeeks: 4 } });
    expect(() => X.validateScenarios({ base: { receiptsPct: 90 } })).toThrow(/base scenario/);
    expect(() => X.validateScenarios({ worst: { delayWeeks: 1.5 } })).toThrow(F.ForecastError);
    expect(() => X.validateScenarios({ worst: { collectionPct: 120 } })).toThrow(F.ForecastError);
    expect(X.scenarioParams({ scenarios: { worst: { collectionPct: 70 } } }, 'worst')).toMatchObject({ collectionPct: 70, delayWeeks: 2 });
    expect(X.scenarioParams({ scenarios: { worst: { collectionPct: 70 } } }, 'nonsense').name).toBe('base');
    expect(X.validateSettings({ min_cash: '25000', alerts_enabled: true, alert_recipients: 'a@x.co, b@y.co a@x.co' }, { isGroup: false }))
      .toEqual({ min_cash: 25000, alerts_enabled: true, alert_recipients: ['a@x.co', 'b@y.co'] });
    expect(() => X.validateSettings({ alert_recipients: ['nope'] }, { isGroup: false })).toThrow(/valid e-mail/);
    // Phase 7: a group has the low-cash e-mail too
    expect(X.validateSettings({ min_cash: 1000, alerts_enabled: true }, { isGroup: true })).toEqual({ min_cash: 1000, alerts_enabled: true });
    expect(() => X.validateSettings({ basis: 'magic' }, { isGroup: false })).toThrow(F.ForecastError);
  });
});

describe('commentary', () => {
  const entries = (o) => [
    { id: 1, name: 'Sales', sub_type: 'operating_income', balance: o.sales },
    { id: 2, name: 'Purchases – Meat', sub_type: 'cost_of_sales', balance: o.meat },
    { id: 3, name: 'Rent', sub_type: 'operating_expense', balance: o.rent },
    { id: 4, name: 'Fuel', sub_type: 'operating_expense', balance: o.fuel },
  ];
  const a = {
    period: { from: '2026-11-01', to: '2026-11-30' }, comparison: { from: '2026-10-01', to: '2026-10-31' },
    finance: { available: true, kpis: {
      grossMarginPct: { value: 40, previous: 44, changePts: -4 },
      cash: { value: 85000, previous: 100000 }, debtors: { value: 60000, previous: 40000 },
    }, budget: { revenue: { budget: 110000, variance: -10000, variancePct: -9.1 }, netProfit: { variance: -6000 } } },
    raw: {
      pl: { operatingIncome: 100000, operatingExpenses: 40000, netProfit: 20000 },
      prevPl: { operatingIncome: 90000, operatingExpenses: 30000, netProfit: 22000 },
      entries: { cur: entries({ sales: 100000, meat: 60000, rent: 20000, fuel: 20000 }), prev: entries({ sales: 90000, meat: 50400, rent: 20000, fuel: 10000 }) },
    },
    kpis: { available: true, items: [{ label: 'Gross margin', status: 'red' }, { label: 'Current ratio', status: 'green' }] },
  };
  const facts = C.buildFacts(a);
  const text = facts.map(f => f.text).join('\n');
  test('facts come only from the figures, in plain words', () => {
    expect(text).toMatch('Revenue was R100,000, 11.1% higher than the previous period (R90,000).');
    expect(text).toMatch('Gross margin was 40%, 4 percentage points lower');
    expect(text).toMatch('The largest change in cost of sales was Purchases – Meat: R60,000 against R50,400.');
    expect(text).toMatch('Fuel was R20,000, up R10,000');
    expect(text).not.toMatch('Rent was');
    expect(text).toMatch('Net profit was R20,000 (previous period: profit R22,000).');
    expect(text).toMatch('Revenue was R10,000 below budget (9.1%).');
    expect(text).toMatch('Cash in the bank was R85,000 on 30 November 2026, R15,000 less than on 31 October 2026.');
    expect(text).toMatch('Money owed by customers rose to R60,000');
    expect(text).toMatch('Off target: Gross margin.');
  });
  test('no finance access → no facts', () => {
    expect(C.buildFacts({ ...a, finance: { available: false } })).toEqual([]);
  });
  test('a rewrite may only use numbers that are in the facts', () => {
    expect(C.checkRewrite('Revenue rose 11.1% to R100 000 while cash fell by R15,000 to R85000.', facts).ok).toBe(true);
    expect(C.checkRewrite('Revenue rose to R100,000; expect R120,000 next month.', facts)).toMatchObject({ ok: false });
    expect(C.checkRewrite('', facts).ok).toBe(false);
    expect(C.checkRewrite('x'.repeat(2000), facts).reason).toBe('too long');
    expect(C.numbersIn('R12,345.50 and 7 and 1 000 000')).toEqual([12345.5, 7, 1000000]);
  });
  test('facts hash changes with the facts, prompt carries the facts only', () => {
    expect(C.factsHash(51, a.period, facts)).toMatch(/^[0-9a-f]{64}$/);
    expect(C.factsHash(51, a.period, facts)).not.toBe(C.factsHash(51, a.period, facts.slice(1)));
    const msgs = C.buildMessages(facts);
    expect(msgs[0].role).toBe('system');
    expect(msgs[1].content.split('\n')).toHaveLength(facts.length);
  });
});

describe('low-cash e-mail', () => {
  test('names the week, never an amount', () => {
    const m = A.renderAlert('Fictional Bakery', '2027-01-12', 3, 'https://app.example');
    expect(m.subject).toMatch('12 January 2027');
    expect(m.html + m.text).not.toMatch(/R\s?\d/);
    expect(m.text).toMatch('3 of the next 13 weeks');
  });
});

describe('access + PDF', () => {
  test('forecast manage = same people as budgets; owner_viewer never', () => {
    const req = role => ({ user: { role } });
    expect(access.canManageForecast(req('accountant'))).toBe(true);
    expect(access.canManageForecast(req('business_owner'))).toBe(true);
    expect(access.canManageForecast(req('owner_viewer'))).toBe(false);
    expect(access.canManageForecast(req('cashier'))).toBe(false);
  });
  test('company and group pack PDFs render the frozen forecast + commentary', async () => {
    const lb = X.lookback(ASOF);
    const cash13 = { available: true, ...X.build13Week({ asOf: ASOF, openingCash: 1000, params: base, minCash: 0, customers: [], suppliers: [], patterns: X.detectPatterns([], lb.from, lb.to), lines: [] }) };
    const months = Array.from({ length: 12 }, (_, i) => X.addMonths('2026-12', i));
    const open = { ...cons.emptyBs(), cash: 1000, share_capital: 1000 };
    const threeWay = { available: true, ...X.buildThreeWay({ months, opening: { date: '2026-11-30', bs: open },
      plByMonth: months.map(m => ({ month: m, basis: 'trend', pl: { operatingIncome: 0, costOfSales: 0, grossProfit: 0, otherIncome: 0, operatingExpenses: 0, depreciation: 0, operatingProfit: 0, financeCosts: 0, netProfit: 0 } })),
      history: { revenue3: 0, costs3: 0 }, params: base, bsTotals: cons.bsTotals, lines: [] }) };
    const snapshot = { period: { from: '2026-11-01', to: '2026-11-30' }, finance: { available: false }, sales: { available: false }, people: { available: false }, fleet: { available: false },
      commentary: { available: true, facts: [{ key: 'revenue', text: 'Revenue was R1,000.' }], rewrite: null },
      forecast: { available: true, asOf: ASOF, cash13, threeWay } };
    const pdf = await renderPackPdf({ pack: { title: 'Nov pack', period_from: '2026-11-01', period_to: '2026-11-30', snapshot, section_notes: {}, status: 'published', published_at: '2026-12-01' }, companyName: 'Fictional Co' });
    expect(pdf.slice(0, 5).toString()).toBe('%PDF-');
    const gpdf = await renderGroupPackPdf({ pack: { title: 'Group', period_from: '2026-11-01', period_to: '2026-11-30', snapshot: { forecast: { available: true, cash13 } }, section_notes: {}, status: 'published', published_at: '2026-12-01' }, groupName: 'Fictional Group' });
    expect(gpdf.slice(0, 5).toString()).toBe('%PDF-');
  });
});
