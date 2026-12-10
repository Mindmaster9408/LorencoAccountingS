'use strict';
/**
 * Historical comparatives → GL: which account+months collide with live GL activity
 * (historicalComparativeGlPostingService.findConflictKeys). 2026-12-10.
 */
jest.mock('../config/database', () => ({ supabase: {} }));
jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn() }));
const { findConflictKeys } = require('../modules/accounting/services/historicalComparativeGlPostingService');

const MAR = { account_id: 67, period_start: '2025-03-01', period_end: '2025-03-31' };
const APR = { account_id: 67, period_start: '2025-04-01', period_end: '2025-04-30' };
const line = (o) => ({ account_id: 67, reversal_of_journal_id: null, reversed_by_journal_id: null, ...o });

describe('findConflictKeys', () => {
  test('real activity in the month is a conflict', () => {
    const keys = findConflictKeys([MAR], [line({ journal_id: 1, date: '2025-03-01' })]);
    expect([...keys]).toEqual(['67|2025-03-01']);
  });

  test('journal + its reversal in the same month cancel out — no conflict (Turkstra 1 / 3860)', () => {
    const keys = findConflictKeys([MAR], [
      line({ journal_id: 1, date: '2025-03-01', reversed_by_journal_id: 3860 }),
      line({ journal_id: 3860, date: '2025-03-01', reversal_of_journal_id: 1 }),
    ]);
    expect(keys.size).toBe(0);
  });

  test('a reversed pair plus other real activity is still a conflict', () => {
    const keys = findConflictKeys([MAR], [
      line({ journal_id: 1, date: '2025-03-01', reversed_by_journal_id: 3860 }),
      line({ journal_id: 3860, date: '2025-03-01', reversal_of_journal_id: 1 }),
      line({ journal_id: 9, date: '2025-03-15' }),
    ]);
    expect(keys.has('67|2025-03-01')).toBe(true);
  });

  test('pair split across two months: both months still conflict', () => {
    const keys = findConflictKeys([MAR, APR], [
      line({ journal_id: 1, date: '2025-03-20', reversed_by_journal_id: 50 }),
      line({ journal_id: 50, date: '2025-04-02', reversal_of_journal_id: 1 }),
    ]);
    expect(keys.has('67|2025-03-01')).toBe(true);
    expect(keys.has('67|2025-04-01')).toBe(true);
  });

  test('other accounts and other months are ignored', () => {
    const keys = findConflictKeys([MAR], [
      line({ account_id: 99, journal_id: 2, date: '2025-03-10' }),
      line({ journal_id: 3, date: '2025-04-10' }),
    ]);
    expect(keys.size).toBe(0);
  });
});
