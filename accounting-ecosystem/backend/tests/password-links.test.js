'use strict';
/**
 * Password links (2026-12-09): invite + reset links emailed to the user.
 * Service rules, plus static checks on the pages and routes that use it.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── tiny in-memory Supabase covering exactly what passwordLinks.js uses ─────────
const mockDb = { users: [], password_reset_tokens: [], audit_log: [] };
let mockNextId = 1;
function mockBuilder(table) {
  const q = { filters: [], op: 'select', payload: null, wantRows: false, sort: null };
  const rows = () => mockDb[table].filter(r => q.filters.every(fn => fn(r)));
  const run = () => {
    if (q.op === 'insert') {
      const r = Object.assign({ id: mockNextId++, used_at: null, created_at: new Date(Date.now() + mockNextId).toISOString() }, q.payload);
      mockDb[table].push(r);
      return { data: [r], error: null };
    }
    if (q.op === 'update') {
      const hit = rows();
      hit.forEach(r => Object.assign(r, q.payload));
      return { data: q.wantRows ? hit.map(r => ({ id: r.id })) : null, error: null };
    }
    let out = rows();
    if (q.sort) out = out.slice().sort((a, b) => (a[q.sort] < b[q.sort] ? 1 : -1));
    return { data: out, error: null };
  };
  const b = {
    select() { if (q.op !== 'select') q.wantRows = true; return b; },
    insert(p) { q.op = 'insert'; q.payload = p; return b; },
    update(p) { q.op = 'update'; q.payload = p; return b; },
    eq(c, v) { q.filters.push(r => String(r[c]) === String(v)); return b; },
    is(c, v) { q.filters.push(r => (v === null ? r[c] == null : r[c] === v)); return b; },
    in(c, arr) { q.filters.push(r => arr.map(String).includes(String(r[c]))); return b; },
    or(expr) { const alts = expr.split(',').map(s => s.split('.eq.')); q.filters.push(r => alts.some(([c, v]) => String(r[c]).toLowerCase() === v.toLowerCase())); return b; },
    order(c) { q.sort = c; return b; },
    maybeSingle() { const r = run(); return Promise.resolve({ data: r.data[0] || null, error: null }); },
    then(res, rej) { return Promise.resolve(run()).then(res, rej); },
  };
  return b;
}
jest.mock('../config/database', () => ({ supabase: { from: t => mockBuilder(t) } }));
jest.mock('../middleware/auth', () => ({ invalidateUserSessions: jest.fn() }));
jest.mock('../shared/utils/loginIdentity', () => ({ loginOrFilter: v => `email.eq.${String(v).trim().toLowerCase()}` }));
const mockSent = [];
jest.mock('../shared/services/email', () => ({
  isEmailConfigured: () => true,
  sendEmail: async (m) => { mockSent.push(m); return { success: true }; },
}));

const PL = require('../shared/services/passwordLinks');
const { invalidateUserSessions } = require('../middleware/auth');
const bcrypt = require('bcryptjs');

const rawFromUrl = url => /#e=[^&]+&t=([0-9a-f]+)$/.exec(url)[1];

beforeEach(() => {
  mockDb.users = [{ id: 7, email: 'jane@example.test', full_name: 'Jane Tester', username: 'jane@example.test', is_active: true, password_hash: 'old' }];
  mockDb.password_reset_tokens = []; mockDb.audit_log = []; mockSent.length = 0;
  invalidateUserSessions.mockClear();
});

describe('passwordLinks service', () => {
  test('link puts the token in the #fragment and stores only its hash', async () => {
    const { url, rawToken } = await PL.issueLink({ user: mockDb.users[0], purpose: 'invite' });
    expect(url).toMatch(/\/dashboard\/set-password\.html#e=jane%40example\.test&t=[0-9a-f]{64}$/);
    const row = mockDb.password_reset_tokens[0];
    expect(row.token_hash).toBe(crypto.createHash('sha256').update(rawToken).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(rawToken);
    expect(row.purpose).toBe('invite');
  });

  test('invite lasts 7 days, reset 1 hour', async () => {
    const t0 = Date.now();
    const a = await PL.issueLink({ user: mockDb.users[0], purpose: 'invite' });
    expect(a.expiresAt.getTime() - t0).toBeGreaterThan(6.9 * 24 * 3600e3);
    const b = await PL.issueLink({ user: mockDb.users[0], purpose: 'reset' });
    expect(b.expiresAt.getTime() - t0).toBeLessThanOrEqual(3600e3 + 1000);
  });

  test('a new link voids the earlier unused one', async () => {
    const first = await PL.issueLink({ user: mockDb.users[0], purpose: 'invite' });
    await PL.issueLink({ user: mockDb.users[0], purpose: 'invite' });
    expect(await PL.findLiveLink('jane@example.test', first.rawToken)).toBeNull();
    const r = await PL.useLink({ email: 'jane@example.test', rawToken: first.rawToken, newPassword: 'longenough1' });
    expect(r.ok).toBe(false);
  });

  test('using a link sets the password once, drops sessions, writes an audit row', async () => {
    await PL.sendInvite({ user: mockDb.users[0], companyName: 'Sandbox Co', invitedByName: 'Owner Person' });
    const raw = rawFromUrl(mockSent[0].body.match(/https?:\/\/\S+/)[0]);
    const r = await PL.useLink({ email: 'JANE@example.test', rawToken: raw, newPassword: 'longenough1' });
    expect(r).toMatchObject({ ok: true, purpose: 'invite' });
    expect(await bcrypt.compare('longenough1', mockDb.users[0].password_hash)).toBe(true);
    expect(invalidateUserSessions).toHaveBeenCalledWith(7);
    expect(mockDb.audit_log[0].action).toBe('PASSWORD_SET_FROM_INVITE');
    const again = await PL.useLink({ email: 'jane@example.test', rawToken: raw, newPassword: 'anotherone1' });
    expect(again.ok).toBe(false);
    expect(await bcrypt.compare('longenough1', mockDb.users[0].password_hash)).toBe(true);
  });

  test('expired link, wrong token, short password and inactive user are refused', async () => {
    const { rawToken } = await PL.issueLink({ user: mockDb.users[0], purpose: 'reset' });
    expect((await PL.useLink({ email: 'jane@example.test', rawToken, newPassword: 'short' })).status).toBe(400);
    expect((await PL.useLink({ email: 'jane@example.test', rawToken: 'f'.repeat(64), newPassword: 'longenough1' })).ok).toBe(false);
    mockDb.password_reset_tokens[0].expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await PL.useLink({ email: 'jane@example.test', rawToken, newPassword: 'longenough1' })).ok).toBe(false);
    const fresh = await PL.issueLink({ user: mockDb.users[0], purpose: 'reset' });
    mockDb.users[0].is_active = false;
    expect(await PL.findLiveLink('jane@example.test', fresh.rawToken)).toBeNull();
    expect(mockDb.users[0].password_hash).toBe('old');
  });

  test('invite email: to the user, greets by first name, names the company, has the button link', async () => {
    const r = await PL.sendInvite({ user: mockDb.users[0], companyName: 'Sandbox Co', invitedByName: 'Owner Person' });
    expect(r.sent).toBe(true);
    expect(mockSent[0].to).toBe('jane@example.test');
    expect(mockSent[0].subject).toContain('Sandbox Co');
    expect(mockSent[0].body).toContain('Hi Jane,');
    expect(mockSent[0].body).toContain('Owner Person has invited you to Sandbox Co');
    expect(mockSent[0].html).toContain('Choose my password');
  });

  test('no email address → not sent, no link created', async () => {
    const r = await PL.sendInvite({ user: { id: 9, email: null, full_name: 'X' } });
    expect(r.sent).toBe(false);
    expect(mockDb.password_reset_tokens).toHaveLength(0);
  });

  test('invite status: pending / expired / accepted / superseded by a reset', async () => {
    mockDb.users.push({ id: 8, email: 'b@example.test', is_active: true }, { id: 9, email: 'c@example.test', is_active: true });
    await PL.issueLink({ user: mockDb.users[0], purpose: 'invite' });                       // 7: pending
    await PL.issueLink({ user: mockDb.users[1], purpose: 'invite' });                       // 8: expired
    mockDb.password_reset_tokens[1].expires_at = new Date(Date.now() - 1000).toISOString();
    const c = await PL.issueLink({ user: mockDb.users[2], purpose: 'invite' });             // 9: accepted
    await PL.useLink({ email: 'c@example.test', rawToken: c.rawToken, newPassword: 'longenough1' });
    expect(await PL.inviteStatusFor([7, 8, 9])).toEqual({ 7: 'pending', 8: 'expired' });
    await PL.issueLink({ user: mockDb.users[0], purpose: 'reset' });                        // newer reset → no badge
    expect(await PL.inviteStatusFor([7])).toEqual({});
  });
});

describe('pages and routes', () => {
  const root = path.join(__dirname, '..', '..');
  const page = fs.readFileSync(path.join(root, 'frontend-ecosystem', 'set-password.html'), 'utf8');
  const login = fs.readFileSync(path.join(root, 'frontend-ecosystem', 'login.html'), 'utf8');
  const dash = fs.readFileSync(path.join(root, 'frontend-ecosystem', 'dashboard.html'), 'utf8');
  const users = fs.readFileSync(path.join(__dirname, '..', 'shared', 'routes', 'users.js'), 'utf8');
  const auth = fs.readFileSync(path.join(__dirname, '..', 'shared', 'routes', 'auth.js'), 'utf8');

  test('set-password page: token from #fragment, cleared from the address bar, no browser storage', () => {
    expect(page).toContain("window.location.hash");
    expect(page).toMatch(/history\.replaceState\(null, '', window\.location\.pathname\)/);
    expect(page).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    expect(page).toContain('/api/auth/password-link/check');
    expect(page).toContain('/api/auth/forgot-password/reset');
    expect(page).toContain('name="referrer" content="no-referrer"');
  });

  test('login page has Forgot password? that calls the request endpoint', () => {
    expect(login).toContain('Forgot password?');
    expect(login).toContain('/api/auth/forgot-password/request');
  });

  test('auth routes: request emails a link (no raw code in the console path), reset + check use the service', () => {
    expect(auth).toContain('passwordLinks.sendReset');
    expect(auth).toContain('passwordLinks.useLink');
    expect(auth).toContain("router.post('/password-link/check', passwordResetIpLimiter");
    expect(auth).not.toContain('console.log(`   Code   : ${rawToken}`)');
  });

  test('users routes: invite on create, send-link guarded by the shared owner rule', () => {
    expect(users).toContain("const sendInvite = req.body.send_invite === true;");
    expect(users).toContain("router.post('/:id/send-link'");
    expect(users.match(/await otherPasswordBlock\(req, userId\)/g)).toHaveLength(2);
    expect(users).toContain('u.invite_status');
  });

  test('ECO Hub: the two add-user forms no longer share element ids', () => {
    for (const id of ['auEmail', 'auPassword', 'auRole', 'auApps', 'addUserForm', 'auSaveBtn', 'puEmail', 'puPassword', 'puRole', 'puApps', 'puAddUserForm', 'puSaveBtn', 'auInvite', 'puInvite']) {
      expect((dash.match(new RegExp(`id="${id}"`, 'g')) || []).length).toBe(1);
    }
    expect(dash).toContain('function sendPasswordLink(userId)');
    expect(dash).toContain('send_invite: invite');
  });

  test('migration 216 adds purpose with the two allowed values', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'config', 'migrations', '216_password_link_purpose.sql'), 'utf8');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'reset'/);
    expect(sql).toMatch(/CHECK \(purpose IN \('reset', 'invite'\)\)/);
  });
});
