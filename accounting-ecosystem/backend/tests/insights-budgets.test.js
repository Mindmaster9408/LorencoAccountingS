/**
 * Insights Phase 3 — budgets (budget vs actual). Pure logic, access rules,
 * pro-rating through a mocked DB, and the pack PDF budget block.
 * Fictional figures only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

const mockQuery = jest.fn();
jest.mock('../modules/accounting/config/database', () => ({ query: (...a) => mockQuery(...a), getClient: jest.fn() }));

// supabase chain: from('accounts').select().eq().in() → { data }
let mockAccounts = [];
jest.mock('../config/database', () => {
  const chain = () => {
    const c = { select: () => c, eq: () => c, in: () => c, order: () => c,
      then: (res, rej) => Promise.resolve({ data: mockAccounts, error: null }).then(res, rej) };
    return c;
  };
  return { supabase: { from: () => chain() } };
});

const R = require('../shared/services/restrictedRoles');
const access = require('../modules/insights/services/packAccess');
const B = require('../modules/insights/services/budgetService');
const { renderPackPdf } = require('../modules/insights/services/packPdf');
const S = B._internal;

const req = (role, extra = {}) => ({ user: { role, ...extra } });
const acct = (id, type, sub_type, code) => ({ id, code: code || String(id), name: 'Acc ' + id, type, sub_type, is_active: true, is_postable: true });

describe('date helpers', () => {
  test('a budget runs 12 months from its start month', () => {
    expect(S.budgetMonths('2026-03-01')).toEqual(['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08',
      '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02']);
    expect(S.monthKeyAt('2026-03-01', -12)).toBe('2025-03');
  });

  test('year end includes a leap day', () => {
    expect(S.budgetEnd('2027-03-01')).toBe('2028-02-29');
    expect(S.budgetEnd('2026-03-01')).toBe('2027-02-28');
    expect(S.budgetEnd('2026-01-01')).toBe('2026-12-31');
  });

  test('FY label is the END year (FY2027 = Mar 2026 – Feb 2027)', () => {
    expect(S.fyLabel('2026-03-01')).toBe('FY2027');
    expect(S.fyLabel('2026-01-01')).toBe('FY2026');
    expect(S.fyLabel('2026-07-01')).toBe('FY2027');
  });

  test('part-months are pro-rated by calendar days', () => {
    expect(S.monthShare('2026-11', '2026-11-01', '2026-11-30')).toBe(1);
    expect(S.monthShare('2026-11', '2026-11-01', '2026-11-15')).toBeCloseTo(0.5);
    expect(S.monthShare('2026-11', '2026-12-01', '2026-12-31')).toBe(0);
    expect(S.monthShare('2026-11', '2026-10-20', '2026-11-03')).toBeCloseTo(3 / 30);
    expect(S.monthShare('2028-02', '2028-02-01', '2028-02-29')).toBe(1);
  });
});

describe('P&L grouping is Leo\'s own', () => {
  const accounts = [
    acct(1, 'income', 'operating_income'), acct(2, 'expense', 'cost_of_sales'), acct(3, 'expense', 'operating_expense'),
    acct(4, 'income', 'other_income'), acct(5, 'expense', 'depreciation_amort'), acct(6, 'expense', 'finance_cost'),
    acct(7, 'expense', null), // no sub_type → operating expense, as in classifyAccountBalance
  ];

  test('budget totals: revenue, gross profit, net profit', () => {
    const t = S.totalsFromAmounts(accounts, { 1: 100, 2: 40, 3: 30, 4: 5, 5: 2, 6: 1, 7: 3 });
    expect(t.operatingIncome).toBe(100);
    expect(t.grossProfit).toBe(60);
    expect(t.operatingExpenses).toBe(33);
    expect(t.netProfit).toBe(60 + 5 - 33 - 2 - 1);
  });

  test('actual amounts use the P&L sign convention (income credit-normal, expense debit-normal)', () => {
    const a = S.actualAmounts([acct(1, 'income', 'operating_income'), acct(3, 'expense', 'operating_expense')],
      { 1: { debit: 10, credit: 100 }, 3: { debit: 50, credit: 5 } });
    expect(a).toEqual({ 1: 90, 3: 45 });
  });

  test('variance: higher revenue is good, higher expense is bad, no budget = no %', () => {
    expect(S.variance(100, 120, true)).toMatchObject({ variance: 20, variancePct: 20, favourable: true });
    expect(S.variance(100, 120, false)).toMatchObject({ variance: 20, favourable: false });
    expect(S.variance(-50, -20, true)).toMatchObject({ variance: 30, variancePct: 60, favourable: true });
    expect(S.variance(0, 10, true).variancePct).toBeNull();
    expect(S.variance(10, 10, true).favourable).toBeNull();
  });
});

describe('cell validation', () => {
  const allowed = new Set([1, 2]);
  test('valid cells are rounded; empty clears', () => {
    expect(S.validateCells([{ accountId: 1, monthIndex: 0, amount: '1000.456' }, { accountId: 2, monthIndex: 11, amount: '' },
      { accountId: 2, monthIndex: 5, amount: null }], allowed)).toEqual([
      { accountId: 1, monthIndex: 0, amount: 1000.46 }, { accountId: 2, monthIndex: 11, amount: null }, { accountId: 2, monthIndex: 5, amount: null }]);
  });
  test('refuses foreign accounts, bad months, duplicates, non-numbers and huge amounts', () => {
    expect(() => S.validateCells([{ accountId: 99, monthIndex: 0, amount: 1 }], allowed)).toThrow(/not an income or expense account/);
    expect(() => S.validateCells([{ accountId: 1, monthIndex: 12, amount: 1 }], allowed)).toThrow(/0–11/);
    expect(() => S.validateCells([{ accountId: 1, monthIndex: 1, amount: 1 }, { accountId: 1, monthIndex: 1, amount: 2 }], allowed)).toThrow(/twice/);
    expect(() => S.validateCells([{ accountId: 1, monthIndex: 1, amount: 'abc' }], allowed)).toThrow(/numbers/);
    expect(() => S.validateCells([{ accountId: 1, monthIndex: 1, amount: 1e14 }], allowed)).toThrow(/numbers/);
    expect(() => S.validateCells('x', allowed)).toThrow(/list/);
  });
});

describe('who may see and change budgets (Ruan 2026-12-01)', () => {
  test('accountant/practice AND business owner capture; nobody else', () => {
    for (const r of ['business_owner', 'accountant', 'practice_manager', 'administrator']) expect(access.canManageBudgets(req(r))).toBe(true);
    for (const r of ['owner_viewer', 'store_manager', 'payroll_admin', 'cashier', 'assistant_manager']) expect(access.canManageBudgets(req(r))).toBe(false);
    expect(access.canManageBudgets(req('cashier', { isSuperAdmin: true }))).toBe(true);
  });
  test('reading follows GL_REPORTS.VIEW; owner_viewer reads like a business owner', () => {
    for (const r of ['owner_viewer', 'business_owner', 'accountant', 'payroll_admin']) expect(access.canViewBudgets(req(r))).toBe(true);
    for (const r of ['store_manager', 'cashier']) expect(access.canViewBudgets(req(r))).toBe(false);
  });
  test('owner_viewer passes the gate to /api/insights/budgets, but the route itself refuses writes', () => {
    expect(R.isRequestAllowedForRole('owner_viewer', 'PUT', '/api/insights/budgets/3')).toBe(true);
    expect(access.canManageBudgets(req('owner_viewer'))).toBe(false);
  });
});

describe('budget for a dashboard period (mocked DB)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockAccounts = [acct(1, 'income', 'operating_income'), acct(3, 'expense', 'operating_expense')];
  });

  test('pro-rates a part-month and reports coverage', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 7, name: 'Budget FY2027', fy_start: '2026-03-01' }] })
      .mockResolvedValueOnce({ rows: [
        { budget_id: 7, account_id: 1, month_index: 8, amount: '3000' },   // Nov 2026
        { budget_id: 7, account_id: 3, month_index: 8, amount: '1200' },
        { budget_id: 7, account_id: 1, month_index: 7, amount: '2000' },   // Oct 2026 (trend only)
      ] });
    const b = await B.budgetForPeriod(51, '2026-11-01', '2026-11-15', ['2026-10', '2026-11']);
    expect(b.totals.operatingIncome).toBe(1500);
    expect(b.totals.netProfit).toBe(900);
    expect(b.prorated).toBe(true);
    expect(b.coverage).toBe(1);
    expect(b.trend.revenue).toEqual([2000, 3000]);
    expect(b.budgets).toEqual([{ id: 7, name: 'Budget FY2027', fyLabel: 'FY2027' }]);

    const cmp = B.compareWithActual(b, { operatingIncome: 1800, grossProfit: 1800, operatingExpenses: 1300, netProfit: 500 });
    expect(cmp.revenue).toMatchObject({ budget: 1500, actual: 1800, variance: 300, favourable: true });
    expect(cmp.operatingExpenses).toMatchObject({ budget: 600, actual: 1300, favourable: false });
  });

  test('a period only half covered by a budget says so', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 7, name: 'B', fy_start: '2026-03-01' }] })
      .mockResolvedValueOnce({ rows: [{ budget_id: 7, account_id: 1, month_index: 11, amount: '900' }] });   // Feb 2027
    const b = await B.budgetForPeriod(51, '2027-02-01', '2027-03-31', []);
    expect(b.coverage).toBeCloseTo(28 / 59, 2);
    expect(b.totals.operatingIncome).toBe(900);
  });

  test('no budget → null (dashboard shows no budget line)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await B.budgetForPeriod(51, '2026-11-01', '2026-11-30', [])).toBeNull();
    expect(B.compareWithActual(null, {})).toBeNull();
  });
});

describe('pack PDF with a frozen budget block', () => {
  const kpi = (v, c) => ({ value: v, changePct: c });
  const v = (b, a, fav) => ({ budget: b, actual: a, variance: a - b, variancePct: b ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null, favourable: fav });
  test('renders without throwing', async () => {
    const pack = {
      title: 'Test pack', status: 'published', period_from: '2026-11-01', period_to: '2026-11-30',
      published_at: '2026-12-01T08:00:00Z', published_by_name: 'Test Accountant', summary: null, section_notes: {},
      snapshot: {
        period: { from: '2026-11-01', to: '2026-11-30' }, comparison: { from: '2026-10-01', to: '2026-10-31' },
        finance: { available: true, kpis: { revenue: kpi(1000, 5), grossProfit: kpi(400, 2), grossMarginPct: { value: 40, changePts: -1 }, netProfit: kpi(-50, null),
          cash: kpi(900, 1), debtors: kpi(100, 0), creditors: kpi(80, 3) }, trend: { months: [], datasets: [] },
          budget: { budgets: [{ id: 1, name: 'B', fyLabel: 'FY2027' }], coverage: 0.5, prorated: true,
            revenue: v(1200, 1000, false), grossProfit: v(500, 400, false), operatingExpenses: v(400, 450, false), netProfit: v(100, -50, false) } },
      },
    };
    const buf = await renderPackPdf({ pack, companyName: 'Test Co' });
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
  });
});
