'use strict';

/**
 * USERS-CA-SHARED — PUT /api/users/:id/client-access accepts clients SHARED with the
 * company (🏛 Firms, eco_client_firm_access) as well as its own clients (2026-12-10).
 *
 * Root cause: shared clients now show in the ECO Hub list of the shared-with company,
 * but inviting a member to one failed with "Not clients of this practice: <id>".
 *
 *   TEST-CA-S01  A client shared with this company can be granted.
 *   TEST-CA-S02  Own clients still work, together with a shared one.
 *   TEST-CA-S03  Another practice's client that was NOT shared is still refused (nothing changes).
 *   TEST-CA-S04  A revoked share is refused.
 */

const { createFakeSupabase, callRoute } = require('./helpers/fakeSupabase');

const SEED = {
  users: [{ id: 1, username: 'mgr', email: 'm@x.co', full_name: 'Manager', is_active: true }],
  user_company_access: [{ user_id: 1, company_id: 60, role: 'district_manager', is_active: true }],
  eco_clients: [
    { id: 100, company_id: 10, client_company_id: 60, name: 'Shared Client', is_active: true },
    { id: 200, company_id: 60, client_company_id: 80, name: 'Own Client', is_active: true },
    { id: 300, company_id: 10, client_company_id: 90, name: 'Not Shared', is_active: true },
  ],
  eco_client_firm_access: [{ id: 1, eco_client_id: 100, firm_company_id: 60, is_active: true }],
  user_client_access: [],
};

const mockFake = createFakeSupabase(SEED);

jest.mock('../config/database', () => ({ supabase: mockFake.client }));
jest.mock('../middleware/audit', () => ({ auditFromReq: jest.fn(async () => {}) }));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => next(),
  requireCompany: (req, res, next) => next(),
  requirePermission: () => (req, res, next) => next(),
  invalidateUserSessions: jest.fn(),
}));

const router = require('../shared/routes/users');

const OWNER_60 = { user: { userId: 9, role: 'business_owner', isSuperAdmin: false }, companyId: 60 };
const grant = clients => callRoute(router, 'put', '/:id/client-access', { ...OWNER_60, params: { id: '1' }, body: { clients } });

beforeEach(() => mockFake.reset(SEED));

test('TEST-CA-S01 a client shared with this company can be granted', async () => {
  const r = await grant([100]);
  expect(r.status).toBe(200);
  expect(r.body.clients).toEqual([100]);
  expect(mockFake.find('user_client_access', a => a.eco_client_id === 100 && a.company_id === 60)).toBeTruthy();
});

test('TEST-CA-S02 own and shared clients together', async () => {
  const r = await grant([200, 100]);
  expect(r.status).toBe(200);
  expect(mockFake.find('user_client_access', a => a.eco_client_id === 200)).toBeTruthy();
  expect(mockFake.find('user_client_access', a => a.eco_client_id === 100)).toBeTruthy();
});

test('TEST-CA-S03 a client that was not shared is refused', async () => {
  const r = await grant([100, 300]);
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/300/);
  expect(mockFake.find('user_client_access', () => true)).toBeUndefined();
});

test('TEST-CA-S04 a revoked share is refused', async () => {
  mockFake.find('eco_client_firm_access', a => a.id === 1).is_active = false;
  const r = await grant([100]);
  expect(r.status).toBe(400);
});
