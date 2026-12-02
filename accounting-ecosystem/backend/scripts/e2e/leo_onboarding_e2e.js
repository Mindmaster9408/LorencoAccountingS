// Leo guided setup ("Getting started") E2E — same middleware chain as server.js, company 51 only.
// Writes only leo_setup_decisions rows for co 51 and removes them again (via the API) at the end.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { supabase } = require(B + '/config/database');
const app = express(); app.use(express.json());
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = (userId, companyId, role, sa) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const CO = 51;

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting/onboarding`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const owner = tok(36, CO, 'business_owner');
  const cashier = tok(38, CO, 'cashier');
  const step = (b, k) => (b.steps || []).find(s => s.key === k);
  const startedAt = new Date().toISOString();
  try {
    const { count: pre } = await supabase.from('leo_setup_decisions').select('id', { count: 'exact', head: true }).eq('company_id', CO);
    ok(pre === 0, 'co 51 starts with no setup answers');

    let r = await call(owner, 'GET', '/status');
    ok(r.status === 200 && r.body.summary && r.body.summary.total === 6, `status 200, ${r.body.summary && r.body.summary.done}/6 done`);
    ok(r.body.decisionsAvailable === true, 'migration 200 is live (answers available)');
    const before = r.body.summary.done;
    ok(step(r.body, 'vat').status === 'todo' && step(r.body, 'vat').decisions.length === 1, 'VAT: not registered + no answer = to do, answer offered');

    r = await call(cashier, 'GET', '/status');
    ok(r.status === 200, 'cashier (bookkeeper) can view the checklist');
    r = await call(cashier, 'POST', '/decisions', { step: 'vat', decision: 'not_registered' });
    ok(r.status === 403, 'cashier cannot answer (403)');

    r = await call(owner, 'POST', '/decisions', { step: 'chart', decision: 'skip' });
    ok(r.status === 400, 'chart cannot be skipped (400)');
    r = await call(owner, 'POST', '/decisions', { step: 'vat', decision: 'new_business' });
    ok(r.status === 400, 'wrong answer for VAT refused (400)');

    r = await call(owner, 'POST', '/decisions', { step: 'vat', decision: 'not_registered', reason: 'E2E test' });
    ok(r.status === 200 && step(r.body, 'vat').status === 'skipped', 'VAT "not registered" → not applicable');
    ok(r.body.summary.done === before + 1, `progress +1 (${r.body.summary.done}/6)`);

    r = await call(owner, 'POST', '/decisions', { step: 'opening_balances', decision: 'new_business' });
    ok(r.status === 200 && /New business/.test(step(r.body, 'opening_balances').detail), 'opening balances: new business');
    r = await call(owner, 'POST', '/decisions', { step: 'opening_balances', decision: 'entered_by_journal' });
    ok(r.status === 200 && /journal/.test(step(r.body, 'opening_balances').detail), 'answer changed to "entered with a journal" (upsert, one row)');
    const { count: obRows } = await supabase.from('leo_setup_decisions').select('id', { count: 'exact', head: true }).eq('company_id', CO).eq('step', 'opening_balances');
    ok(obRows === 1, 'still exactly one row for that step');

    r = await call(owner, 'POST', '/decisions', { step: 'invoicing', decision: 'not_used' });
    ok(r.status === 200 && step(r.body, 'invoicing').status === 'skipped', 'invoicing: not used');
    ok(r.body.summary.done === before + 3, `progress ${r.body.summary.done}/6`);

    // no leak to another company
    const other = tok(1, 61, 'business_owner', true);
    r = await call(other, 'GET', '/status');
    ok(r.status === 200 && step(r.body, 'vat').status === 'todo', 'co 61 does not see co 51 answers');

    // DB CHECK constraint holds even past the API
    const bad = await supabase.from('leo_setup_decisions').insert({ company_id: CO, step: 'bank', decision: 'not_used' });
    ok(!!bad.error, 'DB refuses an answer the API does not allow');

    // undo everything through the API
    for (const s of ['vat', 'opening_balances', 'invoicing']) {
      r = await call(owner, 'DELETE', '/decisions/' + s);
      ok(r.status === 200 && r.body.removed === true, `undo ${s}`);
    }
    ok(r.body.summary.done === before, `back to ${before}/6`);
    r = await call(owner, 'DELETE', '/decisions/vat');
    ok(r.status === 200 && r.body.removed === false, 'undo twice = no-op');

    const { data: audit } = await supabase.from('accounting_audit_log').select('action_type')
      .eq('company_id', CO).in('action_type', ['SETUP_DECISION', 'SETUP_DECISION_UNDONE']).gte('created_at', startedAt);
    const n = t => (audit || []).filter(a => a.action_type === t).length;
    ok(n('SETUP_DECISION') === 4 && n('SETUP_DECISION_UNDONE') === 3, `audit log: ${n('SETUP_DECISION')} answers, ${n('SETUP_DECISION_UNDONE')} undos`);

    const { count: post } = await supabase.from('leo_setup_decisions').select('id', { count: 'exact', head: true }).eq('company_id', CO);
    ok(post === 0, 'co 51 left with no setup answers');
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally { console.log(`\nRESULT ${pass}/${pass + fail}`); srv.close(); process.exit(fail ? 1 : 0); }
})();
