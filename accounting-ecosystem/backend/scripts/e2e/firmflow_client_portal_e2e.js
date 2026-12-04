'use strict';
// E2E — Firmflow add-on "Client Portal" (2026-12-04, migration 214), sandbox company 51 only.
// Staff send a link → client opens the public page → uploads → staff accept / send back →
// request status follows; reminder rotates the link; revoke; add-on off; cross-company.
// Emails are captured (never really sent). Everything it creates — fictional client
// "E2E-PORTAL", requests, files (also in storage), tokens — is deleted at the end.
// Run: node scripts/e2e/firmflow_client_portal_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const emailSvc = require(B + '/shared/services/email');
const sent = [];
emailSvc.sendEmail = async o => { sent.push(o); return { success: true, id: 'e2e' }; };   // before the routes load
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51, OTHER = 61;
const TAG = 'E2E-PORTAL';
const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, require(B + '/modules/practice'));
app.use('/api/portal/public', require(B + '/modules/practice/client-portal/public'));
const sign = co => jwt.sign({ userId: 1, companyId: co, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
const T51 = sign(CO), T61 = sign(OTHER);
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : ''); } };
const created = { client: null, requests: [] };
const PDF = Buffer.from('%PDF-1.4\n% E2E portal test file — fictional\n%%EOF\n');

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, path, body, token = T51) => fetch(root + '/api/practice' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const pub = (tok, path = '', init) => fetch(root + '/api/portal/public/' + tok + path, init).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const up = (tok, files, fields = {}) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', new Blob([f.buf], { type: f.type }), f.name);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    return pub(tok, '/upload', { method: 'POST', body: fd });
  };
  const reqRow = async id => (await supabase.from('practice_document_requests').select('request_status, reminder_count, received_at').eq('id', id).single()).data;
  const { data: coBefore } = await supabase.from('companies').select('modules_enabled').eq('id', CO).single();
  try {
    console.log('0. setup — fictional client + two document requests');
    const { data: cl, error: clErr } = await supabase.from('practice_clients').insert({ company_id: CO, name: TAG + ' Client (Pty) Ltd', email: 'portal-e2e@example.invalid', is_active: true }).select('id').single();
    if (clErr) throw clErr;
    created.client = cl.id;
    let r = await call('POST', '/document-requests', { client_id: cl.id, request_title: TAG + ' Bank statements — Nov', document_category: 'banking', required_by_date: '2026-12-15' });
    const r1 = (r.body.document_request || r.body.request || r.body).id; created.requests.push(r1);
    r = await call('POST', '/document-requests', { client_id: cl.id, request_title: TAG + ' Payroll report — Nov', document_category: 'payroll' });
    const r2 = (r.body.document_request || r.body.request || r.body).id; created.requests.push(r2);
    ok(r1 && r2, 'two requests created', r.body);

    console.log('A. send link');
    r = await call('GET', '/client-portal/status');
    ok(r.status === 200 && r.body.enabled === true, 'add-on is on for company 51', r.body);
    r = await call('POST', `/client-portal/clients/${cl.id}/send-link`, {});
    ok(r.status === 200 && r.body.emailed && r.body.outstanding === 2 && /\/portal\/[0-9a-f]{64}$/.test(r.body.url), 'link emailed, 2 outstanding items, URL returned for copy', r.body);
    const tok1 = r.body.url.split('/').pop();
    const mail = sent[sent.length - 1];
    ok(mail && mail.to === 'portal-e2e@example.invalid' && mail.body.includes('Bank statements — Nov') && mail.body.includes(tok1), 'email lists the items and carries the link', mail && mail.subject);
    const { data: tokRow } = await supabase.from('practice_portal_tokens').select('token_hash').eq('client_id', cl.id).single();
    ok(tokRow && tokRow.token_hash !== tok1 && tokRow.token_hash.length === 64, 'only the hash is stored');

    console.log('B. public page');
    r = await pub(tok1);
    ok(r.status === 200 && r.body.client_name === TAG + ' Client (Pty) Ltd' && r.body.requests.length === 2, 'client sees their 2 open requests', r.body);
    ok(!JSON.stringify(r.body).includes('internal_notes') && r.body.requests.every(x => !('company_id' in x)), 'no internal fields leak to the public page');
    r = await pub('f'.repeat(64));
    ok(r.status === 404, 'unknown token → 404');
    r = await pub('not-a-token');
    ok(r.status === 404, 'malformed token → 404');

    console.log('C. uploads');
    r = await up(tok1, [{ buf: PDF, type: 'application/pdf', name: 'nov-bank.pdf' }], { request_id: r1, note: 'Here you go' });
    ok(r.status === 200 && r.body.results[0].accepted, 'PDF uploaded against request 1', r.body);
    ok((await reqRow(r1)).request_status === 'partially_received', 'request 1 → partially received');
    r = await up(tok1, [{ buf: Buffer.from('MZ'), type: 'application/x-msdownload', name: 'evil.exe' }]);
    ok(r.status === 400, 'an .exe is refused', r.body);
    r = await up(tok1, [{ buf: PDF, type: 'application/pdf', name: 'nov-bank-again.pdf' }], { request_id: r1 });
    ok(r.status === 200 && r.body.results[0].possible_duplicate === true, 'same file again → flagged as possible duplicate', r.body);
    r = await up(tok1, [{ buf: Buffer.from('%PDF-1.4\n% other\n'), type: 'application/pdf', name: 'something-else.pdf' }]);
    ok(r.status === 200 && r.body.results[0].accepted, '"something else" upload (not on the list)', r.body);
    r = await up(tok1, [{ buf: PDF, type: 'application/pdf', name: 'x.pdf' }], { request_id: 999999999 });
    ok(r.status === 400, 'request id that is not this client\'s open item → 400', r.body);

    console.log('D. staff review');
    r = await call('GET', '/client-portal/counts');
    ok(r.body.by_request[r1] && r.body.by_request[r1].total === 2 && r.body.by_request[r1].pending === 2 && r.body.pending_total >= 3, 'counts: request 1 has 2 new files; 3+ waiting overall', r.body);
    r = await call('GET', `/client-portal/files?request_id=${r1}`);
    const files = r.body.files || [];
    const first = files.find(f => f.original_filename === 'nov-bank.pdf'), dup = files.find(f => f.possible_duplicate);
    ok(first && dup && first.client_note === 'Here you go' && first.practice_clients.name.startsWith(TAG), 'file list with client + note', files);
    r = await call('GET', `/client-portal/files/${first.id}/url`);
    const dl = r.body.url ? await fetch(r.body.url).then(x => x.arrayBuffer()).then(b => Buffer.from(b)) : null;
    ok(dl && dl.equals(PDF), 'signed download link returns exactly the uploaded bytes');
    r = await call('POST', `/client-portal/files/${dup.id}/reject`, {});
    ok(r.status === 400, 'send back without a reason is refused');
    r = await call('POST', `/client-portal/files/${dup.id}/reject`, { reason: 'Duplicate — already have it' });
    ok(r.status === 200 && (await reqRow(r1)).request_status === 'partially_received', 'duplicate sent back; request stays partially received (other file still there)', r.body);
    r = await call('POST', `/client-portal/files/${first.id}/accept`, {});
    const after = await reqRow(r1);
    ok(r.status === 200 && after.request_status === 'received' && after.received_at, 'accept → request 1 received (stamped)', { r: r.body, after });
    r = await call('POST', `/client-portal/files/${first.id}/accept`, {});
    ok(r.status === 409, 'accepting twice → 409');
    r = await pub(tok1);
    ok(r.body.requests.length === 1 && r.body.requests[0].id === r2, 'public page now shows only request 2');
    ok(r.body.recent_files.some(f => f.status === 'rejected' && f.reason === 'Duplicate — already have it'), 'client sees why a file was sent back');

    console.log('E. reminder, revoke, add-on off, other company');
    r = await call('POST', `/client-portal/clients/${cl.id}/send-link`, { reminder: true });
    const tok2 = r.body.url && r.body.url.split('/').pop();
    const r2row = await reqRow(r2);
    ok(r.status === 200 && r2row.reminder_count === 1 && r2row.request_status === 'reminder_sent' && /^Reminder/.test(sent[sent.length - 1].subject), 'reminder: request 2 → reminder sent (count 1), reminder email', r2row);
    ok((await pub(tok1)).status === 404 && (await pub(tok2)).status === 200, 'old link stops working, new link works (rotated)');
    r = await call('POST', `/client-portal/clients/${cl.id}/revoke-link`);
    ok(r.status === 200 && (await pub(tok2)).status === 404, 'stop link → 404 at once');
    r = await call('POST', `/client-portal/clients/${cl.id}/send-link`, {});
    const tok3 = r.body.url.split('/').pop();
    await supabase.from('companies').update({ modules_enabled: (coBefore.modules_enabled || []).filter(m => m !== 'client_portal') }).eq('id', CO);
    ok((await pub(tok3)).status === 404, 'add-on switched off → client link answers 404');
    r = await call('POST', `/client-portal/clients/${cl.id}/send-link`, {});
    ok(r.status === 422 && r.body.code === 'CLIENT_PORTAL_NOT_ENABLED', 'add-on off → staff cannot send a link that would not open', r.body);
    await supabase.from('companies').update({ modules_enabled: coBefore.modules_enabled }).eq('id', CO);
    ok((await pub(tok3)).status === 200, 'add-on back on → link works again');
    r = await call('GET', `/client-portal/files/${first.id}/url`, null, T61);
    ok(r.status === 404, 'company 61 cannot open a company-51 file', r.body);
    r = await call('POST', `/client-portal/clients/${cl.id}/send-link`, {}, T61);
    ok(r.status === 404, 'company 61 cannot send a link for a company-51 client', r.body);
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    console.log('cleanup');
    await supabase.from('companies').update({ modules_enabled: coBefore.modules_enabled }).eq('id', CO);
    if (created.client) {
      const { data: fs } = await supabase.from('practice_document_files').select('storage_bucket, storage_path').eq('client_id', created.client);
      const paths = (fs || []).map(f => f.storage_path).filter(p => p && p !== 'pending');
      if (paths.length) { const { error } = await supabase.storage.from('collector-documents').remove(paths); if (error) console.log('   ! storage cleanup', error.message); }
      await supabase.from('practice_document_files').delete().eq('client_id', created.client);
      await supabase.from('practice_portal_tokens').delete().eq('client_id', created.client);
      if (created.requests.length) await supabase.from('practice_document_requests').delete().in('id', created.requests.filter(Boolean));
      await supabase.from('practice_clients').delete().eq('id', created.client);
      const { data: left } = await supabase.storage.from('collector-documents').list(`portal/${CO}/${created.client}`);
      const rows = (await supabase.from('practice_clients').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count;
      ok(!rows && !(left || []).length, 'cleanup: no E2E-PORTAL client, rows or stored files left', { rows, left: (left || []).length });
    }
    const { data: coAfter } = await supabase.from('companies').select('modules_enabled').eq('id', CO).single();
    ok(JSON.stringify(coAfter.modules_enabled) === JSON.stringify(coBefore.modules_enabled), 'company 51 modules exactly as before');
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
