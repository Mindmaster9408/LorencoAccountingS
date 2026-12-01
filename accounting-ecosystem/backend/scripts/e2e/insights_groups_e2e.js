// Insights Phase 4 E2E — saved groups, consolidation, eliminations, group packs.
//
// Part A WRITES, but only in SANDBOX companies: 51 + a second company whose name contains "TEST"
// (passed as the 2nd argument). It refuses anything else (Rule H1). It creates one test group
// (left DEACTIVATED at the end), manual eliminations (left CANCELLED), one withdrawn group pack,
// and gives the owner_viewer test login temporary access to the second sandbox (removed at the end).
// The group change log stays (append-only by design). No real e-mail is sent (notify: false).
//
// Part B is READ-ONLY and optional (--live-read): consolidates the real linked pair of companies
// 1 + 2 IN MEMORY (nothing saved) to prove the automatic eliminations against real Leo invoices.
// It prints only pass/fail — no figures.
//
// Usage: node scripts/e2e/insights_groups_e2e.js <backendDir|.> <secondTestCompanyId> [--live-read]
const B = process.argv[2] && process.argv[2] !== '.' ? process.argv[2] : require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const { consolidate } = require(B + '/modules/insights/services/consolidationService');

const CO = 51;
const CO2 = Number(process.argv[3]);
const LIVE_READ = process.argv.includes('--live-read');
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name, companyId = CO) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, detail) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, detail !== undefined ? '\n      ' + JSON.stringify(detail).slice(0, 400) : ''); } };
const pad = n => String(n).padStart(2, '0');
const near = (a, b) => a != null && b != null && Math.abs(a - b) < 0.01;

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null, groupId = null, addedViewerAccess = false;
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  try {
    // ── guard: sandboxes only ──
    const { rows: [c2] } = await pg.query(`SELECT id, company_name, is_active, 'insights' = ANY(modules_enabled) AS insights FROM companies WHERE id = $1`, [CO2 || 0]);
    if (!c2 || CO2 === CO || !/test/i.test(c2.company_name) || !c2.is_active || !c2.insights) {
      throw new Error('2nd argument must be an ACTIVE sandbox company with "TEST" in its name and Insights switched on (not 51)');
    }
    console.log(`  (sandboxes: ${CO} + ${CO2} "${c2.company_name}")`);

    const { data: u } = await supabase.from('users').select('id').eq('username', 'e2e_owner_viewer_51').maybeSingle();
    if (u) {
      viewerId = u.id;
      await supabase.from('users').update({ is_active: true, role: 'owner_viewer' }).eq('id', viewerId);
      await supabase.from('user_company_access').update({ is_active: true, role: 'owner_viewer' }).eq('user_id', viewerId).eq('company_id', CO);
    }
    ok(!!viewerId, 'owner_viewer test login available');
    const viewer = tok(viewerId, 'owner_viewer', false, 'E2E Owner Viewer');
    const owner = tok(36, 'business_owner', false, 'Client owner');

    const now = new Date();
    const py = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear(), pm = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
    const from = `${py}-${pad(pm)}-01`, to = `${py}-${pad(pm)}-${pad(new Date(Date.UTC(py, pm, 0)).getUTCDate())}`, month = `${py}-${pad(pm)}`;

    // ── create ──
    let r = await call(ruan, 'GET', '/api/insights/groups/candidates');
    ok(r.status === 200 && [CO, CO2].every(id => r.body.companies.some(c => c.companyId === id)), 'both sandboxes are group candidates for a super admin');
    r = await call(owner, 'POST', '/api/insights/groups', { name: 'x', parentCompanyId: CO, members: [{ companyId: CO2, ownershipPct: 60 }] });
    ok(r.status === 403, "a client's own business owner cannot create a group");
    r = await call(ruan, 'POST', '/api/insights/groups', { name: 'x', parentCompanyId: CO, members: [{ companyId: CO2, ownershipPct: 0 }] });
    ok(r.status === 400, 'ownership 0% refused');
    r = await call(ruan, 'POST', '/api/insights/groups', { name: 'E2E Test Group', parentCompanyId: CO, members: [{ companyId: CO2, ownershipPct: 60 }] });
    ok(r.status === 201 && r.body.group.members.length === 2 && r.body.group.members.find(m => m.companyId === CO).ownershipPct === 100, 'group created: parent 100%, sandbox 2 at 60%', r.body);
    groupId = r.body.group && r.body.group.id;

    // ── access ──
    r = await call(viewer, 'GET', '/api/insights/groups');
    ok(r.status === 200 && !r.body.groups.some(g => g.id === groupId), 'owner_viewer of only one member does not see the group');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}`);
    ok(r.status === 404, '…and cannot open it');
    await supabase.from('user_company_access').delete().eq('user_id', viewerId).eq('company_id', CO2);
    const { error: aErr } = await supabase.from('user_company_access').insert({ user_id: viewerId, company_id: CO2, role: 'owner_viewer', is_active: true, is_primary: false, granted_at: new Date().toISOString() });
    addedViewerAccess = !aErr;
    r = await call(viewer, 'GET', '/api/insights/groups');
    const vg = r.body.groups && r.body.groups.find(g => g.id === groupId);
    ok(vg && vg.canManage === false, 'with access to every member the owner_viewer sees the group (read-only)', aErr && aErr.message);
    r = await call(viewer, 'PUT', `/api/insights/groups/${groupId}`, { name: 'hacked' });
    ok(r.status === 403, 'owner_viewer cannot change the group');

    // ── consolidation = each company's own Leo figures ──
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    const cons = r.body;
    ok(r.status === 200 && cons.pl && cons.bs, 'consolidation builds', r.body && r.body.error);
    for (const cid of [CO, CO2]) {
      const ov = await call(tok(1, 'business_owner', true, 'Ruan', cid), 'GET', `/api/insights/overview?from=${from}&to=${to}`);
      const fk = ov.body.finance && ov.body.finance.available ? ov.body.finance.kpis : null;
      const rev = cons.pl.lines.find(l => l.key === 'operatingIncome').values[cid];
      const np = cons.pl.lines.find(l => l.key === 'netProfit').values[cid];
      ok(fk ? near(rev, fk.revenue.value) && near(np, fk.netProfit.value) : rev === 0, `company ${cid} column = its own Leo P&L (revenue, net profit)`, { rev, np, fk: fk && [fk.revenue.value, fk.netProfit.value] });
    }
    const nciExpected = Math.round(cons.pl.lines.find(l => l.key === 'netProfit').values[CO2] * 0.4 * 100) / 100;
    ok(near(cons.pl.nci, nciExpected), 'minority share = 40% of the subsidiary\'s profit', [cons.pl.nci, nciExpected]);
    // the sandboxes may carry intercompany invoices from insights_groups_ic_e2e.js — they must match on both sides
    ok(!cons.warnings.some(w => /does not match/.test(w)), 'automatic eliminations (if any) match on both sides');
    const baseElim = k => cons.pl.lines.find(l => l.key === k).elim;
    const bsBalancedStart = cons.bs.balanced;
    console.log(`  (consolidated balance sheet balances: ${bsBalancedStart})`);

    // ── manual eliminations ──
    const accts = async (cid, kind) => (await call(ruan, 'GET', `/api/insights/groups/${groupId}/accounts?companyId=${cid}&kind=${kind}`)).body.accounts || [];
    const inc51 = (await accts(CO, 'pl')).find(a => a.type === 'income');
    const exp2 = (await accts(CO2, 'pl')).find(a => a.type === 'expense');
    const bs51 = (await accts(CO, 'bs')).find(a => a.type === 'asset');
    const bs2 = (await accts(CO2, 'bs')).find(a => a.type === 'liability');
    ok(inc51 && exp2 && bs51 && bs2, 'accounts for the elimination form load per member', { inc51: !!inc51, exp2: !!exp2, bs51: !!bs51, bs2: !!bs2 });
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations`, { kind: 'pl', month, description: 'E2E fee', lines: [{ companyId: CO, accountId: inc51.id, debit: 100 }, { companyId: CO2, accountId: exp2.id, credit: 90 }] });
    ok(r.status === 400 && /does not balance/.test(r.body.error), 'unbalanced elimination refused');
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations`, { kind: 'pl', month, description: 'E2E fee', lines: [{ companyId: CO, accountId: bs51.id, debit: 100 }, { companyId: CO2, accountId: exp2.id, credit: 100 }] });
    ok(r.status === 400, 'balance-sheet account in a P&L elimination refused');
    r = await call(viewer, 'POST', `/api/insights/groups/${groupId}/eliminations`, { kind: 'pl', month, description: 'E2E fee', lines: [{ companyId: CO, accountId: inc51.id, debit: 100 }, { companyId: CO2, accountId: exp2.id, credit: 100 }] });
    ok(r.status === 403, 'owner_viewer cannot add eliminations');
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations`, { kind: 'pl', month, description: 'E2E management fee', lines: [{ companyId: CO, accountId: inc51.id, debit: 100 }, { companyId: CO2, accountId: exp2.id, credit: 100 }] });
    const plElimId = r.body.id;
    ok(r.status === 201 && plElimId, 'balanced P&L elimination saved');
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations`, { kind: 'bs', month, description: 'E2E intercompany loan', lines: [{ companyId: CO2, accountId: bs2.id, debit: 50 }, { companyId: CO, accountId: bs51.id, credit: 50 }] });
    const bsElimId = r.body.id;
    ok(r.status === 201 && bsElimId, 'balanced balance-sheet elimination saved');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    const c2x = r.body;
    const line = k => c2x.pl.lines.find(l => l.key === k);
    ok(near(line('operatingIncome').elim + line('otherIncome').elim - baseElim('operatingIncome') - baseElim('otherIncome'), -100) && near(line('netProfit').elim, baseElim('netProfit')), 'P&L elimination: income −100, net profit unchanged', [line('operatingIncome').elim, baseElim('operatingIncome'), line('netProfit').elim]);
    ok(c2x.bs.balanced === bsBalancedStart, 'balance-sheet elimination keeps the balance sheet as balanced as before');
    ok(c2x.eliminations.manual.length === 2, 'both manual eliminations applied');

    // ── DB guards ──
    const tryTx = async (sql, params, re, msg) => {
      await pg.query('BEGIN');
      try { await pg.query(sql, params); await pg.query('COMMIT'); ok(false, msg); }
      catch (e) { ok(re.test(e.message), msg, e.message); }
      await pg.query('ROLLBACK').catch(() => {});
    };
    await tryTx(`UPDATE insights_group_eliminations SET description = 'x' WHERE id = $1`, [plElimId], /cannot be changed/, 'DB: an elimination cannot be changed');
    await tryTx(`DELETE FROM insights_group_elimination_lines WHERE elimination_id = $1`, [plElimId], /cannot be changed or deleted/, 'DB: elimination lines cannot be deleted');
    await tryTx(`DELETE FROM insights_group_eliminations WHERE id = $1`, [plElimId], /cannot be deleted/, 'DB: an elimination cannot be deleted');
    await tryTx(`WITH e AS (INSERT INTO insights_group_eliminations (group_id, kind, description, date_from, created_by_name) VALUES ($1, 'pl', 'x', $2, 'e2e') RETURNING id)
                 INSERT INTO insights_group_elimination_lines (elimination_id, company_id, account_id, debit) SELECT e.id, $3, $4, 10 FROM e`,
      [groupId, `${month}-01`, CO, inc51.id], /does not balance/, 'DB: an unbalanced elimination is refused at commit');
    await tryTx(`UPDATE insights_group_changes SET detail = 'x' WHERE group_id = $1`, [groupId], /audit trail/, 'DB: the group change log cannot be changed');

    // ── cancel ──
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations/${plElimId}/cancel`, { reason: 'E2E test' });
    ok(r.status === 200, 'elimination cancelled');
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/eliminations/${plElimId}/cancel`, { reason: 'again' });
    ok(r.status === 409, 'a cancelled elimination cannot be cancelled again');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    ok(near(r.body.pl.lines.find(l => l.key === 'operatingIncome').elim, baseElim('operatingIncome')) && r.body.eliminations.manual.length === 1, 'cancelled elimination no longer applies');

    // ── ownership change ──
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}`, { members: [{ companyId: CO }, { companyId: CO2, ownershipPct: 75 }] });
    ok(r.status === 200 && r.body.group.members.find(m => m.companyId === CO2).ownershipPct === 75, 'ownership changed to 75%');
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}`, { members: [{ companyId: CO }] });
    ok(r.status === 400, 'a group cannot shrink to one company');
    r = await call(ruan, 'PUT', `/api/insights/groups/${groupId}`, { parentCompanyId: CO2 });
    ok(r.status === 400, 'the parent cannot change');

    // ── group pack ──
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs`, { title: 'E2E group pack', periodFrom: from, periodTo: to, summary: 'E2E', sectionNotes: { finance: 'E2E note' } });
    const gpId = r.body.pack && r.body.pack.id;
    ok(r.status === 201 && r.body.pack.group_id === groupId && r.body.pack.company_id === CO, 'group pack draft (company = parent, group set)', r.body);
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/packs`);
    ok(r.status === 200 && !r.body.packs.some(p => p.id === gpId), 'owner_viewer does not see the draft');
    r = await call(ruan, 'GET', '/api/insights/packs');
    ok(r.status === 200 && !r.body.packs.some(p => p.id === gpId), "the group pack is NOT in company 51's own pack list");
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gpId}/publish`, { notify: false });
    const live = await call(ruan, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    ok(r.status === 200 && r.body.pack.status === 'published' && JSON.stringify(r.body.pack.snapshot.pl.lines.map(l => l.group)) === JSON.stringify(live.body.pl.lines.map(l => l.group)),
      'published: frozen consolidation = live consolidation', r.body && r.body.error);
    await tryTx(`UPDATE insights_report_packs SET group_id = NULL WHERE id = $1`, [gpId], /another group|frozen/, 'DB: a pack cannot leave its group');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/packs/${gpId}`);
    ok(r.status === 200 && r.body.permissions.comment === true && r.body.permissions.manage === false, 'owner_viewer opens the group pack, may comment');
    r = await call(viewer, 'POST', `/api/insights/groups/${groupId}/packs/${gpId}/comments`, { body: 'E2E question' });
    ok(r.status === 201, 'owner_viewer asks a question on the group pack');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}/packs/${gpId}/pdf`);
    ok(r.status === 200 && r.type.includes('pdf'), 'group pack PDF downloads');
    r = await call(viewer, 'POST', `/api/insights/groups/${groupId}/packs/${gpId}/withdraw`, { reason: 'x' });
    ok(r.status === 403, 'owner_viewer cannot withdraw');
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/packs/${gpId}/withdraw`, { reason: 'E2E test pack' });
    ok(r.status === 200 && r.body.pack.status === 'withdrawn', 'group pack withdrawn');

    r = await call(ruan, 'GET', `/api/insights/groups/${groupId}/changes`);
    const ev = (r.body.changes || []).reduce((a, x) => { a[x.event] = (a[x.event] || 0) + 1; return a; }, {});
    ok(ev.created === 1 && ev.elimination_added === 2 && ev.elimination_cancelled === 1 && ev.ownership === 1, 'change log: created, 2 eliminations, 1 cancel, ownership', ev);

    // ── deactivate ──
    r = await call(ruan, 'POST', `/api/insights/groups/${groupId}/active`, { active: false });
    ok(r.status === 200 && r.body.changed === 1, 'group deactivated');
    r = await call(viewer, 'GET', `/api/insights/groups/${groupId}`);
    ok(r.status === 404, 'a deactivated group is hidden from readers');
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  }

  // ── Part B: read-only live check of automatic eliminations (nothing saved, no figures printed) ──
  if (LIVE_READ) {
    try {
      const { rows: names } = await pg.query('SELECT id, COALESCE(trading_name, company_name) AS name FROM companies WHERE id IN (1, 2)');
      const nm = id => (names.find(n => n.id === id) || {}).name || `Company ${id}`;
      const mem = { id: 0, name: 'in-memory', parent_company_id: 1, members: [
        { companyId: 1, name: nm(1), ownershipPct: 100, isParent: true }, { companyId: 2, name: nm(2), ownershipPct: 100, isParent: false }] };
      const t = new Date(); const toD = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
      const res = await consolidate(mem, `${t.getUTCFullYear() - 1}-01-01`, toD);
      ok(res.intercompany.linkedCustomers + res.intercompany.linkedSuppliers > 0, 'LIVE-READ: linked customers/suppliers between companies 1 and 2 found');
      ok(Array.isArray(res.intercompany.pairs), `LIVE-READ: ${res.intercompany.pairs.length} intercompany pair(s), ${res.eliminations.automaticLines} automatic GL line(s) eliminated`);
      const perCo = res.members.every(m => m.hasLedger !== undefined);
      ok(perCo && res.pl.lines.every(l => Number.isFinite(l.group)), 'LIVE-READ: consolidation completes with finite figures');
      console.log(`  (LIVE-READ: group balance sheet balances: ${res.bs.balanced}; ${res.warnings.length} warning(s) — not printed)`);
    } catch (e) { fail++; console.log('  ✘ LIVE-READ crashed:', e.message); }
  }

  // ── cleanup ──
  if (viewerId) {
    if (addedViewerAccess) await supabase.from('user_company_access').delete().eq('user_id', viewerId).eq('company_id', CO2);
    await supabase.from('user_company_access').update({ is_active: false }).eq('user_id', viewerId).eq('company_id', CO);
    await supabase.from('users').update({ is_active: false }).eq('id', viewerId);
    console.log('  (test login deactivated; its access to the 2nd sandbox removed)');
  }
  if (groupId) console.log(`  (test group ${groupId} left deactivated; eliminations cancelled/kept; change log kept)`);
  await pg.end(); srv.close();
  console.log(`\nRESULT ${pass}/${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
