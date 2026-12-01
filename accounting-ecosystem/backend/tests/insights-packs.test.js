/**
 * Insights Phase 2 — report packs + read-only owner role (owner_viewer).
 * Pure logic + the authenticateToken gate (no DB needed for the deny path).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const jwt = require('jsonwebtoken');
const R = require('../shared/services/restrictedRoles');
const { canManageRole, hasPermission, MANAGEMENT_ROLES, SUPERVISOR_ROLES, ALL_ROLES, PERMISSIONS } = require('../config/permissions');
const access = require('../modules/insights/services/packAccess');
const { _internal: S, PackError } = require('../modules/insights/services/packService');
const { renderPackPdf } = require('../modules/insights/services/packPdf');
const { authenticateToken } = require('../middleware/auth');

describe('owner_viewer allow-list (shared/services/restrictedRoles.js)', () => {
  const ok = (m, u) => R.isRequestAllowedForRole('owner_viewer', m, u);

  test('Insights and the few dashboard endpoints are allowed', () => {
    expect(ok('GET', '/api/insights/overview?from=2026-11-01&to=2026-11-30')).toBe(true);
    expect(ok('POST', '/api/insights/packs/5/comments')).toBe(true);
    expect(ok('GET', '/api/insights')).toBe(true);
    expect(ok('GET', '/api/auth/me')).toBe(true);
    expect(ok('GET', '/api/auth/companies')).toBe(true);
    expect(ok('POST', '/api/auth/select-company')).toBe(true);
    expect(ok('POST', '/api/auth/sso-launch')).toBe(true);
    expect(ok('PUT', '/api/users/me')).toBe(true);
    expect(ok('GET', '/api/help/articles')).toBe(true);
  });

  test('everything else is denied — payroll, ledger, till, users, company users, KV', () => {
    for (const u of ['/api/payroll/employees', '/api/accounting/journals/1', '/api/pos/sales', '/api/employees',
      '/api/users', '/api/users/7', '/api/auth/companies/1/users', '/api/kv/x', '/api/eco-clients', '/api/hr/employees',
      '/api/assets/assets', '/api/reports/sales', '/api/customers', '/api/paytime-chat']) {
      expect(ok('GET', u)).toBe(false);
    }
    expect(ok('POST', '/api/auth/companies/1/users')).toBe(false);
    expect(ok('DELETE', '/api/users/me')).toBe(false);
    expect(ok('POST', '/api/auth/me')).toBe(false);
  });

  test('no prefix tricks: segment boundary, case, slashes, encoding', () => {
    expect(ok('GET', '/api/insightsX/foo')).toBe(false);
    expect(ok('GET', '/API/PAYROLL/employees')).toBe(false);
    expect(ok('GET', '/API/INSIGHTS/overview')).toBe(true);
    expect(ok('GET', '/api/insights/')).toBe(true);
    expect(ok('GET', '//api//payroll')).toBe(false);
    expect(ok('GET', '/api/%69nsights/overview')).toBe(false);
    expect(ok('GET', '/api/auth/companies/')).toBe(true);
  });

  test('other roles are never affected', () => {
    for (const role of ['business_owner', 'accountant', 'cashier', 'super_admin', undefined]) {
      expect(R.isRequestAllowedForRole(role, 'GET', '/api/payroll/employees')).toBe(true);
      expect(R.isAppAllowedForRole(role, 'payroll')).toBe(true);
    }
  });

  test('sso-launch: owner_viewer only gets Insights', () => {
    expect(R.isAppAllowedForRole('owner_viewer', 'insights')).toBe(true);
    for (const app of ['payroll', 'accounting', 'pos', 'hr', 'assets', 'inventory', 'practice', 'slips', 'sean', 'coaching']) {
      expect(R.isAppAllowedForRole('owner_viewer', app)).toBe(false);
    }
  });
});

describe('authenticateToken blocks owner_viewer tokens before any route runs', () => {
  const run = (role, url, method = 'GET') => {
    const token = jwt.sign({ userId: 9, companyId: 51, role }, process.env.JWT_SECRET);
    const req = { headers: { authorization: 'Bearer ' + token }, method, originalUrl: url, url };
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const next = jest.fn();
    authenticateToken(req, res, next);
    return { res, next };
  };

  test('payroll call with an owner_viewer token → 403 READ_ONLY_ROLE, next() never called', () => {
    const { res, next } = run('owner_viewer', '/api/payroll/employees');
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('READ_ONLY_ROLE');
    expect(next).not.toHaveBeenCalled();
  });
});

describe('role setup (config/permissions.js)', () => {
  test('owner_viewer is in no role group and only in INSIGHTS_PACKS', () => {
    expect(MANAGEMENT_ROLES).not.toContain('owner_viewer');
    expect(SUPERVISOR_ROLES).not.toContain('owner_viewer');
    expect(ALL_ROLES).not.toContain('owner_viewer');
    for (const [cat, actions] of Object.entries(PERMISSIONS)) {
      for (const [act, roles] of Object.entries(actions)) {
        if (cat === 'INSIGHTS_PACKS' && act !== 'MANAGE') expect(roles).toContain('owner_viewer');
        else expect(roles).not.toContain('owner_viewer');
      }
    }
  });

  test('only roles that may see financials can hand out owner_viewer', () => {
    for (const r of ['business_owner', 'practice_manager', 'administrator', 'accountant', 'super_admin']) expect(canManageRole(r, 'owner_viewer')).toBe(true);
    for (const r of ['store_manager', 'payroll_admin', 'leave_admin', 'assistant_manager', 'cashier', 'owner_viewer']) expect(canManageRole(r, 'owner_viewer')).toBe(false);
  });

  test('existing role management unchanged', () => {
    expect(canManageRole('business_owner', 'cashier')).toBe(true);
    expect(canManageRole('store_manager', 'cashier')).toBe(true);
    expect(canManageRole('store_manager', 'accountant')).toBe(false);
    expect(canManageRole('business_owner', 'super_admin')).toBe(false);
  });

  test('pack permissions', () => {
    expect(hasPermission('accountant', 'INSIGHTS_PACKS', 'MANAGE')).toBe(true);
    expect(hasPermission('business_owner', 'INSIGHTS_PACKS', 'MANAGE')).toBe(false);
    expect(hasPermission('owner_viewer', 'INSIGHTS_PACKS', 'VIEW')).toBe(true);
    expect(hasPermission('store_manager', 'INSIGHTS_PACKS', 'VIEW')).toBe(false);
  });
});

describe('packAccess', () => {
  test('a client’s own business owner reads; a practice owner via the practice builds', () => {
    expect(access.canManagePacks({ user: { role: 'business_owner' }, companyAccess: { role: 'business_owner' } })).toBe(false);
    expect(access.canManagePacks({ user: { role: 'business_owner' }, companyAccess: { role: 'business_owner', via_practice_id: 38 } })).toBe(true);
    expect(access.canManagePacks({ user: { role: 'accountant' } })).toBe(true);
    expect(access.canManagePacks({ user: { role: 'owner_viewer' } })).toBe(false);
    expect(access.canManagePacks({ user: { role: 'cashier', isSuperAdmin: true } })).toBe(true);
    expect(access.canViewPacks({ user: { role: 'owner_viewer' } })).toBe(true);
    expect(access.canViewPacks({ user: { role: 'cashier' } })).toBe(false);
  });

  test('forReading maps only owner_viewer and marks it', () => {
    const u = access.forReading({ userId: 1, role: 'owner_viewer' });
    expect(u).toMatchObject({ role: 'business_owner', ownerViewer: true, userId: 1 });
    const a = { role: 'accountant' };
    expect(access.forReading(a)).toBe(a);
    expect(access.readRole('owner_viewer')).toBe('business_owner');
    expect(access.readRole('cashier')).toBe('cashier');
  });
});

describe('pack validation', () => {
  const good = { title: ' Nov ', periodFrom: '2026-11-01', periodTo: '2026-11-30', summary: 'ok', sectionNotes: { finance: 'x', sales: '  ' } };

  test('valid draft is cleaned', () => {
    const v = S.validateDraft(good);
    expect(v).toMatchObject({ title: 'Nov', period_from: '2026-11-01', period_to: '2026-11-30', summary: 'ok', section_notes: { finance: 'x' } });
    // Phase 5: the forecast is a pack section too (on by default for a new pack)
    expect(v.sections).toEqual({ finance: true, sales: true, people: true, fleet: true, forecast: true });
  });

  test('rejects bad input', () => {
    const bad = b => () => S.validateDraft({ ...good, ...b });
    expect(bad({ title: '' })).toThrow(PackError);
    expect(bad({ periodFrom: '2026-12-01' })).toThrow(/start on or before/);
    expect(bad({ periodTo: 'nope' })).toThrow(/YYYY-MM-DD/);
    expect(bad({ periodFrom: '2020-01-01', periodTo: '2026-01-01' })).toThrow(/3 years/);
    expect(bad({ sections: { finance: false, sales: false, people: false, fleet: false } })).toThrow(/at least one/);
    expect(bad({ sections: { finance: true, payroll: true } })).toThrow(/Unknown section/);
    expect(bad({ sectionNotes: { hacks: 'x' } })).toThrow(/Unknown section/);
    expect(bad({ title: 'x'.repeat(201) })).toThrow(/200/);
  });

  test('partial update only returns given fields', () => {
    expect(S.validateDraft({ summary: 'new' }, { partial: true })).toEqual({ summary: 'new' });
  });
});

describe('publish e-mail', () => {
  test('contains a link, no figures, and escapes names', () => {
    const mail = S.renderNotice('A&B <Ltd>', { title: 'Nov <script>', period_from: '2026-11-01', period_to: '2026-11-30' }, 'Jane', 'https://app.example/dashboard');
    expect(mail.subject).toBe('A&B <Ltd>: Nov <script> is ready');
    expect(mail.html).toContain('A&amp;B &lt;Ltd&gt;');
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('https://app.example/dashboard');
    expect(mail.body).not.toMatch(/R\s?\d/);
  });
});

describe('PDF', () => {
  const kpi = (v, c) => ({ value: v, changePct: c });
  const pack = {
    title: 'Management report — November 2026', status: 'withdrawn', period_from: '2026-11-01', period_to: '2026-11-30',
    published_at: '2026-12-01T08:00:00Z', published_by_name: 'Test Accountant', withdrawn_at: '2026-12-02T08:00:00Z', withdraw_reason: 'Late invoice',
    summary: 'A good month.', section_notes: { finance: 'Revenue up.' },
    snapshot: {
      period: { from: '2026-11-01', to: '2026-11-30' }, comparison: { from: '2026-10-01', to: '2026-10-31', label: 'vs Oct' },
      finance: { available: true, kpis: { revenue: kpi(1000, 5), grossProfit: kpi(400, 2), grossMarginPct: { value: 40, changePts: -1 }, netProfit: kpi(-50, null),
        cash: kpi(900, 1), debtors: kpi(100, 0), creditors: kpi(80, 3) }, trend: { months: ['2026-10', '2026-11'], datasets: [{ label: 'Revenue', data: [900, 1000] }, { label: 'Net Profit', data: [10, -50] }] } },
      sales: { available: false, reason: 'excluded' },
      people: { available: true, headcount: 3, starters: { value: 1 }, leavers: { value: 0 }, payroll: { finalizedMonths: 1, months: ['2026-11'],
        costToCompany: kpi(30000, 1), gross: kpi(29000, 1), net: kpi(25000, 1), paye: kpi(3000, 1) }, hr: { counts: { expired: 1, due: 2 } } },
      fleet: { available: true, runningCosts: kpi(500, -10), breakdown: { fuel: 300, service: 150, renewal: 50 }, counts: { live: 2, vehicles: 1, expired: 0, due: 1 },
        items: [{ assetName: 'Bakkie', title: 'licence_disc', urgency: 'due', date: '2026-12-10' }] },
    },
  };

  test('renders a PDF (withdrawn banner, sections, footer) without throwing', async () => {
    const buf = await renderPackPdf({ pack, companyName: 'Test Co' });
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
    expect(buf.length).toBeGreaterThan(2000);
  });
});
