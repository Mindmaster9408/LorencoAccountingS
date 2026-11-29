'use strict';

/**
 * Audit K2 (2026-11-27): brute-force protection on password login and the POS
 * manager PIN; audit K1: Sean / Inter-Company refuse a request without a company.
 * Fictional data only.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-for-checks-123';

const bcrypt = require('bcryptjs');

// ── Supabase stub: answers per table ────────────────────────────────────────
const mockTableData = {};
function mockChain(table) {
  const result = () => mockTableData[table] || { data: null, error: null };
  const q = {
    select: () => q, eq: () => q, in: () => q, or: () => q, is: () => q, order: () => q, limit: () => q,
    insert: () => q, update: () => q,
    single: async () => result(), maybeSingle: async () => result(),
    then: (r, j) => Promise.resolve(result()).then(r, j),
  };
  return q;
}
jest.mock('../config/database', () => ({ supabase: { from: (t) => mockChain(t) } }));
const mockPosAudit = jest.fn();
jest.mock('../modules/pos/services/posAuditLogger', () => ({
  posAuditFromReq: (...a) => mockPosAudit(...a),
  logPosEvent: jest.fn(),
  POS_EVENTS: new Proxy({}, { get: (_, k) => String(k) }),
}));
jest.mock('../services/twoFactorAuth', () => ({})); // otplib is ESM; not used by the lock paths
const mockLogAudit = jest.fn();
jest.mock('../middleware/audit', () => ({
  logAudit: (...a) => mockLogAudit(...a),
  auditFromReq: jest.fn(),
}));

const { FailureLock, loginLock, managerPinLock } = require('../shared/services/authThrottle');

function fakeRes() {
  return {
    code: 200, body: null, headers: {},
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
}

/** Run every handler of router route `path` (skips the per-IP limiter, a no-op under jest). */
async function call(router, method, path, req) {
  const res = fakeRes();
  const layers = router.stack.filter(l => !l.route); // router.use(...) middleware
  const route = router.stack.find(l => l.route && l.route.path === path && l.route.methods[method]);
  const handlers = [...layers.map(l => l.handle), ...route.route.stack.map(s => s.handle)];
  for (const h of handlers) {
    let nextCalled = false;
    await h(req, res, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return res;
}

describe('FailureLock', () => {
  test('locks at the threshold, reports it once, and unlocks after lockMs', () => {
    const l = new FailureLock({ maxFailures: 3, windowMs: 1000, lockMs: 5000 });
    expect(l.fail('a', 0).lockedNow).toBe(false);
    expect(l.fail('a', 10).remaining).toBe(1);
    expect(l.fail('a', 20).lockedNow).toBe(true);
    expect(l.status('a', 100)).toEqual({ locked: true, retryAfterSec: 5 });
    expect(l.status('a', 5021).locked).toBe(false);
  });

  test('failures outside the window do not count', () => {
    const l = new FailureLock({ maxFailures: 3, windowMs: 1000, lockMs: 5000 });
    l.fail('a', 0); l.fail('a', 10);
    expect(l.fail('a', 2000).lockedNow).toBe(false); // the first two expired
  });

  test('reset clears failures; keys are independent', () => {
    const l = new FailureLock({ maxFailures: 2, windowMs: 1000, lockMs: 5000 });
    l.fail('a', 0); l.reset('a');
    expect(l.fail('a', 1).lockedNow).toBe(false);
    expect(l.fail('b', 1).lockedNow).toBe(false);
    expect(l.status('b', 2).locked).toBe(false);
  });
});

describe('POST /api/auth/login account lock', () => {
  const authRouter = require('../shared/routes/auth');
  const hash = bcrypt.hashSync('right-password', 4);

  beforeEach(() => { loginLock.map.clear(); mockLogAudit.mockClear(); });

  test('10 wrong passwords lock the account (429) and are audited once', async () => {
    mockTableData.users = { data: { id: 7, username: 'kassier@example.com', password_hash: hash, is_active: true }, error: null };
    const req = () => ({ body: { email: 'Kassier@Example.com', password: 'wrong' }, ip: '10.0.0.1', get: () => 'jest' });
    for (let i = 0; i < 9; i++) expect((await call(authRouter, 'post', '/login', req())).code).toBe(401);
    expect((await call(authRouter, 'post', '/login', req())).code).toBe(401); // 10th failure sets the lock
    expect(mockLogAudit).toHaveBeenCalledTimes(1);
    expect(mockLogAudit.mock.calls[0][0]).toMatchObject({ actionType: 'LOGIN_LOCKED', userId: 7, userEmail: 'kassier@example.com' });

    // locked: even the RIGHT password is refused without being checked
    const locked = await call(authRouter, 'post', '/login',
      { body: { email: 'kassier@example.com', password: 'right-password' }, ip: '10.0.0.2', get: () => 'jest' });
    expect(locked.code).toBe(429);
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
    expect(locked.headers['Retry-After']).toBeDefined();
  });

  test('unknown logins are counted too, with the same 401 answer', async () => {
    mockTableData.users = { data: null, error: { message: 'no rows' } };
    const r = await call(authRouter, 'post', '/login', { body: { email: 'nobody@example.com', password: 'x' }, ip: '1.1.1.1', get: () => 'jest' });
    expect(r.code).toBe(401);
    expect(r.body.error).toBe('Invalid credentials');
    expect(loginLock.map.get('nobody@example.com').failures.length).toBe(1);
  });
});

describe('POST /api/pos/manager-auth/verify PIN lock', () => {
  const pinRouter = require('../modules/pos/routes/managerAuth');
  const { MANAGEMENT_ROLES } = require('../config/permissions');
  const pinHash = bcrypt.hashSync('4321', 4);

  beforeEach(() => {
    managerPinLock.map.clear(); mockPosAudit.mockClear();
    mockTableData.user_pos_pins = { data: [{ user_id: 2, pin_hash: pinHash, users: { id: 2, full_name: 'Manager M', is_active: true } }], error: null };
    mockTableData.user_company_access = { data: [{ user_id: 2, role: MANAGEMENT_ROLES[0] }], error: null };
    mockTableData.pos_manager_authorizations = { data: { id: 99 }, error: null };
  });
  const req = (pin, userId = 5) => ({ body: { pin, action_type: 'void', till_session_id: 1 }, companyId: 51, user: { userId, role: 'cashier' } });

  test('5 wrong PINs lock the cashier; the right PIN is then refused too', async () => {
    for (let i = 0; i < 4; i++) expect((await call(pinRouter, 'post', '/verify', req('1111'))).code).toBe(401);
    const fifth = await call(pinRouter, 'post', '/verify', req('1111'));
    expect(fifth.code).toBe(429);
    expect(fifth.body.code).toBe('MANAGER_PIN_LOCKED');
    expect(mockPosAudit.mock.calls[4][2].metadata.result).toBe('locked');

    const right = await call(pinRouter, 'post', '/verify', req('4321'));
    expect(right.code).toBe(429);
  });

  test('another cashier is not affected, and a correct PIN resets the count', async () => {
    for (let i = 0; i < 5; i++) await call(pinRouter, 'post', '/verify', req('1111', 5));
    const other = await call(pinRouter, 'post', '/verify', req('4321', 6));
    expect(other.code).toBe(200);
    expect(other.body.authorized).toBe(true);

    for (let i = 0; i < 4; i++) await call(pinRouter, 'post', '/verify', req('1111', 8));
    await call(pinRouter, 'post', '/verify', req('4321', 8));          // success resets
    expect((await call(pinRouter, 'post', '/verify', req('1111', 8))).code).toBe(401); // count restarted
  });
});

describe('Audit K1: no company-1 fallback', () => {
  test('inter-company refuses a request without a company', async () => {
    const icRouter = require('../inter-company/routes');
    const r = await call(icRouter, 'get', '/relationships', { user: { userId: 9, role: 'business_owner' }, companyId: null, headers: {} });
    expect(r.code).toBe(400);
    expect(r.body.requiresCompanySelection).toBe(true);
  });

  test('inter-company needs ledger rights: a cashier cannot send invoices', async () => {
    const icRouter = require('../inter-company/routes');
    const r = await call(icRouter, 'post', '/invoices/send', { user: { userId: 9, role: 'cashier' }, companyId: 51, body: {} });
    expect(r.code).toBe(403);
  });

  test('sean refuses a request without a company, but leaves /coaching alone', async () => {
    const seanRouter = require('../sean/routes');
    const gate = seanRouter.stack.find(l => !l.route).handle; // first router.use
    const res1 = fakeRes(); let next1 = false;
    gate({ path: '/stats', companyId: null }, res1, () => { next1 = true; });
    expect(next1).toBe(false);
    expect(res1.code).toBe(400);

    let next2 = false;
    gate({ path: '/coaching/cases', companyId: null }, fakeRes(), () => { next2 = true; });
    expect(next2).toBe(true);
  });
});
