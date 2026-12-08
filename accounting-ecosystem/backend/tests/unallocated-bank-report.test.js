'use strict';
/**
 * GET /api/accounting/reports/unallocated-bank-transactions (2026-12-08)
 * - reads past the 1000-row PostgREST cap (count + totalAmount cover every line)
 * - applies the bank + date filters
 * - limit / offset return one page while count / totalAmount stay complete
 * - invalid filters are refused with 400 instead of being ignored
 * The route runs for real; only Supabase and auth are faked. Data is fictional.
 */

const mockState = { rows: [], filters: [], pageCap: 1000 };

function mockQuery() {
  const f = [];
  let range = null;
  const q = {
    select() { return q; },
    eq(col, v) { f.push(['eq', col, v]); return q; },
    gte(col, v) { f.push(['gte', col, v]); return q; },
    lte(col, v) { f.push(['lte', col, v]); return q; },
    order() { return q; },
    range(a, b) { range = [a, b]; return q; },
    then(resolve) {
      mockState.filters.push(f.slice());
      let rows = mockState.rows.filter(r => f.every(([op, col, v]) =>
        op === 'eq' ? r[col] === v : op === 'gte' ? r[col] >= v : r[col] <= v));
      rows = rows.sort((a, b) => a.id - b.id);
      // like PostgREST: never more than the server cap per request, with or without .range()
      rows = range ? rows.slice(range[0], Math.min(range[1] + 1, range[0] + mockState.pageCap)) : rows.slice(0, mockState.pageCap);
      return Promise.resolve({ data: rows, error: null }).then(resolve);
    },
  };
  return q;
}

jest.mock('../config/database', () => ({ supabase: { from: () => mockQuery() } }));
jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn() }));
jest.mock('../modules/accounting/middleware/auth', () => ({
  authenticate: (req, res, next) => { req.user = { companyId: 51, id: 1 }; req.companyId = 51; next(); },
  hasPermission: () => (req, res, next) => next(),
}));

const express = require('express');
const reportsRouter = require('../modules/accounting/routes/reports');

const app = express();
app.use('/api/accounting/reports', reportsRouter);
const URL = '/api/accounting/reports/unallocated-bank-transactions';
let server, base;
beforeAll(done => { server = app.listen(0, () => { base = 'http://127.0.0.1:' + server.address().port; done(); }); });
afterAll(done => { server.close(done); });
// GET helper: same shape as supertest (status + body)
async function get(query) {
  const qs = new URLSearchParams(Object.entries(query || {}).map(([k, v]) => [k, String(v)])).toString();
  const r = await fetch(base + URL + (qs ? '?' + qs : ''));
  return { status: r.status, body: await r.json() };
}

function makeRows(n, bankId, startId, date) {
  return Array.from({ length: n }, (_, i) => ({
    id: startId + i, company_id: 51, status: 'unmatched', bank_account_id: bankId,
    date, description: 'Fictional line ' + (startId + i), amount: -10, reference: null,
  }));
}

beforeEach(() => { mockState.rows = []; mockState.filters = []; mockState.pageCap = 1000; });

test('counts every line past the 1000-row cap (also when the server cap is lower than the page size)', async () => {
  mockState.rows = makeRows(2500, 4, 1, '2026-03-15');
  mockState.pageCap = 700;
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.body.count).toBe(2500);
  expect(res.body.returned).toBe(2500);
  expect(res.body.totalAmount).toBe(-25000);
  expect(res.body.hasMore).toBe(false);
});

test('applies bank and date filters', async () => {
  mockState.rows = [
    ...makeRows(3, 4, 1, '2026-03-10'),
    ...makeRows(2, 5, 100, '2026-03-10'),
    ...makeRows(4, 4, 200, '2026-05-01'),
    { id: 300, company_id: 99, status: 'unmatched', bank_account_id: 4, date: '2026-03-10', amount: -1 },
    { id: 301, company_id: 51, status: 'matched', bank_account_id: 4, date: '2026-03-10', amount: -1 },
  ];
  const res = await get({ bankAccountId: 4, dateFrom: '2026-03-01', dateTo: '2026-03-31' });
  expect(res.status).toBe(200);
  expect(res.body.count).toBe(3);
  expect(res.body.transactions.map(t => t.id)).toEqual([3, 2, 1]);
  expect(res.body.filters).toEqual({ bankAccountId: 4, dateFrom: '2026-03-01', dateTo: '2026-03-31' });
});

test('limit + offset return one page; count and total still cover everything', async () => {
  mockState.rows = makeRows(450, 4, 1, '2026-03-15');
  const res = await get({ limit: 200, offset: 400 });
  expect(res.body.count).toBe(450);
  expect(res.body.returned).toBe(50);
  expect(res.body.offset).toBe(400);
  expect(res.body.hasMore).toBe(false);
  expect(res.body.totalAmount).toBe(-4500);
  const first = await get({ limit: 200 });
  expect(first.body.returned).toBe(200);
  expect(first.body.hasMore).toBe(true);
});

test('newest first', async () => {
  mockState.rows = [...makeRows(1, 4, 1, '2026-01-01'), ...makeRows(1, 4, 2, '2026-06-01'), ...makeRows(1, 4, 3, '2026-03-01')];
  const res = await get();
  expect(res.body.transactions.map(t => t.date)).toEqual(['2026-06-01', '2026-03-01', '2026-01-01']);
});

test.each([
  [{ dateFrom: '01/03/2026' }],
  [{ dateTo: '2026-3-1' }],
  [{ dateFrom: '2026-04-01', dateTo: '2026-03-01' }],
  [{ bankAccountId: 'abc' }],
  [{ limit: 0 }],
  [{ offset: -5 }],
])('refuses invalid filter %o with 400', async (query) => {
  const res = await get(query);
  expect(res.status).toBe(400);
});
