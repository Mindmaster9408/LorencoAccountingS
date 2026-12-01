// Insights Phase 2 E2E — report packs + read-only owner (owner_viewer). WRITES IN COMPANY 51 ONLY (Rule H1).
// Creates one test login (owner_viewer in 51, fictional e-mail) and deactivates it at the end.
// Published packs stay (they are immutable by design). No real e-mail is sent: publish runs with
// notify=false and the e-mail path is tested with a stub sender.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const packs = require(B + '/modules/insights/services/packService');

const CO = 51;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
app.get('/api/payroll/employees', authenticateToken, (req, res) => res.json({ leaked: true }));   // stands in for any other app
app.use('/api/auth', require(B + '/shared/routes/auth'));
const tok = (userId, role, sa, name) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null;
  try {
    // ── test login: owner_viewer in 51 ──
    const uname = 'e2e_owner_viewer_51';
    let { data: u } = await supabase.from('users').select('id').eq('username', uname).maybeSingle();
    if (!u) {
      ({ data: u } = await supabase.from('users').insert({ username: uname, email: 'owner.viewer.e2e@example.test', full_name: 'E2E Owner Viewer',
        password_hash: await bcrypt.hash('x' + Date.now(), 10), role: 'owner_viewer', is_active: true }).select('id').single());
    }
    viewerId = u.id;
    await supabase.from('users').update({ is_active: true, role: 'owner_viewer' }).eq('id', viewerId);   // a re-run reactivates the test login
    await supabase.from('user_company_access').delete().eq('user_id', viewerId).eq('company_id', CO);
    const { error: aErr } = await supabase.from('user_company_access').insert({ user_id: viewerId, company_id: CO, role: 'owner_viewer', is_active: true, is_primary: true, granted_at: new Date().toISOString() });
    ok(!aErr, 'owner_viewer test login in 51 (user ' + viewerId + ')' + (aErr ? ' ' + aErr.message : ''));

    const viewer = tok(viewerId, 'owner_viewer', false, 'E2E Owner Viewer');
    const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
    const owner = tok(36, 'business_owner', false, 'Client owner');   // direct business_owner of 51
    const shop = tok(37, 'store_manager');

    // ── the gate ──
    let r = await call(viewer, 'GET', '/api/payroll/employees');
    ok(r.status === 403 && r.body.code === 'READ_ONLY_ROLE', 'owner_viewer blocked from other app APIs (403 READ_ONLY_ROLE)');
    r = await call(owner, 'GET', '/api/payroll/employees');
    ok(r.status === 200, 'business_owner unaffected by the gate');
    r = await call(viewer, 'POST', '/api/auth/sso-launch', { targetApp: 'payroll', companyId: CO });
    ok(r.status === 403 && r.body.code === 'READ_ONLY_ROLE', 'sso-launch payroll refused for owner_viewer');
    r = await call(viewer, 'POST', '/api/auth/sso-launch', { targetApp: 'insights', companyId: CO });
    ok(r.status === 200 && r.body.appToken, 'sso-launch insights allowed for owner_viewer' + (r.status === 200 && r.body.appToken ? '' : ` (${r.status} ${JSON.stringify(r.body).slice(0, 300)})`));
    const launched = r.body.appToken && jwt.decode(r.body.appToken);
    ok(launched && launched.role === 'owner_viewer', 'launched Insights token keeps role owner_viewer');

    // ── dashboard as owner_viewer ──
    r = await call(viewer, 'GET', '/api/insights/context');
    ok(r.status === 200 && r.body.permissions.readOnly && r.body.permissions.viewPacks && !r.body.permissions.managePacks, 'context: read-only, sees packs, cannot build');
    r = await call(viewer, 'GET', '/api/insights/overview?from=2026-11-01&to=2026-11-30');
    const live = r.body;
    ok(r.status === 200 && live.finance && live.finance.available, 'owner_viewer sees finance section');
    ok(live.people && live.people.available, 'owner_viewer sees people section');
    ok(!live.people.hr || !(live.people.hr.items || []).some(i => i.kind === 'warning'), 'no disciplinary warnings for owner_viewer');
    r = await call(shop, 'GET', '/api/insights/packs');
    ok(r.status === 403, 'store_manager cannot see packs');

    // ── build a pack ──
    r = await call(viewer, 'POST', '/api/insights/packs', { title: 'x', periodFrom: '2026-11-01', periodTo: '2026-11-30' });
    ok(r.status === 403, 'owner_viewer cannot create a pack');
    r = await call(owner, 'POST', '/api/insights/packs', { title: 'x', periodFrom: '2026-11-01', periodTo: '2026-11-30' });
    ok(r.status === 403, "client's own business_owner cannot create a pack");
    r = await call(ruan, 'POST', '/api/insights/packs', { title: 'E2E pack — November 2026', periodFrom: '2026-11-01', periodTo: '2026-11-30',
      summary: 'E2E summary', sectionNotes: { finance: 'E2E finance note' }, sections: { finance: true, sales: true, people: true, fleet: false } });
    ok(r.status === 201 && r.body.pack.status === 'draft', 'super admin creates a draft');
    const id = r.body.pack.id;
    r = await call(ruan, 'PUT', `/api/insights/packs/${id}`, { summary: 'E2E summary (edited)' });
    ok(r.status === 200 && r.body.pack.summary === 'E2E summary (edited)', 'draft edited');
    r = await call(viewer, 'GET', '/api/insights/packs');
    ok(r.status === 200 && !r.body.packs.some(p => p.id === id), 'owner_viewer does not see drafts');
    r = await call(viewer, 'GET', `/api/insights/packs/${id}`);
    ok(r.status === 404, 'owner_viewer cannot open a draft');
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/comments`, { body: 'hi' });
    ok(r.status === 404, 'no comments on a draft');

    // ── publish ──
    r = await call(ruan, 'GET', '/api/insights/packs/recipients');
    ok(r.status === 200 && r.body.recipients.some(x => x.userId === viewerId && x.role === 'owner_viewer'), 'recipients list includes the owner_viewer');
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/publish`, { notify: true, recipientUserIds: [999999] });
    ok(r.status === 400, 'publish refuses a recipient who is not an owner of 51');
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/publish`, { notify: false });
    ok(r.status === 200 && r.body.pack.status === 'published' && r.body.pack.snapshot, 'published with frozen snapshot');
    const snap = r.body.pack.snapshot;
    ok(snap.fleet.reason === 'excluded', 'excluded section frozen as excluded');
    // jsonb does not keep key order → compare key-sorted
    const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x);
    const kpiSame = canon(snap.finance.kpis) === canon(live.finance && live.finance.kpis);
    ok(kpiSame, 'frozen finance KPIs = live dashboard for the same period' + (kpiSame ? '' : `
      frozen: ${JSON.stringify(snap.finance.kpis).slice(0, 400)}
      live:   ${JSON.stringify(live.finance && live.finance.kpis).slice(0, 400)}`));
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/publish`, { notify: false });
    ok(r.status === 409, 'cannot publish twice');
    r = await call(ruan, 'PUT', `/api/insights/packs/${id}`, { summary: 'changed' });
    ok(r.status === 409, 'published pack cannot be edited (API)');
    r = await call(ruan, 'DELETE', `/api/insights/packs/${id}`);
    ok(r.status === 409, 'published pack cannot be deleted (API)');

    // DB trigger, past the API (in a transaction that is rolled back)
    for (const [label, sql] of [
      ['snapshot change', `UPDATE insights_report_packs SET snapshot = '{}'::jsonb WHERE id = ${id}`],
      ['summary change', `UPDATE insights_report_packs SET summary = 'x' WHERE id = ${id}`],
      ['delete', `DELETE FROM insights_report_packs WHERE id = ${id}`],
    ]) {
      await pg.query('BEGIN');
      let blocked = false; try { await pg.query(sql); } catch (e) { blocked = /frozen|cannot be deleted/.test(e.message); }
      await pg.query('ROLLBACK');
      ok(blocked, `DB trigger blocks ${label} on a published pack`);
    }

    // ── owner reads + comments ──
    r = await call(viewer, 'GET', '/api/insights/packs');
    ok(r.status === 200 && r.body.packs.some(p => p.id === id && p.status === 'published'), 'owner_viewer sees the published pack');
    r = await call(viewer, 'GET', `/api/insights/packs/${id}`);
    ok(r.status === 200 && r.body.permissions.comment === true && r.body.permissions.manage === false && r.body.notifications.length === 0, 'owner_viewer opens it: may comment, not manage, no e-mail log');
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/comments`, { body: 'Why is revenue down?', section: 'finance' });
    ok(r.status === 201 && r.body.comment.section === 'finance', 'owner_viewer asks a question on finance');
    const q = r.body.comment.id;
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/comments`, { body: 'Seasonal — see note.', parentId: q });
    ok(r.status === 201 && r.body.comment.parent_id === q, 'accountant replies');
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/comments`, { body: 'Thanks', parentId: r.body.comment.id });
    ok(r.status === 201 && r.body.comment.parent_id === q, 'reply to a reply stays in the same thread');
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/comments`, { body: '   ' });
    ok(r.status === 400, 'empty comment refused');
    await pg.query('BEGIN');
    let cBlocked = false; try { await pg.query(`UPDATE insights_pack_comments SET body = 'edited' WHERE id = ${q}`); } catch (e) { cBlocked = /audit trail/.test(e.message); }
    await pg.query('ROLLBACK');
    ok(cBlocked, 'DB trigger blocks editing a comment');

    // ── PDF ──
    r = await call(viewer, 'GET', `/api/insights/packs/${id}/pdf`);
    ok(r.status === 200 && r.type.includes('application/pdf') && Buffer.from(r.body).slice(0, 4).toString() === '%PDF', `owner_viewer downloads the PDF (${r.body.byteLength || 0} bytes)`);

    // ── e-mail path with a stub sender (no real mail) ──
    const sent = [];
    const pack = (await call(ruan, 'GET', `/api/insights/packs/${id}`)).body.pack;
    const recips = (await packs.eligibleRecipients(CO)).filter(x => x.userId === viewerId);
    const n = await packs.sendPublishNotice(CO, { userId: 1, fullName: 'Ruan' }, pack, recips, { send: async m => { sent.push(m); return { success: true }; } });
    ok(n.status === 'sent' && sent.length === 1 && sent[0].to === 'owner.viewer.e2e@example.test', 'notice sent once per owner (stub)');
    ok(!/R\s?\d/.test(sent[0].body) && sent[0].html.includes('Insights'), 'notice has no figures, points to Insights');
    r = await call(ruan, 'GET', `/api/insights/packs/${id}`);
    ok(r.body.notifications.some(x => x.status === 'sent'), 'notification logged for the accountant');

    // ── withdraw ──
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/withdraw`, { reason: 'x' });
    ok(r.status === 403, 'owner_viewer cannot withdraw');
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/withdraw`, { reason: '' });
    ok(r.status === 400, 'withdraw needs a reason');
    r = await call(ruan, 'POST', `/api/insights/packs/${id}/withdraw`, { reason: 'E2E: late supplier invoice' });
    ok(r.status === 200 && r.body.pack.status === 'withdrawn' && r.body.pack.snapshot, 'withdrawn, snapshot kept');
    r = await call(viewer, 'POST', `/api/insights/packs/${id}/comments`, { body: 'late?' });
    ok(r.status === 409, 'no new comments on a withdrawn pack');
    r = await call(viewer, 'GET', `/api/insights/packs/${id}/pdf`);
    ok(r.status === 200, 'withdrawn pack still downloadable (marked withdrawn)');
    await pg.query('BEGIN');
    let wBlocked = false; try { await pg.query(`UPDATE insights_report_packs SET status = 'published', withdrawn_at = NULL, withdraw_reason = NULL WHERE id = ${id}`); } catch (e) { wBlocked = /final/.test(e.message); }
    await pg.query('ROLLBACK');
    ok(wBlocked, 'DB trigger: a withdrawn pack is final');

    // ── a draft can be deleted ──
    r = await call(ruan, 'POST', '/api/insights/packs', { title: 'E2E throwaway draft', periodFrom: '2026-10-01', periodTo: '2026-10-31' });
    r = await call(ruan, 'DELETE', `/api/insights/packs/${r.body.pack.id}`);
    ok(r.status === 200 && r.body.deleted, 'draft deleted');
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally {
    if (viewerId) {
      await supabase.from('user_company_access').update({ is_active: false }).eq('user_id', viewerId).eq('company_id', CO);
      await supabase.from('users').update({ is_active: false }).eq('id', viewerId);
      console.log('  (test login deactivated)');
    }
    await pg.end();
    console.log(`\nRESULT ${pass}/${pass + fail}`); srv.close(); process.exit(fail ? 1 : 0);
  }
})();
