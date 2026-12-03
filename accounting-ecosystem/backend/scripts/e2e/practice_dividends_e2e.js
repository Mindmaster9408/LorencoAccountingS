'use strict';
// E2E — Firmflow dividends + Dividends Tax (migration 207). Sandbox only: practice = co 51,
// isolation check from co 61. Creates a fictional client + shareholders and removes everything after.
// Run: node scripts/e2e/practice_dividends_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');

const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, requireModule('practice'), require(B + '/modules/practice'));
const tok = (userId, companyId) => jwt.sign({ userId, companyId, role: 'business_owner', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const CO = 51, OTHER = 61, TAG = 'E2E-DIV-' + Date.now().toString(36);

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/practice/dividends`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const t51 = tok(1, CO), t61 = tok(1, OTHER);
  let clientId = null;
  try {
    clientId = (await db.query(`INSERT INTO practice_clients (company_id, name, client_type, is_active) VALUES ($1, $2, 'company', true) RETURNING id`, [CO, TAG + ' Test Co (Pty) Ltd'])).rows[0].id;
    await db.query(`INSERT INTO practice_company_shareholders (company_id, client_id, shareholder_name, shareholder_type, percentage, status) VALUES
      ($1,$2,'Test Person A','individual',50,'active'), ($1,$2,'Test Family Trust','trust',30,'active'),
      ($1,$2,'Test Holdco (Pty) Ltd','company',20,'active'), ($1,$2,'Old Holder','individual',10,'transferred')`, [CO, clientId]);

    console.log('A. shareholders + preview');
    let r = await call(t51, 'GET', `/client/${clientId}/shareholders`);
    ok(r.status === 200 && r.body.suggested_lines.length === 3, 'register gives 3 active shareholders (transferred one left out)');
    r = await call(t51, 'POST', '/preview', { client_id: clientId, total_amount: 100000, payment_date: '2026-11-15' });
    ok(r.status === 200 && r.body.totalTax === 16000 && r.body.dueDate === '2026-12-31', `preview: tax R16 000, due 31 Dec (got ${r.body.totalTax}, ${r.body.dueDate})`);
    ok((r.body.warnings || []).some(w => /Test Holdco/.test(w)), 'warns: no declaration yet from the company');

    console.log('B. declare');
    r = await call(t51, 'POST', '/', { client_id: clientId, total_amount: 100000, declaration_date: '2026-11-01', payment_date: '2026-11-15', description: TAG });
    ok(r.status === 201 && r.body.dividend.status === 'declared', 'declared (201)');
    const div = r.body.dividend; const id = div.id;
    ok(div.total_tax === 16000 && div.total_net === 84000 && div.lines.length === 3, 'header + 3 lines saved, totals right');
    ok(/^DIV-\d{4}$/.test(div.reference), 'reference ' + div.reference);
    const db1 = (await db.query('SELECT SUM(gross_amount) g, SUM(tax_amount) t FROM practice_dividend_lines WHERE dividend_id = $1', [id])).rows[0];
    ok(Number(db1.g) === 100000 && Number(db1.t) === 16000, 'lines in DB add up');

    console.log('C. change while declared');
    const lines = div.lines.map(l => ({ ...l, declaration_received: l.shareholder_type === 'company' ? true : l.declaration_received }));
    r = await call(t51, 'PUT', '/' + id, { total_amount: 50000, lines });
    ok(r.status === 200 && r.body.dividend.total_tax === 8000 && r.body.dividend.total_amount === 50000, 'amount changed → tax R8 000');
    ok(r.body.dividend.lines.find(l => l.shareholder_type === 'company').declaration_received === true, 'declaration marked received');
    r = await call(t51, 'PUT', '/' + id, { total_amount: 50000, lines: lines.map(l => ({ ...l, percentage: 10 })) });
    ok(r.status === 400 && /100%/.test(r.body.error), 'percentages not 100% refused');

    console.log('D. the cycle');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'declared' });
    ok(r.status === 400, 'step without a date refused');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'declared', date: '2026-11-05', reference: 'RES-1' });
    ok(r.status === 200 && r.body.dividend.status === 'resolution_signed', 'resolution signed');
    r = await call(t51, 'PUT', '/' + id, { total_amount: 1 });
    ok(r.status === 409, 'changing after "declared" is locked');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'resolution_signed', date: '2026-12-02' });
    ok(r.status === 200 && r.body.dividend.due_date === '2027-01-31' && r.body.dividend.paid_date === '2026-12-02', 'paid 2 Dec → due moves to 31 Jan 2027');
    r = await call(t51, 'POST', `/${id}/undo`, { reason: 'x' });
    ok(r.status === 400, 'undo without a proper reason refused');
    r = await call(t51, 'POST', `/${id}/undo`, { reason: 'Wrong payment date' });
    ok(r.status === 200 && r.body.dividend.status === 'resolution_signed' && r.body.dividend.paid_date === null, 'step back clears the paid date');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'resolution_signed', date: '2026-11-15' });
    ok(r.status === 200 && r.body.dividend.due_date === '2026-12-31', 'paid again 15 Nov → due 31 Dec');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'paid_to_shareholders', date: '2026-12-10', reference: 'DTR01-TEST' });
    ok(r.status === 200 && r.body.dividend.status === 'return_submitted', 'DTR01 submitted');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'return_submitted', date: '2026-12-11', amount: 7000 });
    ok(r.status === 409 && r.body.code === 'AMOUNT_DIFFERS', 'paying a different amount needs confirmation');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'return_submitted', date: '2026-12-11', reference: 'PRN-TEST' });
    ok(r.status === 200 && r.body.dividend.tax_paid_amount === 8000, 'tax paid R8 000');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'return_submitted', date: '2026-12-11' });
    ok(r.status === 409, 'stale step (already moved on) refused');
    r = await call(t51, 'POST', `/${id}/advance`, { expected_status: 'tax_paid' });
    ok(r.status === 200 && r.body.dividend.status === 'completed' && r.body.dividend.next_step === null, 'completed');
    r = await call(t51, 'POST', `/${id}/cancel`, { reason: 'Should not work' });
    ok(r.status === 409, 'completed cannot be cancelled');

    console.log('E. history, list, summary');
    r = await call(t51, 'GET', '/' + id);
    const types = r.body.events.map(e => e.event_type + ':' + (e.to_status || ''));
    ok(r.body.events.length === 9 && types.includes('undo:resolution_signed'), `history has every step incl. the undo (${r.body.events.length})`);
    r = await call(t51, 'GET', `?client_id=${clientId}`);
    ok(r.status === 200 && r.body.dividends.length === 1 && r.body.dividends[0].client_name.startsWith(TAG), 'list by client');
    r = await call(t51, 'GET', '/summary');
    ok(r.status === 200 && r.body.by_status.completed >= 1, 'summary counts');

    console.log('F. second dividend: missing declaration + cancel');
    r = await call(t51, 'POST', '/', { client_id: clientId, total_amount: 1000, declaration_date: '2026-11-01', payment_date: '2026-11-15' });
    const id2 = r.body.dividend.id;
    await call(t51, 'POST', `/${id2}/advance`, { expected_status: 'declared', date: '2026-11-02' });
    r = await call(t51, 'POST', `/${id2}/advance`, { expected_status: 'resolution_signed', date: '2026-11-15' });
    ok(r.status === 409 && r.body.code === 'DECLARATIONS_MISSING', 'paid with an exempt shareholder and no declaration → asks to confirm');
    r = await call(t51, 'POST', `/${id2}/cancel`, { reason: 'Declared in error' });
    ok(r.status === 200 && r.body.dividend.status === 'cancelled', 'cancelled with reason');

    console.log('G. tenant isolation');
    r = await call(t61, 'GET', '/' + id);
    ok(r.status === 404, 'other practice cannot open it');
    r = await call(t61, 'POST', '/', { client_id: clientId, total_amount: 100, declaration_date: '2026-11-01', payment_date: '2026-11-15' });
    ok(r.status === 404, 'other practice cannot declare on this client');
    r = await call(t61, 'POST', `/${id2}/undo`, { reason: 'Not mine at all' });
    ok(r.status === 404, 'other practice cannot step it');
    r = await call(t61, 'GET', `?client_id=${clientId}`);
    ok(r.status === 200 && r.body.dividends.length === 0, 'other practice list is empty');
    const nLeo = (await db.query(`SELECT count(*)::int n FROM journals WHERE company_id = $1 AND created_at > now() - interval '10 minutes' AND description ILIKE '%dividend%'`, [CO])).rows[0].n;
    ok(nLeo === 0, 'nothing posted in the books');
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    if (clientId) {
      await db.query('DELETE FROM practice_dividends WHERE company_id = $1 AND client_id = $2', [CO, clientId]);
      await db.query('DELETE FROM practice_company_shareholders WHERE company_id = $1 AND client_id = $2', [CO, clientId]);
      await db.query('DELETE FROM practice_clients WHERE id = $1 AND company_id = $2', [clientId, CO]);
    }
    const left = (await db.query('SELECT count(*)::int n FROM practice_clients WHERE name LIKE $1', [TAG + '%'])).rows[0].n;
    console.log(left === 0 ? 'cleanup: all test rows removed' : 'cleanup: ' + left + ' test rows LEFT');
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
