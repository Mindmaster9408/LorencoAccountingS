'use strict';
// E2E — Leo company banking details (2026-12-04), sandbox company 51 only.
// Saves fictional Capitec Business details through the real route, checks the invoice
// line, clears them, checks a half-filled warning, then puts company 51's original
// banking values back. Run: node scripts/e2e/leo_bank_details_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');
const { bankingLine } = require(B + '/modules/accounting/services/invoicePdfService');

const CO = 51;
const COLS = 'bank_name, bank_branch_code, bank_account_number, bank_account_type, bank_account_holder, company_name, trading_name';
const app = express(); app.use(express.json());
app.use('/api/accounting/company', authenticateToken, require(B + '/modules/accounting/routes/company'));
const token = jwt.sign({ userId: 1, companyId: CO, role: 'business_owner', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const row = async () => (await supabase.from('companies').select(COLS).eq('id', CO).single()).data;

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting/company`;
  const call = (method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const original = await row();
  const name = original.company_name;
  try {
    let r = await call('GET', '/banks');
    const cb = (r.body.banks || []).find(b => b.value === 'capitec_business');
    ok(r.status === 200 && cb && cb.code === '450105' && cb.label === 'Capitec Business', 'bank list: Capitec Business 450105');

    console.log('A. fill in');
    r = await call('PUT', '/' + CO, { name, bankName: 'Capitec Business', branchCode: '450105', accountNumber: '1234567890', accountType: 'business', accountHolder: 'Test Holder (Pty) Ltd' });
    ok(r.status === 200 && r.body.warnings.length === 0, 'saved, no warning');
    let c = await row();
    ok(c.bank_name === 'Capitec Business' && c.bank_branch_code === '450105' && c.bank_account_type === 'business', 'stored as the bank’s name, business account');
    ok(bankingLine(c) === 'Capitec Business   |   Test Holder (Pty) Ltd   |   Acc: 1234567890   |   Branch: 450105', 'invoice line prints');
    r = await call('GET', '/' + CO);
    ok(r.body.bankName === 'Capitec Business' && r.body.accountNumber === '1234567890', 'page reads it back');

    console.log('B. other saves leave it alone');
    r = await call('PUT', '/' + CO, { name });
    c = await row();
    ok(c.bank_account_number === '1234567890', 'a save without banking fields keeps them (logo, other callers)');

    console.log('C. half filled → warning, not printed');
    r = await call('PUT', '/' + CO, { name, bankName: 'Capitec Business', branchCode: '450105', accountNumber: '', accountType: 'business', accountHolder: '' });
    c = await row();
    ok(r.status === 200 && r.body.warnings.length === 1 && /account number/.test(r.body.warnings[0]), 'warning: add the account number');
    ok(c.bank_account_number === null && bankingLine(c) === null, 'account number cleared, nothing prints');

    console.log('D. cleared → not on the invoice');
    r = await call('PUT', '/' + CO, { name, bankName: '', branchCode: '', accountNumber: '', accountType: 'cheque', accountHolder: '' });
    c = await row();
    ok(r.status === 200 && r.body.warnings.length === 0, 'saved, no warning');
    ok(c.bank_name === null && c.bank_branch_code === null && c.bank_account_number === null && c.bank_account_holder === null && c.bank_account_type === null, 'all banking fields empty');
    ok(bankingLine(c) === null, 'nothing prints on the invoice');
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    const restore = {};
    ['bank_name', 'bank_branch_code', 'bank_account_number', 'bank_account_type', 'bank_account_holder'].forEach(k => { restore[k] = original[k]; });
    await supabase.from('companies').update(restore).eq('id', CO);
    const after = await row();
    const same = Object.keys(restore).every(k => after[k] === original[k]);
    console.log(same ? 'cleanup: company 51 banking values restored' : 'cleanup: NOT restored');
    if (!same) fail++;
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
