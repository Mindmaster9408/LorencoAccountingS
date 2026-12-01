/**
 * Insights metrics — pure logic for People (Paytime payroll), Group view and
 * Assets cost dating.
 */
jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const { _internal: P } = require('../modules/insights/services/peopleFleetSections');
const { _internal: G } = require('../modules/insights/services/groupService');
const { _internal: A } = require('../modules/assets/services/overviewService');

describe('payroll summary (Paytime annual-analysis rules)', () => {
  const snap = (emp, period, created, out) => ({ employee_id: emp, period_key: period, created_at: created, calculation_output: out });

  test('latest locked snapshot per employee + period; cost to company = gross + UIF employer + SDL', () => {
    const months = P.summarisePayroll([
      snap(1, '2026-10', '2026-10-25T10:00:00Z', { gross: 10000, net: 8000, paye: 1500, uif: 100, uif_employer: 100, sdl: 100 }),
      snap(1, '2026-10', '2026-10-26T10:00:00Z', { gross: 12000, net: 9500, paye: 2000, uif: 120, uif_employer: 120, sdl: 120 }), // newer wins
      snap(2, '2026-10', '2026-10-26T10:00:00Z', { gross: 5000, net: 4600, paye: 300, uif: 50, uif_employer: 50, sdl: 0 }),
      snap(2, '2026-11', '2026-11-26T10:00:00Z', { gross: 5000, net: 4600 }),
    ]);
    expect(months.get('2026-10')).toEqual({ gross: 17000, net: 14100, paye: 2300, uif: 170, uifEmployer: 170, sdl: 120, costToCompany: 17290, employees: 2 });
    expect(months.get('2026-11')).toMatchObject({ gross: 5000, costToCompany: 5000, employees: 1 });
  });

  test('sums only the months asked for and counts finalized months', () => {
    const months = new Map([['2026-09', { gross: 1, net: 1, paye: 0, uif: 0, uifEmployer: 0, sdl: 0, costToCompany: 1 }],
                            ['2026-10', { gross: 2, net: 2, paye: 0, uif: 0, uifEmployer: 0, sdl: 0, costToCompany: 2 }]]);
    expect(P.sumMonths(months, ['2026-10', '2026-11'])).toMatchObject({ gross: 2, costToCompany: 2, finalizedMonths: 1 });
  });

  test('month keys span years; nextMonth rolls over', () => {
    expect(P.monthKeys('2026-11-15', '2027-02-03')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(P.nextMonth('2026-12')).toBe('2027-01');
  });
});

describe('group view', () => {
  const company = { modules_enabled: ['insights', 'payroll'] };
  test('same gates as opening Insights in that company', () => {
    expect(G.passesInsightsGates({ isSuperAdmin: false, company, appRows: [], membership: { apps_access: null } })).toBe(true);
    expect(G.passesInsightsGates({ isSuperAdmin: false, company: { modules_enabled: ['payroll'] }, appRows: [], membership: {} })).toBe(false);
    expect(G.passesInsightsGates({ isSuperAdmin: false, company, appRows: ['payroll'], membership: {} })).toBe(false);
    expect(G.passesInsightsGates({ isSuperAdmin: false, company, appRows: [], membership: { apps_access: ['pos'] } })).toBe(false);
    expect(G.passesInsightsGates({ isSuperAdmin: true, company: { modules_enabled: [] }, appRows: ['pos'], membership: { apps_access: [] } })).toBe(true);
  });
  test('totals skip blanks; all-blank column stays blank', () => {
    const t = G.totalsOf([
      { revenue: 100, netProfit: -20, cash: null, tillSales: null, payrollCost: 50, headcount: 3, fleetCost: null },
      { revenue: 50.555, netProfit: 10, cash: 5, tillSales: null, payrollCost: null, headcount: 2, fleetCost: null },
    ]);
    expect(t).toEqual({ revenue: 150.56, netProfit: -10, cash: 5, tillSales: null, payrollCost: 50, headcount: 5, fleetCost: null });
  });
});

describe('asset running-cost dating', () => {
  test('renewal cost dated by issue date, else capture date', () => {
    expect(A.renewalCostDate({ issue_date: '2025-03-01', created_at: '2026-11-30T09:00:00Z' })).toBe('2025-03-01');
    expect(A.renewalCostDate({ issue_date: null, created_at: '2026-11-30T09:00:00Z' })).toBe('2026-11-30');
  });
  test('sumCosts', () => {
    expect(A.sumCosts({ fuel: [{ cost: 10.005 }], services: [{ cost: 5 }, { cost: null }], renewals: [{ cost: 1 }] }))
      .toEqual({ fuel: 10.01, service: 5, renewal: 1, total: 16.01 });
  });
});
