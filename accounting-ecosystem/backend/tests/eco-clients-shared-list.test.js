'use strict';

/**
 * ECO-SHARED-LIST — a client shared with another company (🏛 Firms, eco_client_firm_access)
 * must appear in that company's ECO Hub client list (2026-12-10).
 *
 * Root cause: GET /api/eco-clients only looked up shared clients when NO ?company_id= was
 * sent, but the ECO Hub always sends it, so a shared client never showed anywhere.
 * Real case: a client managed by the practice must stay there AND show in the client's own
 * company so a manager there can work on it.
 *
 *   TEST-ECO-SH01  Manager of the shared-with company sees the shared client with ?company_id=.
 *   TEST-ECO-SH02  Super admin scoped to that company sees it too (marked shared).
 *   TEST-ECO-SH03  A company the client was NOT shared with does not see it.
 *   TEST-ECO-SH04  A revoked share is not listed.
 *   TEST-ECO-SH05  The managing practice still lists it as its own (not shared).
 */

const { createFakeSupabase, callRoute } = require('./helpers/fakeSupabase');

const SEED = {
  companies: [
    { id: 10, company_name: 'Practice', is_active: true },
    { id: 60, company_name: 'Client Co', is_active: true },
    { id: 70, company_name: 'Other Co', is_active: true },
  ],
  user_company_access: [
    { user_id: 1, company_id: 60, role: 'district_manager', is_active: true },
    { user_id: 2, company_id: 70, role: 'business_owner', is_active: true },
    { user_id: 3, company_id: 10, role: 'business_owner', is_active: true },
  ],
  eco_clients: [
    { id: 100, company_id: 10, client_company_id: 60, name: 'Client Co', apps: ['payroll'], is_active: true },
  ],
  eco_client_firm_access: [
    { id: 1, eco_client_id: 100, firm_company_id: 60, is_active: true },
  ],
  user_client_access: [],
  app_subscription_requests: [],
};

const mockFake = createFakeSupabase(SEED);

jest.mock('../config/database', () => ({ supabase: mockFake.client }));
jest.mock('../middleware/audit', () => ({ auditFromReq: jest.fn(async () => {}) }));
jest.mock('../shared/services/email', () => ({ sendEmail: jest.fn(async () => ({ success: true })) }));

const router = require('../shared/routes/eco-clients');

const MANAGER_60 = { user: { userId: 1, role: 'district_manager', isSuperAdmin: false }, companyId: 60 };
const OWNER_70   = { user: { userId: 2, role: 'business_owner', isSuperAdmin: false }, companyId: 70 };
const OWNER_10   = { user: { userId: 3, role: 'business_owner', isSuperAdmin: false }, companyId: 10 };
const SUPER      = { user: { userId: 99, role: 'super_admin', isSuperAdmin: true }, companyId: 60 };

const list = (who, companyId) => callRoute(router, 'get', '/', { ...who, query: { company_id: String(companyId) } });
const ids = r => (r.body.clients || []).map(c => c.id);

beforeEach(() => mockFake.reset(SEED));

test('TEST-ECO-SH01 manager of the shared-with company sees the shared client', async () => {
  const r = await list(MANAGER_60, 60);
  expect(r.status).toBe(200);
  expect(ids(r)).toEqual([100]);
  expect(r.body.clients[0].shared_access).toBe(true);
});

test('TEST-ECO-SH02 super admin scoped to that company sees it too', async () => {
  const r = await list(SUPER, 60);
  expect(ids(r)).toEqual([100]);
  expect(r.body.clients[0].shared_access).toBe(true);
});

test('TEST-ECO-SH03 a company it was not shared with does not see it', async () => {
  const r = await list(OWNER_70, 70);
  expect(ids(r)).toEqual([]);
});

test('TEST-ECO-SH04 a revoked share is not listed', async () => {
  mockFake.find('eco_client_firm_access', a => a.id === 1).is_active = false;
  const r = await list(MANAGER_60, 60);
  expect(ids(r)).toEqual([]);
});

test('TEST-ECO-SH05 the managing practice still lists it as its own', async () => {
  const r = await list(OWNER_10, 10);
  expect(ids(r)).toEqual([100]);
  expect(r.body.clients[0].shared_access).toBeUndefined();
});
