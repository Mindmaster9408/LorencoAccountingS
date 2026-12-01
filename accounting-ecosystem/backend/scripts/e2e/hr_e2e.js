// HR Phase 1 E2E against test company 51 only (Rule H1). Same middleware chain as server.js.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); // backend dir
process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const app = express(); app.use(express.json());
app.use('/api/hr', authenticateToken, requireModule('hr'), auditMiddleware, require(B + '/modules/hr'));
const CO = 51;
const tok = (userId, role) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const created = { docs: [], contracts: [], training: [], disc: [] };
const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/hr`;
  const call = (t, method, path, body, form) => fetch(base + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + t }, body && !form ? { 'Content-Type': 'application/json' } : {}), body: form ? body : body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  // temp role for user 39 in co 51 (restored in finally)
  const { data: orig } = await supabase.from('user_company_access').select('id, role').eq('user_id', 39).eq('company_id', CO).single();
  await supabase.from('user_company_access').update({ role: 'accountant' }).eq('id', orig.id);
  try {
    const owner = tok(36, 'business_owner'), acct = tok(39, 'accountant'), mgr = tok(37, 'store_manager');

    let r = await call(owner, 'GET', '/context');
    ok(r.status === 200 && r.body.company.id === CO && r.body.user.canDisciplinary === true, 'owner context, may see disciplinary');
    r = await call(mgr, 'GET', '/employees');
    ok(r.status === 403, 'store_manager refused (' + r.status + ')');

    r = await call(owner, 'GET', '/employees');
    ok(r.status === 200 && r.body.employees.length > 0, `employee list (${r.body.employees && r.body.employees.length})`);
    ok(r.status === 200 && !('salary' in r.body.employees[0]) && !('account_number' in r.body.employees[0]) && !('tax_number' in r.body.employees[0]), 'no salary/bank/tax fields leak');
    const emp = r.body.employees[0].id;

    const { data: other } = await supabase.from('employees').select('id').neq('company_id', CO).limit(1).single();
    r = await call(owner, 'GET', '/employees/' + other.id);
    ok(r.status === 404, 'employee of another company → 404');
    r = await call(owner, 'POST', `/employees/${other.id}/contracts`, { contract_type: 'permanent', start_date: '2026-01-01' });
    ok(r.status === 404, 'cannot write to another company\'s employee');

    r = await call(owner, 'PUT', `/employees/${emp}/profile`, { emergency_contact_name: 'E2E Contact', probation_end_date: '2026-12-10', manager_employee_id: emp });
    ok(r.status === 400, 'own manager refused');
    r = await call(owner, 'PUT', `/employees/${emp}/profile`, { emergency_contact_name: 'E2E Contact', probation_end_date: '2026-12-10' });
    ok(r.status === 200 && r.body.profile.emergency_contact_name === 'E2E Contact', 'profile upsert');

    // document upload
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('%PDF-1.4\n% E2E test document\n%%EOF')], { type: 'application/pdf' }), 'e2e-permit.pdf');
    fd.append('category', 'work_permit'); fd.append('title', 'E2E work permit'); fd.append('expiry_date', '2026-12-08');
    r = await call(owner, 'POST', `/employees/${emp}/documents`, fd, true);
    ok(r.status === 201, 'document upload (' + r.status + ' ' + (r.body.error || '') + ')');
    const docId = r.body.document && r.body.document.id; if (docId) created.docs.push(docId);
    if (docId) {
      r = await call(owner, 'GET', `/documents/${docId}/url`);
      ok(r.status === 200 && /^https:\/\//.test(r.body.url), 'signed URL issued');
      const f = await fetch(r.body.url); const txt = await f.text();
      ok(f.status === 200 && txt.includes('E2E test document'), 'signed URL serves the original file');
      const { data: bucket } = await supabase.storage.getBucket('hr-files');
      ok(bucket && bucket.public === false, 'bucket hr-files is private');
    }
    const bad = new FormData(); bad.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt'); bad.append('category', 'other'); bad.append('title', 'x');
    r = await call(owner, 'POST', `/employees/${emp}/documents`, bad, true);
    ok(r.status === 400, 'text file refused');

    r = await call(owner, 'POST', `/employees/${emp}/contracts`, { contract_type: 'fixed_term', start_date: '2026-01-01' });
    ok(r.status === 400, 'fixed term without end date refused');
    r = await call(owner, 'POST', `/employees/${emp}/contracts`, { contract_type: 'fixed_term', start_date: '2026-01-01', end_date: '2026-12-31', document_id: docId, hours_per_week: '40' });
    ok(r.status === 201, 'contract created with linked document'); if (r.body.record) created.contracts.push(r.body.record.id);
    r = await call(owner, 'PUT', `/contracts/${created.contracts[0]}`, { notice_period_days: 30 });
    ok(r.status === 200 && r.body.record.notice_period_days === 30, 'contract updated');

    r = await call(owner, 'POST', `/employees/${emp}/training`, { course_name: 'E2E First Aid', completed_date: '2025-12-01', expiry_date: '2026-11-20' });
    ok(r.status === 201, 'training created'); if (r.body.record) created.training.push(r.body.record.id);

    r = await call(owner, 'POST', `/employees/${emp}/disciplinary`, { incident_date: '2026-11-15', category: 'late_coming', description: 'E2E test', action: 'written_warning', valid_until: '2026-12-20' });
    ok(r.status === 201, 'disciplinary created (owner)'); if (r.body.record) created.disc.push(r.body.record.id);
    r = await call(owner, 'DELETE', `/disciplinary/${created.disc[0]}`);
    ok(r.status === 404, 'disciplinary cannot be deleted');

    r = await call(owner, 'GET', '/attention?days=60');
    const kinds = (r.body.items || []).filter(i => i.employeeId === emp).map(i => i.kind).sort().join(',');
    ok(r.status === 200 && kinds.includes('document') && kinds.includes('training') && kinds.includes('probation') && kinds.includes('contract') && kinds.includes('warning'), 'attention list has all 5 kinds: ' + kinds);
    ok((r.body.items || []).some(i => i.kind === 'training' && i.urgency === 'expired'), 'expired training flagged');

    // accountant: HR yes, disciplinary no
    r = await call(acct, 'GET', '/employees/' + emp);
    ok(r.status === 200 && r.body.disciplinary === null, 'accountant sees employee, not disciplinary');
    r = await call(acct, 'POST', `/employees/${emp}/disciplinary`, { incident_date: '2026-11-15', category: 'other', description: 'x', action: 'pending' });
    ok(r.status === 403, 'accountant cannot add disciplinary');
    r = await call(acct, 'GET', '/attention');
    ok(r.status === 200 && !(r.body.items || []).some(i => i.kind === 'warning'), 'accountant attention list hides warnings');

    r = await call(owner, 'GET', '/employees/' + emp);
    ok(r.status === 200 && r.body.documents.length >= 1 && r.body.contracts.length >= 1 && r.body.leave && Array.isArray(r.body.leave.balances), 'employee detail incl. Paytime leave');

    // immutability trigger
    const { error: trgErr } = await supabase.from('hr_documents').update({ storage_path: 'x/y' }).eq('id', docId);
    ok(!!trgErr, 'stored file path cannot be changed (DB trigger)');

    r = await call(owner, 'DELETE', `/documents/${docId}`);
    ok(r.status === 200, 'document soft-removed');
    r = await call(owner, 'GET', `/documents/${docId}/url`);
    ok(r.status === 404, 'removed document no longer opens');

    const { count } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('module', 'hr').eq('company_id', CO);
    ok(count > 0, `audit rows written (${count})`);
  } catch (e) { fail++; console.log('  ✘ crashed:', e.message); }
  finally {
    await supabase.from('user_company_access').update({ role: orig.role }).eq('id', orig.id);
    console.log(`\nRESULT ${pass}/${pass + fail}  (user 39 role restored to ${orig.role})`);
    console.log('LEFT IN CO 51:', JSON.stringify(created));
    srv.close(); process.exit(fail ? 1 : 0);
  }
})();
