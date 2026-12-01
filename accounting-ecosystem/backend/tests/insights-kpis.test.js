/**
 * Insights Phase 3b — KPI library, targets, balance groups, alerts e-mail, PDF.
 * Pure logic only; fictional figures.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const lib = require('../modules/insights/services/kpiLibrary');
const kpiService = require('../modules/insights/services/kpiService');
const { _internal: A } = require('../modules/insights/services/kpiAlertService');
const { _internal: O } = require('../modules/insights/services/overviewService');
const access = require('../modules/insights/services/packAccess');
const { renderPackPdf } = require('../modules/insights/services/packPdf');

const pl = (o = {}) => ({ operatingIncome: 100000, otherIncome: 0, costOfSales: 40000, grossProfit: 60000, operatingExpenses: 30000,
  depreciation: 2000, operatingProfit: 28000, financeCosts: 4000, netProfit: 24000, ...o });
const bal = (o = {}) => ({ cash: 50000, debtors: 30000, creditors: 15000, inventory: 20000, currentAssets: 100000, currentLiabilities: 40000, ...o });
const value = (key, input) => lib.BY_KEY.get(key).compute(input);

describe('the library itself', () => {
  test('every KPI is complete and unique', () => {
    const keys = new Set();
    for (const k of lib.KPIS) {
      expect(keys.has(k.key)).toBe(false); keys.add(k.key);
      expect(k.key).toMatch(/^[a-z_]{2,40}$/);   // matches the DB CHECK in migration 198
      expect(lib.PACKS[k.pack]).toBeTruthy();
      expect(lib.UNITS).toContain(k.unit);
      expect(['higher', 'lower']).toContain(k.direction);
      expect(['finance', 'sales', 'people', 'fleet']).toContain(k.source);
      expect(k.how.length).toBeGreaterThan(20);
    }
    expect(lib.KPIS.filter(k => k.pack === 'retail').length).toBeGreaterThanOrEqual(4);
  });
});

describe('KPI maths', () => {
  const base = { days: 30, pl: pl(), prevPl: pl({ operatingIncome: 80000 }), bal: bal() };
  test('margins, ratios, days', () => {
    expect(value('gross_margin_pct', base)).toBe(60);
    expect(value('net_margin_pct', base)).toBe(24);
    expect(value('opex_ratio_pct', base)).toBe(30);
    expect(value('revenue_growth_pct', base)).toBe(25);
    expect(value('debtor_days', base)).toBe(9);          // 30 000 / 100 000 × 30
    expect(value('creditor_days', base)).toBe(6);        // 15 000 / 70 000 × 30 = 6.4 → 6
    expect(value('stock_days', base)).toBe(15);          // 20 000 / 40 000 × 30
    expect(value('current_ratio', base)).toBe(2.5);
    expect(value('quick_ratio', base)).toBe(2);
    expect(value('interest_cover', base)).toBe(7);
    expect(value('stock_turn', base)).toBeCloseTo(24.3, 1);   // 40 000 × 365/30 / 20 000
  });
  test('cash runway uses monthly costs without depreciation; no cash = 0 months', () => {
    // costs 74 000 per 30 days → per avg month 74 000 / (30 / 30.4375)
    expect(value('cash_runway_months', base)).toBeCloseTo(50000 / (74000 / (30 / 30.4375)), 1);
    expect(value('cash_runway_months', { ...base, bal: bal({ cash: -5000 }) })).toBe(0);
  });
  test('no revenue / no base → null, never a fake 0 or Infinity', () => {
    const none = { ...base, pl: pl({ operatingIncome: 0 }) };
    for (const k of ['gross_margin_pct', 'net_margin_pct', 'debtor_days', 'payroll_pct_revenue', 'fleet_cost_pct_revenue']) {
      expect(value(k, { ...none, payroll: { cost: 1, complete: true }, fleetCost: 5 })).toBeNull();
    }
    expect(value('revenue_growth_pct', { ...base, prevPl: pl({ operatingIncome: 0 }) })).toBeNull();
    expect(value('current_ratio', { ...base, bal: bal({ currentLiabilities: 0 }) })).toBeNull();
    expect(value('stock_days', { ...base, bal: bal({ inventory: 0 }) })).toBeNull();
    expect(value('interest_cover', { ...base, pl: pl({ financeCosts: 0 }) })).toBeNull();
  });
  test('payroll % only when every payroll month in the period is finalized', () => {
    expect(value('payroll_pct_revenue', { ...base, payroll: { cost: 25000, complete: true } })).toBe(25);
    expect(value('payroll_pct_revenue', { ...base, payroll: { cost: 25000, complete: false } })).toBeNull();
    expect(value('revenue_per_employee', { ...base, headcount: 4 })).toBe(25000);
    expect(value('fleet_cost_pct_revenue', { ...base, fleetCost: 3000 })).toBe(3);
  });
  test('retail pack', () => {
    const retail = { days: 30, retail: { sales: 115000, orders: 1000, items: 2500, tradingDays: 25, returns: 2300 } };
    expect(value('avg_basket', retail)).toBe(115);
    expect(value('items_per_sale', retail)).toBe(2.5);
    expect(value('daily_till_sales', retail)).toBe(4600);
    expect(value('returns_pct', retail)).toBe(2);
    expect(value('avg_basket', { days: 30, retail: { sales: 0, orders: 0 } })).toBeNull();
  });
});

describe('targets', () => {
  const higher = lib.BY_KEY.get('gross_margin_pct'), lower = lib.BY_KEY.get('debtor_days');
  test('status: higher is better', () => {
    expect(lib.statusOf(higher, 45, 40, 35)).toBe('green');
    expect(lib.statusOf(higher, 37, 40, 35)).toBe('amber');
    expect(lib.statusOf(higher, 30, 40, 35)).toBe('red');
    expect(lib.statusOf(higher, 39, 40, null)).toBe('red');
    expect(lib.statusOf(higher, 39, null, null)).toBe('none');
    expect(lib.statusOf(higher, null, 40, 35)).toBe('na');
  });
  test('status: lower is better', () => {
    expect(lib.statusOf(lower, 28, 30, 45)).toBe('green');
    expect(lib.statusOf(lower, 40, 30, 45)).toBe('amber');
    expect(lib.statusOf(lower, 60, 30, 45)).toBe('red');
  });
  test('warning level must sit on the right side of the target', () => {
    expect(lib.validateTarget(higher, 40, 35)).toBeNull();
    expect(lib.validateTarget(higher, 40, 45)).toMatch(/at or below/);
    expect(lib.validateTarget(lower, 30, 20)).toMatch(/at or above/);
    expect(lib.validateTarget(lower, 30, null)).toBeNull();
    expect(lib.validateTarget(higher, 'abc', null)).toMatch(/number/);
    expect(lib.validateTarget(undefined, 1, null)).toMatch(/Unknown/);
  });
  test('FY that contains the period end; label by end year', () => {
    expect(kpiService._internal.fyStartFor('2026-11-30', 3)).toBe('2026-03-01');
    expect(kpiService._internal.fyStartFor('2027-02-15', 3)).toBe('2026-03-01');
    expect(kpiService._internal.fyStartFor('2026-11-30', 1)).toBe('2026-01-01');
    expect(kpiService._internal.fyLabel('2026-03-01')).toBe('FY2027');
  });
});

describe('which KPIs are shown', () => {
  test('only KPIs whose sections the viewer has; switched-off KPIs never', () => {
    const input = { days: 30, pl: pl(), bal: bal(), retail: { sales: 1, orders: 1, items: 1, tradingDays: 1, returns: 0 } };
    const keys = av => lib.computeAll(input, av).map(x => x.def.key);
    expect(keys({ finance: false, sales: true, people: false, fleet: false })).toEqual(['avg_basket', 'items_per_sale', 'daily_till_sales', 'returns_pct']);
    expect(keys({ finance: true, sales: false, people: false, fleet: false })).not.toContain('stock_turn');   // retail pack needs sales
    expect(keys({ finance: true, sales: false, people: false, fleet: false })).not.toContain('payroll_pct_revenue');
    expect(lib.computeAll(input, { finance: true }, new Set(['gross_margin_pct'])).map(x => x.def.key)).not.toContain('gross_margin_pct');
  });
  test('a pack freezes only KPIs whose sources are in the pack', () => {
    const kp = { available: true, items: [
      { key: 'gross_margin_pct', status: 'green' }, { key: 'payroll_pct_revenue', status: 'red' }, { key: 'avg_basket', status: 'amber' }] };
    const f = kpiService.filterForSections(kp, { finance: true, sales: false, people: false, fleet: false });
    expect(f.items.map(i => i.key)).toEqual(['gross_margin_pct']);
    expect(f.counts).toEqual({ red: 0, amber: 0, green: 1 });
    expect(kpiService.filterForSections(kp, { finance: false, sales: false, people: true }).reason).toBe('excluded');
  });
});

describe('balance groups (Leo reporting groups)', () => {
  const accounts = [
    { id: 1, type: 'asset', reporting_group: 'bank_cash' }, { id: 2, type: 'liability', reporting_group: 'bank_cash' },
    { id: 3, type: 'asset', reporting_group: 'debtors' }, { id: 4, type: 'asset', reporting_group: 'inventory' },
    { id: 5, type: 'liability', reporting_group: 'creditors' }, { id: 6, type: 'liability', reporting_group: 'vat_liability' },
    { id: 7, type: 'asset', reporting_group: 'fixed_assets' }, { id: 8, type: 'liability', reporting_group: 'long_term_loans' },
  ];
  test('overdraft is a current liability, cash stays the net bank position', () => {
    const g = O.balanceGroups(accounts, {
      1: { debit: 1000, credit: 0 }, 2: { debit: 0, credit: 300 }, 3: { debit: 500, credit: 0 }, 4: { debit: 200, credit: 0 },
      5: { debit: 0, credit: 400 }, 6: { debit: 0, credit: 100 }, 7: { debit: 9999, credit: 0 }, 8: { debit: 0, credit: 8888 },
    });
    expect(g).toEqual({ cash: 700, debtors: 500, creditors: 400, inventory: 200, currentAssets: 1700, currentLiabilities: 800 });
  });
  test('month-end series accumulates lines up to each month end', () => {
    const lines = [
      { account_id: 3, debit: 100, credit: 0, date: '2026-01-10' },
      { account_id: 3, debit: 50, credit: 0, date: '2026-03-02' },
      { account_id: 5, debit: 0, credit: 30, date: '2025-12-31' },
    ];
    const s = O.balanceSeries(accounts, lines, ['2026-01', '2026-02', '2026-03']);
    expect(s.get('2026-01').debtors).toBe(100);
    expect(s.get('2026-02').debtors).toBe(100);
    expect(s.get('2026-03').debtors).toBe(150);
    expect(s.get('2026-01').creditors).toBe(30);   // earlier lines count from the start
  });
});

describe('alert e-mail', () => {
  test('names only, no figures, escaped', () => {
    const m = A.renderAlert('A&B <Ltd>', '2026-11', ['Debtor days', 'Gross margin'], ['Cash runway'], 'https://app.example/dashboard');
    expect(m.subject).toBe('A&B <Ltd>: 2 key ratios off target in November 2026');
    expect(m.html).toContain('A&amp;B &lt;Ltd&gt;');
    expect(m.html).toContain('Cash runway');
    expect(m.text).not.toMatch(/R\s?\d|\d%/);
    expect(m.html).toContain('https://app.example/dashboard');
  });
  test('previous month crosses the year', () => {
    expect(A.previousMonth('2027-01-05')).toEqual({ key: '2026-12', from: '2026-12-01', to: '2026-12-31' });
    expect(A.previousMonth('2028-03-01')).toEqual({ key: '2028-02', from: '2028-02-01', to: '2028-02-29' });
  });
});

describe('who may set targets', () => {
  test('accountant/practice + business owner; never owner_viewer', () => {
    for (const r of ['business_owner', 'accountant', 'practice_manager', 'administrator']) expect(access.canManageTargets({ user: { role: r } })).toBe(true);
    for (const r of ['owner_viewer', 'store_manager', 'payroll_admin', 'cashier']) expect(access.canManageTargets({ user: { role: r } })).toBe(false);
  });
});

describe('pack PDF with frozen key ratios', () => {
  test('renders', async () => {
    const pack = {
      title: 'KPI pack', status: 'published', period_from: '2026-11-01', period_to: '2026-11-30',
      published_at: '2026-12-01T08:00:00Z', published_by_name: 'Test Accountant', summary: null, section_notes: {},
      snapshot: { period: { from: '2026-11-01', to: '2026-11-30' }, comparison: { from: '2026-10-01', to: '2026-10-31' },
        kpis: { available: true, fyLabel: 'FY2027', items: [
          { key: 'gross_margin_pct', label: 'Gross margin', unit: 'pct', value: 41.2, target: 40, status: 'green' },
          { key: 'debtor_days', label: 'Debtor days', unit: 'days', value: 52, target: 30, status: 'red' },
          { key: 'avg_basket', label: 'Average basket', unit: 'money', value: 115.5, target: null, status: 'none' }] } },
    };
    const buf = await renderPackPdf({ pack, companyName: 'Test Co' });
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
  });
});
