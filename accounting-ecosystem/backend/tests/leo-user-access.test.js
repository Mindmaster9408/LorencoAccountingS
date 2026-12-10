/**
 * Leo-only user access levels (migration 217, 2026-12-10, Ruan):
 * "customers & suppliers only" — server allow-list, Leo role mapping, guard.
 */
'use strict';

const mockState = { row: null, error: null, calls: 0 };
jest.mock('../config/database', () => ({
  supabase: {
    from: () => {
      const q = {
        select: () => q, eq: () => q,
        maybeSingle: async () => { mockState.calls++; return { data: mockState.row, error: mockState.error }; },
      };
      return q;
    },
  },
}));

const A = require('../modules/accounting/services/leoUserAccess');
const leoAuth = require('../modules/accounting/middleware/auth');

const CS = 'customers_suppliers';
const ok = (m, u) => A.isPathAllowed(CS, m, u);

describe('allow-list (services/leoUserAccess.js)', () => {
  test('customer + supplier work is allowed (capture and post)', () => {
    expect(ok('GET', '/api/accounting/customer-invoices?status=draft')).toBe(true);
    expect(ok('POST', '/api/accounting/customer-invoices')).toBe(true);
    expect(ok('POST', '/api/accounting/customer-invoices/12/post')).toBe(true);
    expect(ok('GET', '/api/accounting/customer-invoices/aging')).toBe(true);
    expect(ok('POST', '/api/accounting/quotes')).toBe(true);
    expect(ok('POST', '/api/accounting/credit-notes')).toBe(true);
    expect(ok('PUT', '/api/accounting/items/5')).toBe(true);
    expect(ok('GET', '/api/accounting/customer-statements/9')).toBe(true);
    expect(ok('POST', '/api/accounting/pos/customers')).toBe(true);
    expect(ok('POST', '/api/accounting/suppliers/invoices')).toBe(true);
    expect(ok('POST', '/api/accounting/suppliers/payments')).toBe(true);
    expect(ok('POST', '/api/accounting/suppliers/credit-notes/3/post')).toBe(true);
    expect(ok('GET', '/api/accounting/supplier-statements/4')).toBe(true);
    expect(ok('GET', '/api/accounting/user-access/me')).toBe(true);
    expect(ok('GET', '/api/accounting/company/7')).toBe(true);
    expect(ok('GET', '/api/accounting/accounts')).toBe(true);
    expect(ok('GET', '/api/accounting/bank/accounts')).toBe(true);
    expect(ok('GET', '/api/accounting/vat-settings/active')).toBe(true);
  });

  test('the rest of the books is denied', () => {
    for (const u of ['/api/accounting/journals', '/api/accounting/bank/transactions', '/api/accounting/bank/staging',
      '/api/accounting/reports/balance-sheet', '/api/accounting/vat', '/api/accounting/vat-returns', '/api/accounting/paye/config',
      '/api/accounting/dashboard', '/api/accounting/kv', '/api/accounting/audit', '/api/accounting/sean-chat/message',
      '/api/accounting/pos/daily-totals', '/api/accounting/pos/sales', '/api/accounting/user-access',
      '/api/accounting/accounts/5', '/api/accounting/year-end', '/api/accounting/opening-balances',
      '/api/accounting/historical-comparatives', '/api/accounting/employees', '/api/accounting/integrations']) {
      expect(ok('GET', u)).toBe(false);
    }
  });

  test('read-only entries refuse writes', () => {
    expect(ok('POST', '/api/accounting/accounts')).toBe(false);
    expect(ok('POST', '/api/accounting/bank/accounts')).toBe(false);
    expect(ok('PUT', '/api/accounting/company/7')).toBe(false);
    expect(ok('POST', '/api/accounting/vat-settings')).toBe(false);
    expect(ok('PUT', '/api/accounting/user-access/40')).toBe(false);
  });

  test('look-alike and climbing paths are refused', () => {
    expect(ok('GET', '/api/accounting/suppliers-export')).toBe(false);
    expect(ok('GET', '/api/accounting/suppliers/../journals')).toBe(false);
    expect(ok('GET', '/api/accounting/customer-invoicesX')).toBe(false);
    expect(ok('GET', '/API/ACCOUNTING/SUPPLIERS/')).toBe(true);   // Express is case-insensitive
  });

  test('no level = unrestricted; unknown level = deny', () => {
    expect(A.isPathAllowed(null, 'GET', '/api/accounting/journals')).toBe(true);
    expect(A.isPathAllowed('weird', 'GET', '/api/accounting/suppliers')).toBe(false);
  });
});

describe('Leo role mapping (middleware/auth.js)', () => {
  const run = (user, level) => {
    const req = { user: { ...user }, companyId: 51, leoAccessLevel: level };
    leoAuth.authenticate(req, {}, () => {});
    return req.user;
  };

  test('restricted user becomes arap_clerk in Leo only', () => {
    expect(run({ userId: 40, role: 'receiving_clerk' }, CS).role).toBe('arap_clerk');
    expect(run({ userId: 28, role: 'district_manager' }, CS).role).toBe('arap_clerk');
  });
  test('no level = unchanged mapping', () => {
    expect(run({ userId: 40, role: 'accountant' }, undefined).role).toBe('accountant');
  });
  test('super admin is never narrowed', () => {
    expect(run({ userId: 1, role: 'super_admin', isSuperAdmin: true }, CS).role).toBe('admin');
  });

  test('arap_clerk permissions: capture + post AR/AP, never void/reverse/bank/journals', () => {
    const P = leoAuth.PERMISSIONS;
    for (const k of ['ar.invoice.create', 'ar.invoice.post', 'ar.invoice.send', 'ar.payment.record', 'ar.credit_note.post',
      'ap.invoice.create', 'ap.invoice.edit', 'ap.payment.record', 'ap.credit_note.post']) {
      expect(P[k]).toContain('arap_clerk');
    }
    for (const k of ['ar.invoice.void', 'ar.payment.void', 'ap.invoice.void', 'ap.payment.void', 'ap.purchase_order.approve',
      'journal.view', 'journal.create', 'bank.manage', 'bank.allocate', 'report.view', 'user.edit', 'audit.view']) {
      expect(P[k]).not.toContain('arap_clerk');
    }
    expect(leoAuth.validatePermissionMap()).toEqual([]);
  });
});

describe('leoAccessGuard', () => {
  const call = async (user, url, method = 'GET') => {
    const req = { user, companyId: 51, method, originalUrl: url };
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    let passed = false;
    await A.leoAccessGuard(req, res, () => { passed = true; });
    return { passed, res, req };
  };
  beforeEach(() => { A._internal._cache.clear(); mockState.row = null; mockState.error = null; mockState.calls = 0; });

  test('restricted user: suppliers pass, journals get 403', async () => {
    mockState.row = { access_level: CS };
    const a = await call({ userId: 40, role: 'receiving_clerk' }, '/api/accounting/suppliers');
    expect(a.passed).toBe(true);
    expect(a.req.leoAccessLevel).toBe(CS);
    const b = await call({ userId: 40, role: 'receiving_clerk' }, '/api/accounting/journals');
    expect(b.passed).toBe(false);
    expect(b.res.code).toBe(403);
    expect(b.res.body.code).toBe('LEO_ACCESS_RESTRICTED');
    expect(mockState.calls).toBe(1);   // second request served from the 60 s cache
  });

  test('unrestricted user passes everywhere', async () => {
    const a = await call({ userId: 7, role: 'accountant' }, '/api/accounting/journals');
    expect(a.passed).toBe(true);
    expect(a.req.leoAccessLevel).toBeUndefined();
  });

  test('super admin skips the lookup', async () => {
    const a = await call({ userId: 1, isSuperAdmin: true }, '/api/accounting/journals');
    expect(a.passed).toBe(true);
    expect(mockState.calls).toBe(0);
  });

  test('DB error fails CLOSED (503)', async () => {
    mockState.error = { message: 'down' };
    const a = await call({ userId: 40, role: 'receiving_clerk' }, '/api/accounting/suppliers');
    expect(a.passed).toBe(false);
    expect(a.res.code).toBe(503);
  });

  test('invalidate() drops the cached level at once', async () => {
    mockState.row = { access_level: CS };
    await call({ userId: 40 }, '/api/accounting/suppliers');
    mockState.row = null;
    A.invalidate(51, 40);
    const b = await call({ userId: 40 }, '/api/accounting/journals');
    expect(b.passed).toBe(true);
  });
});
