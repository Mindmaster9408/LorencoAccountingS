'use strict';
// E2E — Firmflow dividend ↔ Ledger Leo check (Phase 2, migration 208). Sandbox only:
// practice = co 51, the client's Leo books = co 61, joined by a TEMPORARY eco_clients link.
// Everything created here (link, client, accounts, bank account, role, journals) is removed after.
// Run: node scripts/e2e/practice_dividends_leo_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');
const { supabase } = require(B + '/config/database');
const { canReadClientBooks } = require(B + '/modules/practice/lib/dividend-leo-recon');

const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, requireModule('practice'), require(B + '/modules/practice'));
const tok = (userId, companyId) => jwt.sign({ userId, companyId, role: 'business_owner', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const PRACTICE = 51, LEO = 61, TAG = 'E2E-DIVLEO-' + Date.now().toString(36);

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/practice/dividends`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const t51 = tok(1, PRACTICE), t61 = tok(1, LEO);
  const made = { eco: null, client: null, bankGl: null, bankAcc: null, dtAcc: null, journals: [] };
  const journal = async (date, desc, lines) => {
    const c = await db.getClient();
    try {
      await c.query('BEGIN');
      const id = (await c.query(`INSERT INTO journals (company_id, date, reference, description, status, source_type) VALUES ($1,$2,$3,$4,'posted',$5) RETURNING id`,
        [LEO, date, TAG, desc, lines.some(l => l[0] === made.bankGl) ? 'bank' : 'manual'])).rows[0].id;
      for (const [acc, dr, cr] of lines) await c.query('INSERT INTO journal_lines (journal_id, account_id, debit, credit, description) VALUES ($1,$2,$3,$4,$5)', [id, acc, dr, cr, desc]);
      await c.query('COMMIT'); made.journals.push(id); return id;
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  try {
    // ── setup ────────────────────────────────────────────────────────────────
    const acc = async (code, name, type) => (await db.query('INSERT INTO accounts (company_id, code, name, type, is_active) VALUES ($1,$2,$3,$4,true) RETURNING id', [LEO, code, name, type])).rows[0].id;
    made.bankGl = await acc('E2E-1010', TAG + ' Bank', 'asset');
    made.dtAcc = await acc('E2E-2610', TAG + ' Dividends Tax Payable', 'liability');
    made.bankAcc = (await db.query(`INSERT INTO bank_accounts (company_id, name, account_type, ledger_account_id, is_active) VALUES ($1,$2,'current',$3,true) RETURNING id`, [LEO, TAG + ' Bank', made.bankGl])).rows[0].id;
    const payable = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '2600'`, [LEO])).rows[0].id;
    const re = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '3100'`, [LEO])).rows[0].id;
    made.eco = (await db.query(`INSERT INTO eco_clients (company_id, name, client_company_id, is_active, billing_excluded) VALUES ($1,$2,$3,true,true) RETURNING id`, [PRACTICE, TAG, LEO])).rows[0].id;
    made.client = (await db.query(`INSERT INTO practice_clients (company_id, name, client_type, is_active, eco_client_id) VALUES ($1,$2,'company',true,$3) RETURNING id`, [PRACTICE, TAG + ' Client', made.eco])).rows[0].id;
    await db.query(`INSERT INTO practice_company_shareholders (company_id, client_id, shareholder_name, shareholder_type, percentage, status) VALUES
      ($1,$2,'Test Person A','individual',80,'active'), ($1,$2,'Test Holdco','company',20,'active')`, [PRACTICE, made.client]);

    // dividend R50 000: A 40 000 → tax 8 000; Holdco 10 000 exempt → tax 8 000, net 42 000
    let r = await call(t51, 'POST', '/', { client_id: made.client, total_amount: 50000, declaration_date: '2026-11-02', payment_date: '2026-11-16',
      lines: [{ shareholder_name: 'Test Person A', shareholder_type: 'individual', percentage: 80 },
        { shareholder_name: 'Test Holdco', shareholder_type: 'company', percentage: 20, declaration_received: true }] });
    const id = r.body.dividend.id;
    ok(r.status === 201 && r.body.dividend.total_tax === 8000 && r.body.dividend.total_net === 42000, 'dividend declared: tax R8 000, net R42 000');

    console.log('A. nothing in the books yet');
    r = await call(t51, 'GET', `/${id}/leo-recon`);
    ok(r.status === 200 && r.body.status === 'checked' && r.body.leo_company_id === LEO, 'linked to the client’s Leo company');
    ok(r.body.roles.dividends_payable && r.body.roles.dividends_payable.code === '2600', 'Dividends Payable found via standard code 2600');
    ok(r.body.roles.dividends_tax_payable === null, 'Dividends Tax Payable not set yet');
    ok(r.body.checks.declared.status === 'missing' && r.body.overall === 'attention', 'declared: not found → attention');
    ok(r.body.checks.paid.status === 'waiting' && r.body.checks.tax_paid.status === 'waiting', 'paid / tax: not yet (steps not reached)');

    console.log('B. declaration + payment booked, tax found only by description');
    await journal('2026-11-02', 'Dividend declared', [[re, 50000, 0], [payable, 0, 42000], [made.dtAcc, 0, 8000]]);
    await journal('2026-11-16', 'Dividend paid to shareholders', [[payable, 42000, 0], [made.bankGl, 0, 42000]]);
    await journal('2026-12-15', 'SARS dividends tax DTR01', [[made.dtAcc, 8000, 0], [made.bankGl, 0, 8000]]);
    for (const [st, date] of [['declared', '2026-11-03'], ['resolution_signed', '2026-11-16'], ['paid_to_shareholders', '2026-12-10'], ['return_submitted', '2026-12-15']]) {
      r = await call(t51, 'POST', `/${id}/advance`, { expected_status: st, date });
    }
    ok(r.status === 200 && r.body.dividend.status === 'tax_paid', 'Firmflow cycle moved to "tax paid"');
    r = await call(t51, 'GET', `/${id}/leo-recon`);
    ok(r.body.checks.declared.status === 'difference' && r.body.checks.declared.found === 42000, 'declared: only R42 000 visible without the tax account → difference');
    ok(r.body.checks.paid.status === 'match' && r.body.checks.paid.found === 42000, 'paid: R42 000 from the bank agrees');
    ok(r.body.checks.tax_paid.status === 'possible' && r.body.checks.tax_paid.by_description === true, 'tax: found by description only → possible');

    console.log('C. tax account role chosen → exact');
    await db.query(`INSERT INTO account_roles (company_id, role, account_id) VALUES ($1, 'dividends_tax_payable', $2)`, [LEO, made.dtAcc]);
    r = await call(t51, 'GET', `/${id}/leo-recon`);
    ok(r.body.roles.dividends_tax_payable && r.body.roles.dividends_tax_payable.code === 'E2E-2610', 'role picked up');
    ok(r.body.checks.declared.status === 'match' && r.body.checks.declared.found === 50000, 'declared: R50 000 agrees');
    ok(r.body.checks.tax_paid.status === 'match' && r.body.checks.tax_paid.found === 8000, 'tax: R8 000 agrees');
    ok(r.body.overall === 'reconciled', 'overall: reconciled');
    ok((r.body.checks.paid.entries || []).length === 1 && r.body.checks.paid.entries[0].description === 'Dividend paid to shareholders', 'shows the Leo entry behind each check');

    console.log('D. a short payment shows the difference');
    await journal('2026-11-20', 'Dividend paid to shareholders (extra)', [[payable, 500, 0], [made.bankGl, 0, 500]]);
    r = await call(t51, 'GET', `/${id}/leo-recon`);
    ok(r.body.checks.paid.status === 'difference' && r.body.checks.paid.difference === 500 && r.body.overall === 'attention', 'paid R42 500 vs R42 000 → difference R500');

    console.log('E. access + isolation');
    ok(await canReadClientBooks(supabase, { userId: 1, isSuperAdmin: true }, PRACTICE, made.eco) === true, 'super user may read the books');
    ok(await canReadClientBooks(supabase, { userId: 99999999 }, PRACTICE, made.eco) === false, 'someone outside the practice may not');
    r = await call(t61, 'GET', `/${id}/leo-recon`);
    ok(r.status === 404, 'another practice cannot run the check');
    const nWritten = (await db.query(`SELECT count(*)::int n FROM journals WHERE company_id = $1 AND reference = $2`, [LEO, TAG])).rows[0].n;
    ok(nWritten === made.journals.length, 'the check wrote nothing in Leo (only the test’s own entries exist)');
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    if (made.journals.length) {
      await db.query('DELETE FROM journal_lines WHERE journal_id = ANY($1::int[])', [made.journals]);
      await db.query('DELETE FROM journals WHERE id = ANY($1::int[]) AND company_id = $2', [made.journals, LEO]);
    }
    await db.query(`DELETE FROM account_roles WHERE company_id = $1 AND role = 'dividends_tax_payable'`, [LEO]);
    if (made.client) {
      await db.query('DELETE FROM practice_dividends WHERE company_id = $1 AND client_id = $2', [PRACTICE, made.client]);
      await db.query('DELETE FROM practice_company_shareholders WHERE company_id = $1 AND client_id = $2', [PRACTICE, made.client]);
      await db.query('DELETE FROM practice_clients WHERE id = $1 AND company_id = $2', [made.client, PRACTICE]);
    }
    if (made.eco) await db.query('DELETE FROM eco_clients WHERE id = $1 AND company_id = $2', [made.eco, PRACTICE]);
    if (made.bankAcc) await db.query('DELETE FROM bank_accounts WHERE id = $1 AND company_id = $2', [made.bankAcc, LEO]);
    for (const a of [made.bankGl, made.dtAcc].filter(Boolean)) await db.query('DELETE FROM accounts WHERE id = $1 AND company_id = $2', [a, LEO]);
    const left = (await db.query(`SELECT (SELECT count(*) FROM eco_clients WHERE name = $1) + (SELECT count(*) FROM accounts WHERE name LIKE $2) + (SELECT count(*) FROM journals WHERE reference = $1) AS n`, [TAG, TAG + '%'])).rows[0].n;
    console.log(Number(left) === 0 ? 'cleanup: all test rows removed' : 'cleanup: ' + left + ' test rows LEFT');
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
