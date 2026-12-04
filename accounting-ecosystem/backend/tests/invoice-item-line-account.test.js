'use strict';

// resolveItemLineAccounts — item lines saved without an income account get the
// item's current income account at post time (2026-12-04, co 40 INV-0001..3).

const itemRows = [];
const calls = [];

jest.mock('../config/database', () => ({
  supabase: {
    from: (table) => {
      const q = { table, filters: [] };
      const api = {
        select: () => api,
        eq: (col, val) => { q.filters.push(['eq', col, val]); return api; },
        in: (col, vals) => {
          q.filters.push(['in', col, vals]);
          calls.push(q);
          const companyId = q.filters.find(f => f[1] === 'company_id')[2];
          return Promise.resolve({
            data: itemRows.filter(r => r.company_id === companyId && vals.includes(r.id)),
            error: null,
          });
        },
      };
      return api;
    },
  },
}));
jest.mock('../shared/services/email', () => ({ sendEmail: jest.fn() }));

const { resolveItemLineAccounts } = require('../modules/accounting/services/customerInvoiceCore');

beforeEach(() => {
  itemRows.length = 0;
  calls.length = 0;
  itemRows.push(
    { id: 67, company_id: 40, income_account_id: 1467 },
    { id: 68, company_id: 40, income_account_id: null },
    { id: 90, company_id: 51, income_account_id: 999 },
  );
});

test('item line without account gets the item income account', async () => {
  const lines = [{ id: 1, item_id: 67, account_id: null, line_total: '629.00' }];
  const r = await resolveItemLineAccounts(40, lines);
  expect(r.updates).toEqual([[1, 1467]]);
  expect(lines[0].account_id).toBe(1467);
});

test('line that already has an account is never changed and no query runs', async () => {
  const lines = [{ id: 2, item_id: 67, account_id: 555, line_total: '100' }];
  const r = await resolveItemLineAccounts(40, lines);
  expect(r.updates).toEqual([]);
  expect(lines[0].account_id).toBe(555);
  expect(calls.length).toBe(0);
});

test('item without an income account stays unresolved (post then refuses with a clear 422)', async () => {
  const lines = [{ id: 3, item_id: 68, account_id: null, line_total: '50' }];
  const r = await resolveItemLineAccounts(40, lines);
  expect(r.updates).toEqual([]);
  expect(lines[0].account_id).toBeNull();
});

test('tenant safety: an item of another company is never used', async () => {
  const lines = [{ id: 4, item_id: 90, account_id: null, line_total: '10' }];
  const r = await resolveItemLineAccounts(40, lines);
  expect(r.updates).toEqual([]);
  expect(lines[0].account_id).toBeNull();
  expect(calls[0].filters).toContainEqual(['eq', 'company_id', 40]);
});

test('account lines without item are left alone', async () => {
  const lines = [{ id: 5, item_id: null, account_id: null, line_total: '10' }];
  const r = await resolveItemLineAccounts(40, lines);
  expect(r.updates).toEqual([]);
  expect(calls.length).toBe(0);
});
