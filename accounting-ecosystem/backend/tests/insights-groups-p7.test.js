/**
 * Insights Phase 7 — finish groups: group budget (sum of members), group targets,
 * group commentary facts, group 3-way forecast. Pure logic; fictional figures.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const { _internal: GI } = require('../modules/insights/services/groupInsightsService');
const gk = require('../modules/insights/services/groupKpiService');
const { cleanConfigBody, KpiError } = require('../modules/insights/services/kpiService');
const { _internal: C } = require('../modules/insights/services/commentaryService');
const { _internal: X } = require('../modules/insights/services/forecastService');
const { _internal: cons } = require('../modules/insights/services/consolidationService');
const lib = require('../modules/insights/services/kpiLibrary');

const members = [{ companyId: 1, name: 'Alpha (Pty) Ltd', isParent: true }, { companyId: 2, name: 'Beta (Pty) Ltd' }, { companyId: 3, name: 'Gamma (Pty) Ltd' }];
const plLines = [
  { key: 'operatingIncome', values: { 1: 100000, 2: 50000, 3: 20000 } },
  { key: 'grossProfit', values: { 1: 40000, 2: 20000, 3: 5000 } },
  { key: 'operatingExpenses', values: { 1: 25000, 2: 15000, 3: 4000 } },
  { key: 'netProfit', values: { 1: 15000, 2: 5000, 3: 1000 } },
];
const budget = (rev, gp, opex, np, coverage = 1) => ({ totals: { operatingIncome: rev, grossProfit: gp, operatingExpenses: opex, netProfit: np }, coverage });

describe('group budget = sum of the companies’ own budgets', () => {
  test('only budgeted companies are compared; the others are named', () => {
    const b = GI.groupBudgetFrom(members, [budget(110000, 44000, 24000, 20000), budget(45000, 18000, 16000, 2000, 0.5), null], plLines);
    expect(b.missing).toEqual(['Gamma (Pty) Ltd']);
    expect(b.revenue).toMatchObject({ budget: 155000, actual: 150000, variance: -5000, favourable: false });
    expect(b.operatingExpenses).toMatchObject({ budget: 40000, actual: 40000, variance: 0 });
    expect(b.netProfit).toMatchObject({ budget: 22000, actual: 20000, favourable: false });
    expect(b.coverage).toBe(0.5);
    expect(b.companies.map(c => c.hasBudget)).toEqual([true, true, false]);
  });
  test('no budget anywhere → no budget block', () => {
    expect(GI.groupBudgetFrom(members, [null, null, null], plLines)).toBeNull();
  });
});

describe('group key ratios with the group’s own targets', () => {
  const input = { days: 30, pl: { operatingIncome: 170000, otherIncome: 0, costOfSales: 105000, grossProfit: 65000, operatingExpenses: 44000, depreciation: 0, operatingProfit: 21000, financeCosts: 0, netProfit: 21000 },
    bal: { cash: 50000, debtors: 40000, creditors: 30000, inventory: 0, currentAssets: 90000, currentLiabilities: 45000 } };
  const targets = new Map([['gross_margin_pct', { target: 40, warning: 35 }], ['current_ratio', { target: 1.5, warning: null }]]);
  test('only finance ratios; status from the targets; revenue growth needs the comparison', () => {
    const r = gk.groupRatios(input, null, targets, new Set());
    expect(r.every(x => lib.BY_KEY.get(x.key).source === 'finance')).toBe(true);
    expect(r.find(x => x.key === 'revenue_growth_pct')).toBeUndefined();
    expect(r.find(x => x.key === 'gross_margin_pct')).toMatchObject({ target: 40, status: 'amber' });   // 38.2%
    expect(r.find(x => x.key === 'current_ratio')).toMatchObject({ status: 'green' });                  // 2.0
    expect(r.find(x => x.key === 'net_margin_pct').status).toBe('none');
    const withPrev = gk.groupRatios(input, { ...input.pl, operatingIncome: 150000 }, targets, new Set(['current_ratio']));
    expect(withPrev.find(x => x.key === 'revenue_growth_pct')).toBeTruthy();
    expect(withPrev.find(x => x.key === 'current_ratio')).toBeUndefined();
  });
  test('a group cannot get a till / payroll / fleet target', () => {
    const sales = lib.KPIS.find(k => k.source !== 'finance');
    expect(() => cleanConfigBody({ fyStart: '2026-03-01', targets: [{ key: sales.key, target: 1 }] }, 3, gk._internal.GROUP_KEYS, "the parent company's")).toThrow(KpiError);
    expect(cleanConfigBody({ fyStart: '2026-03-01', targets: [{ key: 'gross_margin_pct', target: 40, warning: 35 }] }, 3, gk._internal.GROUP_KEYS).cleanTargets)
      .toEqual([{ key: 'gross_margin_pct', target: 40, warning: 35 }]);
    expect(() => cleanConfigBody({ fyStart: '2026-04-01', targets: [] }, 3, gk._internal.GROUP_KEYS, "the parent company's")).toThrow(/parent company/);
  });
});

describe('group commentary facts', () => {
  const consol = (rev, gp, np, cash, debtors, revs, to) => ({
    period: { from: to.slice(0, 8) + '01', to }, members,
    pl: { lines: [{ key: 'operatingIncome', values: revs }] },
    dashboard: { revenue: rev, grossProfit: gp, netProfit: np, nci: 1200, cash, debtors },
  });
  const cur = consol(170000, 65000, 21000, 50000, 40000, { 1: 100000, 2: 50000, 3: 20000 }, '2026-11-30');
  const prev = consol(150000, 63000, 18000, 60000, 30000, { 1: 98000, 2: 32000, 3: 20000 }, '2026-10-31');
  const facts = C.buildGroupFacts({ cur, prev, ratios: [{ label: 'Gross margin', status: 'red' }], budget: { revenue: { budget: 155000, variance: -5000, variancePct: -3.2 } } });
  const text = facts.map(f => f.text).join('\n');
  test('plain sentences from the consolidated figures only', () => {
    expect(text).toMatch('Group revenue after eliminations was R170,000, 13.3% higher than the previous period (R150,000).');
    expect(text).toMatch('Group gross margin was 38.2%, 3.8 percentage points lower');
    expect(text).toMatch("Of the companies, Beta (Pty) Ltd's own revenue moved most: R50,000 against R32,000.");
    expect(text).toMatch('Group net profit was R21,000, of which R1,200 belongs to minority shareholders (previous period: profit R18,000).');
    expect(text).toMatch("The companies' revenue (before eliminations) was R5,000 below their combined budget (3.2%).");
    expect(text).toMatch('Group cash in the bank was R50,000 on 30 November 2026, R10,000 less than on 31 October 2026.');
    expect(text).toMatch('Money owed to the group by customers rose to R40,000');
    expect(text).toMatch('Off target for the group: Gross margin.');
  });
  test('a rewrite of group facts is checked the same way', () => {
    expect(C.checkRewrite('Group revenue rose to R170,000; expect R200,000 soon.', facts).ok).toBe(false);
    expect(C.checkRewrite('Group revenue rose 13.3% to R170 000.', facts).ok).toBe(true);
  });
});

describe('group 12-month forecast', () => {
  const months = Array.from({ length: 12 }, (_, i) => X.addMonths('2026-12', i));
  const params = X.scenarioParams({}, 'base');
  const pl = { operatingIncome: 50000, costOfSales: 20000, grossProfit: 30000, otherIncome: 0, operatingExpenses: 20000, depreciation: 1000, operatingProfit: 9000, financeCosts: 0, netProfit: 9000 };
  const company = (cash, debtors, creditors) => {
    const open = { ...cons.emptyBs(), cash, debtors, creditors, ppe: 60000, share_capital: 100 };
    open.reserves = cash + debtors + 60000 - creditors - 100;
    return X.buildThreeWay({ months, opening: { date: '2026-11-30', bs: open }, plByMonth: months.map(m => ({ month: m, basis: 'trend', pl })),
      history: { revenue3: 50000, costs3: 40000 }, lines: [], params, bsTotals: cons.bsTotals });
  };
  const a = company(100000, 30000, 10000), b = company(20000, 5000, 12000);
  const g = X.sumThreeWay([{ companyId: 1, name: 'Alpha', f: a }, { companyId: 2, name: 'Beta', f: b }], { receivable: 3000, payable: 2500 }, cons.bsTotals, { name: 'base', label: 'Base' });
  test('companies added up; intercompany balances out; every month still balances', () => {
    expect(g.opening.totals.balanced).toBe(true);
    expect(g.months.every(m => m.totals.balanced)).toBe(true);
    expect(g.opening.bs.debtors).toBe(30000 + 5000 - 3000);
    expect(g.opening.bs.creditors).toBe(10000 + 12000 - 2500);
    expect(g.opening.bs.intercompany_difference).toBe(-500);   // payable 2 500 − receivable 3 000
    expect(g.year.netProfit).toBe(a.year.netProfit + b.year.netProfit);
    expect(g.months[0].cashFlow.closingCash).toBe(a.months[0].cashFlow.closingCash + b.months[0].cashFlow.closingCash);
    expect(g.notes.join(' ')).toMatch(/do not match/);
  });
});
