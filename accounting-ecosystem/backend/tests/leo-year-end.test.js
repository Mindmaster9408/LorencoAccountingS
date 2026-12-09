'use strict';

/**
 * Ledger Leo Year-End screen (2026-12-01). Fictional data only.
 *   - shared close plan: closing lines + FY ranges (pure)
 *   - reports leave closing journals out by default; the balance sheet keeps them
 *   - Retained Earnings is an account role (standard 3100), not a sub_type nobody sets
 */

const fs = require('fs');
const path = require('path');

const mockQueries = [];
jest.mock('../config/database', () => ({
  supabase: {
    from: () => {
      const chain = {};
      for (const m of ['select', 'eq', 'in']) chain[m] = () => chain;
      chain.then = (resolve) => Promise.resolve({ data: [], error: null }).then(resolve);
      chain.maybeSingle = async () => ({ data: null, error: null });
      return chain;
    },
  },
}));
jest.mock('../modules/accounting/config/database', () => ({
  query: jest.fn(async (sql) => { mockQueries.push(sql); return { rows: [{ count: 0 }] }; }),
  getClient: async () => { throw new Error('not used'); },
}));

const { buildClosingLines, financialYearRange } = require('../modules/accounting/routes/yearEnd');
const { fetchAccountBalances } = require('../modules/accounting/services/glReportData');
const { ROLES } = require('../modules/accounting/services/accountRoles');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const RE = { id: 50, code: '3100', name: 'Retained Earnings' };

describe('buildClosingLines', () => {
  test('profit: income debited, expenses credited, profit credited to retained earnings', () => {
    const r = buildClosingLines([
      { id: 1, code: '4000', name: 'Sales', type: 'income', debit: '100.00', credit: '1100.00' },
      { id: 2, code: '6000', name: 'Rent', type: 'expense', debit: '400.00', credit: '0' },
      { id: 3, code: '6100', name: 'Idle', type: 'expense', debit: '50', credit: '50' },
    ], RE);
    expect(r.lines.map(l => [l.code, l.debit, l.credit])).toEqual([
      ['4000', 1000, 0], ['6000', 0, 400], ['3100', 0, 600],
    ]);
    expect(r).toMatchObject({ totalIncome: 1000, totalExpense: 400, netIncome: 600, totalDebit: 1000, totalCredit: 1000 });
  });

  test('loss: retained earnings debited', () => {
    const r = buildClosingLines([
      { id: 1, code: '4000', name: 'Sales', type: 'income', debit: '0', credit: '200' },
      { id: 2, code: '6000', name: 'Rent', type: 'expense', debit: '500', credit: '0' },
    ], RE);
    expect(r.netIncome).toBe(-300);
    expect(r.lines[2]).toMatchObject({ accountId: 50, debit: 300, credit: 0 });
    expect(r.totalDebit).toBe(r.totalCredit);
  });

  test('no retained earnings account → no RE line (the plan blocks the close)', () => {
    const r = buildClosingLines([{ id: 1, code: '4000', name: 'Sales', type: 'income', debit: '0', credit: '10' }], null);
    expect(r.lines).toHaveLength(1);
  });
});

describe('financialYearRange (SA naming: FY = year it ends in)', () => {
  test('February year end → FY2026 = 2025-03-01 to 2026-02-28', () => {
    expect(financialYearRange(2026, 3)).toEqual({ fromDate: '2025-03-01', toDate: '2026-02-28', label: 'FY2026' });
  });
  test('leap year end', () => {
    expect(financialYearRange(2028, 3).toDate).toBe('2028-02-29');
  });
  test('December year end = calendar year', () => {
    expect(financialYearRange(2025, 1)).toEqual({ fromDate: '2025-01-01', toDate: '2025-12-31', label: 'FY2025' });
  });
  test('June year end → FY2026 = 2025-07-01 to 2026-06-30', () => {
    expect(financialYearRange(2026, 7)).toEqual({ fromDate: '2025-07-01', toDate: '2026-06-30', label: 'FY2026' });
  });
});

describe('reports and closing journals', () => {
  beforeEach(() => { mockQueries.length = 0; });

  test('default: closing journals are left out (pre-closing view)', async () => {
    await fetchAccountBalances(51, { fromDate: '2025-03-01', toDate: '2026-02-28', types: ['income', 'expense'] });
    expect(mockQueries).toHaveLength(2);
    for (const sql of mockQueries) expect(sql).toMatch(/source_type IS DISTINCT FROM 'year_end_close'/);
  });

  test('includeYearEndClose: closing journals are counted (post-closing view)', async () => {
    await fetchAccountBalances(51, { asOfDate: '2026-02-28', includeYearEndClose: true });
    for (const sql of mockQueries) expect(sql).not.toMatch(/year_end_close/);
  });

  test('the balance sheet (JSON + PDF) uses the post-closing view for all its queries', () => {
    // 2026-12-09: both routes build the sheet through services/balanceSheetService.js
    const src = read('backend/modules/accounting/routes/reports.js');
    const bs = src.slice(src.indexOf("router.get('/balance-sheet'"), src.indexOf("router.get('/profit-loss'"));
    expect((bs.match(/getBalanceSheet\(/g) || []).length).toBe(2);
    expect(bs).not.toMatch(/fetchAccountBalances\(/);
    const svc = read('backend/modules/accounting/services/balanceSheetService.js');
    const calls = svc.match(/fetchAccountBalances\(companyId, \{[^}]*\}/g) || [];
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c).toMatch(/includeYearEndClose: true/);
    const pl = src.slice(src.indexOf("router.get('/profit-loss'"));
    expect(pl.slice(0, 2000)).not.toMatch(/includeYearEndClose/);
  });
});

describe('retained earnings = account role', () => {
  test('role defined with standard code 3100 (equity)', () => {
    expect(ROLES.retained_earnings).toMatchObject({ code: '3100', type: 'equity' });
  });

  test('migration 202 allows the role in account_roles', () => {
    const sql = read('backend/config/migrations/202_account_role_retained_earnings.sql');
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS account_roles_role_check/);
    expect(sql).toMatch(/'retained_earnings'/);
    for (const r of ['ar_control', 'ap_control', 'vat_input', 'vat_output']) expect(sql).toContain(`'${r}'`);
  });

  test('year-end lookup falls back to the role', () => {
    const src = read('backend/modules/accounting/services/accountLookups.js');
    expect(src).toMatch(/roles\.retained_earnings/);
  });
});

describe('wiring', () => {
  test('preview and close share one plan; preview is read-only (report.view)', () => {
    const src = read('backend/modules/accounting/routes/yearEnd.js');
    expect(src).toMatch(/router\.get\('\/preview', authenticate, hasPermission\('report\.view'\)/);
    expect(src).toMatch(/router\.get\('\/years', authenticate, hasPermission\('report\.view'\)/);
    expect((src.match(/await buildClosePlan\(/g) || []).length).toBe(2);
    const preview = src.slice(src.indexOf("router.get('/preview'"), src.indexOf("router.post('/close'"));
    expect(preview).not.toMatch(/INSERT|UPDATE|DELETE/);
  });

  test('screen + nav link; no browser storage writes', () => {
    const html = read('frontend-accounting/year-end.html');
    expect(html).toMatch(/\/api\/accounting\/year-end/);
    expect(html).not.toMatch(/localStorage\.setItem|sessionStorage|safeLocalStorage|indexedDB/);
    expect(read('frontend-accounting/js/navigation.js')).toMatch(/year-end\.html">Year-End Close/);
  });
});
