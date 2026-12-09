// Password invite / reset links E2E (2026-12-09) — against test company 51 only (Rule H1).
// Real database and real routes; the email service is replaced by a catcher, so NO email leaves.
// The throw-away test user is removed at the end.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); // backend dir
process.chdir(B);
require('dotenv').config({ path: B + '/.env' });

// Catch email BEFORE the routes load (passwordLinks binds sendEmail at require time).
const mail = [];
const emailSvc = require(B + '/shared/services/email');
emailSvc.sendEmail = async (m) => { mail.push(m); return { success: true }; };
emailSvc.isEmailConfigured = () => true;

const express = require('express'), jwt = require('jsonwebtoken');
const { supabase } = require(B + '/config/database');
const app = express(); app.use(express.json());
app.set('trust proxy', true);
app.use('/api/auth', require(B + '/shared/routes/auth'));
app.use('/api/users', require(B + '/shared/routes/users'));

const CO = 51;
const tok = (userId, role, email) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, username: email, email, fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const linkOf = (m) => { const u = (m.body.match(/https?:\/\/\S+set-password\.html#\S+/) || [])[0]; if (!u) return null; const p = new URLSearchParams(u.split('#')[1]); return { url: u, email: p.get('e'), token: p.get('t') }; };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.' + (pass % 250) + '.1' }, t ? { Authorization: 'Bearer ' + t } : {}), body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const owner = tok(36, 'business_owner', 'owner.test@infinitelegacy.test');
  const mgr = tok(37, 'store_manager', 'manager.test@infinitelegacy.test');
  const email = `e2e.invite.${Date.now()}@example.test`;
  let newId = null;
  try {
    // 1. owner adds a user with an invite, no password
    let r = await call(owner, 'POST', '/api/users', { email, username: email, full_name: 'Invite Tester', role: 'cashier', send_invite: true });
    newId = r.body.user && r.body.user.id;
    ok(r.status === 201 && newId, 'user created without a password (' + r.status + ' ' + (r.body.error || '') + ')');
    ok(r.body.invite && r.body.invite.sent === true, 'invite reported as sent');
    ok(mail.length === 1 && mail[0].to === email, 'invite email addressed to the new user only');
    ok(/Infinite Legacy/i.test(mail[0].subject) || /Infinite Legacy/i.test(mail[0].body), 'email names the company');
    const inv = linkOf(mail[0]);
    ok(inv && inv.email === email && /^[0-9a-f]{64}$/.test(inv.token), 'email carries a set-password link with the token in the #fragment');

    r = await call(null, 'POST', '/api/users', { email: 'x@example.test', full_name: 'x', role: 'cashier' });
    ok(r.status === 401, 'creating a user still needs a login');
    r = await call(owner, 'POST', '/api/users', { email: 'nopw@example.test', full_name: 'No PW', role: 'cashier' });
    ok(r.status === 400, 'without send_invite a password is still required');

    // 2. nobody can sign in before the invite is used
    r = await call(null, 'POST', '/api/auth/login', { email, password: 'whatever123' });
    ok(r.status === 401, 'cannot sign in before choosing a password (' + r.status + ')');

    // 3. list shows the invite as pending
    r = await call(owner, 'GET', '/api/users');
    let me = (r.body.users || []).find(u => u.id === newId);
    ok(me && me.invite_status === 'pending', 'ECO Hub list: invite pending');

    // 4. the page checks the link
    r = await call(null, 'POST', '/api/auth/password-link/check', { email, token: inv.token });
    ok(r.body.valid === true && r.body.purpose === 'invite' && r.body.full_name === 'Invite Tester', 'link check: valid invite, greets by name');
    r = await call(null, 'POST', '/api/auth/password-link/check', { email, token: 'a'.repeat(64) });
    ok(r.body.valid === false, 'link check: wrong token → invalid');

    // 5. choose the password
    r = await call(null, 'POST', '/api/auth/forgot-password/reset', { email, token: inv.token, newPassword: 'short' });
    ok(r.status === 400, 'too-short password refused');
    r = await call(null, 'POST', '/api/auth/forgot-password/reset', { email, token: inv.token, newPassword: 'E2e-Chosen-Pw-1' });
    ok(r.status === 200 && r.body.purpose === 'invite', 'password chosen from the invite');
    r = await call(null, 'POST', '/api/auth/forgot-password/reset', { email, token: inv.token, newPassword: 'E2e-Other-Pw-2' });
    ok(r.status === 400, 'the same link cannot be used twice');

    // 6. sign in with the chosen password
    r = await call(null, 'POST', '/api/auth/login', { email, password: 'E2e-Chosen-Pw-1' });
    ok(r.status === 200 && r.body.token, 'signs in with the chosen password (' + r.status + ' ' + (r.body.error || '') + ')');
    r = await call(owner, 'GET', '/api/users');
    me = (r.body.users || []).find(u => u.id === newId);
    ok(me && me.invite_status === null, 'ECO Hub list: badge gone after acceptance');

    // 7. Send link — permissions
    r = await call(mgr, 'POST', `/api/users/${newId}/send-link`);
    ok(r.status === 403, 'store manager may not send a link to an account that already signed in (' + r.status + ')');
    r = await call(owner, 'POST', `/api/users/36/send-link`);
    ok(r.status === 400, 'owner cannot send a link to themself');
    const { data: other } = await supabase.from('user_company_access').select('user_id').neq('company_id', CO).eq('is_active', true).neq('user_id', 1).limit(1).single();
    r = await call(owner, 'POST', `/api/users/${other.user_id}/send-link`);
    ok(r.status === 403 || r.status === 404, 'cannot send a link to a user of another company (' + r.status + ')');
    const before = mail.length;
    r = await call(owner, 'POST', `/api/users/${newId}/send-link`);
    ok(r.status === 200 && mail.length === before + 1 && mail[mail.length - 1].to === email, 'owner sends a fresh link to the user');
    r = await call(null, 'POST', '/api/auth/login', { email, password: 'E2e-Chosen-Pw-1' });
    ok(r.status === 200, 'old password keeps working until the link is used');
    r = await call(owner, 'GET', '/api/users');
    me = (r.body.users || []).find(u => u.id === newId);
    ok(me && me.invite_status === 'pending', 'list: pending again');

    // 8. Forgot password? on the login page
    const before2 = mail.length;
    r = await call(null, 'POST', '/api/auth/forgot-password/request', { email });
    ok(r.status === 200 && /emailed/i.test(r.body.message), 'forgot password: generic "we emailed a link" answer');
    ok(mail.length === before2 + 1 && mail[mail.length - 1].to === email && /Reset/i.test(mail[mail.length - 1].subject), 'reset email sent to the account address');
    const rs = linkOf(mail[mail.length - 1]);
    r = await call(null, 'POST', '/api/auth/password-link/check', { email, token: rs.token });
    ok(r.body.valid === true && r.body.purpose === 'reset', 'reset link valid');
    const invAgain = linkOf(mail[mail.length - 2]);
    r = await call(null, 'POST', '/api/auth/password-link/check', { email, token: invAgain.token });
    ok(r.body.valid === false, 'the newer reset link voided the earlier invite link');
    const before3 = mail.length;
    r = await call(null, 'POST', '/api/auth/forgot-password/request', { email: `nobody.${Date.now()}@example.test` });
    ok(r.status === 200 && mail.length === before3, 'unknown email: same answer, no email (no account probing)');
    r = await call(null, 'POST', '/api/auth/forgot-password/reset', { email, token: rs.token, newPassword: 'E2e-Reset-Pw-3' });
    ok(r.status === 200 && r.body.purpose === 'reset', 'new password set from the reset link');
    r = await call(null, 'POST', '/api/auth/login', { email, password: 'E2e-Reset-Pw-3' });
    ok(r.status === 200, 'signs in with the reset password');
    r = await call(null, 'POST', '/api/auth/login', { email, password: 'E2e-Chosen-Pw-1' });
    ok(r.status === 401, 'old password no longer works');

    // 9. tokens are stored hashed only
    const { data: rows } = await supabase.from('password_reset_tokens').select('token_hash, purpose').eq('user_id', newId);
    ok(rows.length >= 3 && rows.every(x => x.token_hash !== inv.token && x.token_hash !== rs.token && x.token_hash.length === 64), 'database holds hashes only, never the raw token');
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  } finally {
    if (newId) {
      await supabase.from('password_reset_tokens').delete().eq('user_id', newId);
      await supabase.from('user_app_access').delete().eq('user_id', newId);
      await supabase.from('user_company_access').delete().eq('user_id', newId);
      const { error } = await supabase.from('users').delete().eq('id', newId);
      if (error) {
        await supabase.from('users').update({ is_active: false, email: `deleted.${newId}@example.test`, username: `deleted.${newId}@example.test` }).eq('id', newId);
        console.log('  (test user could not be deleted — deactivated:', error.message + ')');
      } else console.log('  (test user removed)');
    }
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
