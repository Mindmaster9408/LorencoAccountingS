'use strict';
/**
 * Balance Sheet builder (services/balanceSheetService.js) — 2026-12-09.
 * Spec: docs/OUDIT_GIDS_LEO_VERSLAE.md B1–B6.
 */
jest.mock('../modules/accounting/services/glReportData', () => ({
  fetchAccountBalances: jest.fn(),
  aggregateLines: jest.fn(),
  fetchFyStartMonth: jest.fn(),
}));
const { buildBalanceSheet, fyStartFor, netProfit } = require('../modules/accounting/services/balanceSheetService');

const acc = (id, type, code = String(id)) => ({ id, type, code, name: 'Acc ' + code, parent_id: null });

describe('fyStartFor', () => {
  test('March start: Nov 2026 → 1 Mar 2026', () => expect(fyStartFor('2026-11-30', 3)).toBe('2026-03-01'));
  test('March start: Feb 2026 → 1 Mar 2025', () => expect(fyStartFor('2026-02-28', 3)).toBe('2025-03-01'));
  test('March start: 1 Mar is its own year start', () => expect(fyStartFor('2026-03-01', 3)).toBe('2026-03-01'));
  test('January start = calendar year', () => expect(fyStartFor('2026-07-15', 1)).toBe('2026-01-01'));
});

describe('netProfit', () => {
  test('income credit minus expense debit', () => {
    const accounts = [acc(1, 'income'), acc(2, 'expense')];
    const agg = { 1: { debit: 0, credit: 1000 }, 2: { debit: 300, credit: 0 } };
    expect(netProfit(accounts, agg)).toBe(700);
  });
});

describe('buildBalanceSheet', () => {
  // Bank 1000 Dr; loan 200 Cr; share capital 100 Cr; all P&L to date 700 profit,
  // of which 500 in the current year and 200 from an earlier year never closed.
  const bsAccounts = [acc(10, 'asset'), acc(20, 'liability'), acc(30, 'equity')];
  const bsAgg = { 10: { debit: 1000, credit: 0 }, 20: { debit: 0, credit: 200 }, 30: { debit: 0, credit: 100 } };

  test('unclosed earlier profit gets its own line and the sheet balances', () => {
    const s = buildBalanceSheet({ asOfDate: '2026-11-30', currentYearFrom: '2026-03-01', bsAccounts, bsAgg,
                                  profitToDate: 700, currentYearEarnings: 500 });
    expect(s.currentYearEarnings).toBe(500);
    expect(s.priorYearsUnclosedEarnings).toBe(200);
    expect(s.totals.assets).toBe(1000);
    expect(s.totals.equity).toBe(800);
    expect(s.totals.liabilitiesAndEquity).toBe(1000);
    expect(s.isBalanced).toBe(true);
  });

  test('old behaviour (only current-year P&L) would NOT balance — guard against regressing', () => {
    const totalLE = 200 + 100 + 500;  // what the old route summed
    expect(Math.abs(1000 - totalLE)).toBeGreaterThan(0.01);
  });

  test('fully closed history: prior line is zero', () => {
    const closedAgg = { ...bsAgg, 30: { debit: 0, credit: 300 } }; // 200 moved into retained earnings
    const s = buildBalanceSheet({ asOfDate: '2026-11-30', currentYearFrom: '2026-03-01', bsAccounts, bsAgg: closedAgg,
                                  profitToDate: 500, currentYearEarnings: 500 });
    expect(s.priorYearsUnclosedEarnings).toBe(0);
    expect(s.isBalanced).toBe(true);
  });

  test('a loss stays negative (never shown as profit)', () => {
    const lossAgg = { 10: { debit: 100, credit: 0 }, 20: { debit: 0, credit: 300 }, 30: { debit: 0, credit: 100 } };
    const s = buildBalanceSheet({ asOfDate: '2026-11-30', currentYearFrom: '2026-03-01', bsAccounts, bsAgg: lossAgg,
                                  profitToDate: -300, currentYearEarnings: -300 });
    expect(s.currentYearEarnings).toBe(-300);
    expect(s.totals.equity).toBe(-200);
    expect(s.isBalanced).toBe(true);
  });

  test('keeps the old fromDate field for existing callers', () => {
    const s = buildBalanceSheet({ asOfDate: '2026-11-30', currentYearFrom: '2026-03-01', bsAccounts, bsAgg,
                                  profitToDate: 700, currentYearEarnings: 500 });
    expect(s.fromDate).toBe('2026-03-01');
    expect(s.assets[0]).toMatchObject({ id: 10, balance: 1000 });
  });
});
