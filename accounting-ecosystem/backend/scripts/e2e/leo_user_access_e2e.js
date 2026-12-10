'use strict';
// E2E — Leo access "customers & suppliers only" (migration 217, 2026-12-10), sandbox company 51 only.
// Owner (test user 36) narrows the store manager (test user 37) in Leo; 37 then captures and posts
// customer + supplier work, is refused the rest of the books, cannot touch supplier bank details,
// cannot void; owner clears it again. Leaves fictional "E2E LEO ACCESS" docs in company 51.
// Run: node scripts/e2e/leo_user_access_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51, OWNER = 36, CLERK = 37;
const app = express(); app.use(express.json());
app.use('/api/accounting', authenticateToken, require(B + '/modules/accounting'));
const tok = (userId, role) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, username: 'e2e' + userId, email: `e2e${userId}@test`, fullName: 'E2E ' + userId }, process.env.JWT_SECRET, { expiresIn: '10m' });
const T = { owner: tok(OWNER, 'business_owner'), clerk: tok(CLERK, 'store_manager') };
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra) : ''); } };
const stamp = Date.now().toString().slice(-6);

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting`;
  const call = (who, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + T[who], 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  try {
    console.log('A. owner sets Leo access');
    let r = await call('owner', 'GET', '/user-access');
    const me = (r.body.users || []).find(u => u.userId === OWNER), clerk = (r.body.users || []).find(u => u.userId === CLERK);
    ok(r.status === 200 && clerk && clerk.canRestrict === true, 'list shows the store manager as restrictable', r.status);
    ok(me && me.canRestrict === false, 'owner cannot restrict themselves');
    r = await call('owner', 'PUT', '/user-access/' + OWNER, { level: 'customers_suppliers' });
    ok(r.status === 400, 'refuses own access change');
    r = await call('owner', 'PUT', '/user-access/' + CLERK, { level: 'bogus' });
    ok(r.status === 400, 'refuses an unknown level');
    r = await call('owner', 'PUT', '/user-access/' + CLERK, { level: 'customers_suppliers' });
    ok(r.status === 200 && r.body.level === 'customers_suppliers', 'store manager → customers & suppliers only');

    console.log('B. the rest of the books is closed');
    r = await call('clerk', 'GET', '/user-access/me');
    ok(r.body.level === 'customers_suppliers', 'menu sees the level');
    for (const p of ['/journals', '/bank/transactions', '/reports/trial-balance', '/vat-returns', '/dashboard', '/kv', '/user-access', '/pos/daily-totals', '/accounts/templates']) {
      r = await call('clerk', 'GET', p);
      ok(r.status === 403 && r.body.code === 'LEO_ACCESS_RESTRICTED', `403 ${p}`, r.status);
    }
    r = await call('clerk', 'POST', '/accounts', { code: '9999', name: 'x', type: 'expense' });
    ok(r.status === 403, 'cannot create a ledger account');

    console.log('C. customers: capture + post');
    r = await call('clerk', 'GET', '/customer-invoices');
    ok(r.status === 200, 'invoice list loads', r.status);
    r = await call('clerk', 'GET', '/accounts');
    const income = (r.body.accounts || []).find(a => a.type === 'income' && a.is_postable !== false);
    ok(r.status === 200 && income, 'account picker loads');
    r = await call('clerk', 'GET', '/bank/accounts');
    ok(r.status === 200 && (r.body.bankAccounts || []).every(b => !('opening_balance' in b)), 'bank picker loads without balances', r.status);
    ok((r.body.bankAccounts || []).every(b => b.account_number == null || /^\*{4}.{0,4}$/.test(b.account_number)), 'bank account numbers masked (****1234)', (r.body.bankAccounts || []).map(b => b.account_number));
    r = await call('clerk', 'POST', '/customer-invoices/customers', { name: 'E2E LEO ACCESS Customer ' + stamp });
    const custId = r.body.customer?.id || r.body.id;
    ok((r.status === 201 || r.status === 200) && custId, 'creates a customer', r.body);
    r = await call('clerk', 'POST', '/customer-invoices', { customerId: custId, invoiceDate: new Date().toISOString().slice(0, 10), lines: [{ description: 'E2E LEO ACCESS', quantity: 1, unitPrice: 100, vatRate: 15, accountId: income?.id }] });
    const invId = r.body.invoice?.id || r.body.id;
    ok((r.status === 201 || r.status === 200) && invId, 'captures an invoice', r.body);
    r = await call('clerk', 'POST', `/customer-invoices/${invId}/post`, {});
    ok(r.status === 200, 'posts the invoice', r.body);
    r = await call('clerk', 'POST', `/customer-invoices/${invId}/void`, { reason: 'e2e' });
    ok(r.status === 403, 'cannot void (accountant only)', r.status);
    r = await call('clerk', 'GET', '/customer-invoices/aging');
    ok(r.status === 200, 'customer aging loads', r.status);

    console.log('D. suppliers: capture, bank details locked');
    r = await call('clerk', 'POST', '/suppliers', { name: 'E2E LEO ACCESS Bank ' + stamp, bankName: 'Test Bank', bankAccountNumber: '123' });
    ok(r.status === 403 && r.body.code === 'SUPPLIER_BANK_LOCKED', 'new supplier WITH bank details refused', r.body);
    r = await call('clerk', 'POST', '/suppliers', { name: 'E2E LEO ACCESS Supplier ' + stamp, bankName: '', bankAccountNumber: '', bankBranchCode: '' });
    const supId = r.body.supplier?.id || r.body.id;
    ok((r.status === 201 || r.status === 200) && supId, 'creates a supplier without bank details', r.body);
    r = await call('clerk', 'PUT', '/suppliers/' + supId, { name: 'E2E LEO ACCESS Supplier ' + stamp, phone: '0000000000', bankName: '', bankAccountNumber: '', bankBranchCode: '' });
    ok(r.status === 200, 'edits a supplier (bank fields unchanged)', r.body);
    r = await call('clerk', 'PUT', '/suppliers/' + supId, { name: 'E2E LEO ACCESS Supplier ' + stamp, bankAccountNumber: '999' });
    ok(r.status === 403 && r.body.code === 'SUPPLIER_BANK_LOCKED', 'changing bank details refused');
    r = await call('owner', 'PUT', '/suppliers/' + supId, { name: 'E2E LEO ACCESS Supplier ' + stamp, bankName: 'Test Bank', bankAccountNumber: '111', bankBranchCode: '000' });
    ok(r.status === 200, 'owner may set bank details');
    r = await call('clerk', 'PUT', '/suppliers/' + supId, { name: 'E2E LEO ACCESS Supplier ' + stamp, bankName: 'Test Bank', bankAccountNumber: '111', bankBranchCode: '000', phone: '0111111111' });
    ok(r.status === 200, 'clerk can still edit when sending the same bank details back (form save)');
    r = await call('clerk', 'GET', '/suppliers');
    ok(r.status === 200, 'supplier list loads');
    r = await call('clerk', 'GET', '/suppliers/aging');
    ok(r.status === 200, 'supplier aging loads', r.status);

    console.log('E. owner clears it');
    r = await call('owner', 'PUT', '/user-access/' + CLERK, { level: null });
    ok(r.status === 200 && r.body.level === null, 'cleared');
    r = await call('clerk', 'GET', '/journals');
    ok(r.status === 200, 'normal Leo access back at once (journals open again)', r.status);
    const { data: audit } = await supabase.from('accounting_audit_log').select('id').eq('company_id', CO).eq('entity_type', 'LEO_USER_ACCESS').eq('entity_id', CLERK);
    ok((audit || []).length >= 2, 'both changes are in the audit log');
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    await supabase.from('accounting_user_access').delete().eq('company_id', CO).eq('user_id', CLERK);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
