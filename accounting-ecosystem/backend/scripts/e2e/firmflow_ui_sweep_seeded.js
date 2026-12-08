// Seed fictional data in sandbox company 51, run the UI sweep, then remove everything again.
// Seeds: an individual (taxpayer profile + ITR12 with income/vehicle/calculation) and a company
// (company tax return with items/adjustment/calculation/review pack, secretarial profile, director,
// shareholder, annual return, change case + checklist, resolution, meeting + attendee, decision,
// statutory obligation + schedule, evidence checklist, integrity run, tax dispute) so row actions are swept.
// Usage: node scripts/e2e/firmflow_ui_sweep_seeded.js [pagesCsv]   (from backend/; default = all pages)
//        node scripts/e2e/firmflow_ui_sweep_seeded.js --cleanup 76,77   (only remove leftover SWEEP-* clients)
// Cleanup walks the FK graph down from each seeded client (Postgres, one transaction) and refuses to
// delete any row outside company 51.
const path = require('path'), { spawnSync } = require('child_process');
const fs = require('fs');
const B = path.join(__dirname, '..', '..');
const PAGES = process.argv[2] || fs.readdirSync(path.join(B, 'frontend-practice')).filter(f => f.endsWith('.html')).join(',');
const { createRequire } = require('module');
const req = createRequire(path.join(B, 'server.js'));
process.chdir(B);
req('dotenv').config({ path: path.join(B, '.env') });
const express = req('express'), jwt = req('jsonwebtoken');
const { Client } = req('pg');
const { authenticateToken } = req(path.join(B, 'middleware/auth'));
const { supabase } = req(path.join(B, 'config/database'));
const CO = 51, TAG = 'SWEEP-' + Date.now().toString(36);
const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, req(path.join(B, 'modules/practice')));
const T = jwt.sign({ userId: 1, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '90m' });
// fictional SA ID with valid Luhn
function luhnId(base12) { let sum = 0; for (let i = 0; i < 12; i++) { let d = +base12[i]; if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; } return base12 + ((10 - (sum % 10)) % 10); }
const clients = [];
// integrity runs created since this moment are removed; --cleanup takes an optional ISO time as 4th arg
const startedAt = process.argv[2] === '--cleanup' ? (process.argv[4] || new Date(Date.now() - 86400000).toISOString()) : new Date().toISOString();
const steps = [];

// ---- FK-graph cleanup -------------------------------------------------------------
async function fkCleanup(clientIds) {
  const url = process.env.SUPABASE_DB_URL;
  if (!url || !/supabase\.(co|com)/.test(url)) throw new Error('SUPABASE_DB_URL missing - cannot clean up');
  const db = new Client({ connectionString: url, ssl: { rejectUnauthorized: false }, statement_timeout: 120000 });
  await db.connect();
  try {
    const fk = (await db.query(`
      select kcu.table_name child, kcu.column_name col, ccu.table_name parent, ccu.column_name pcol, rc.delete_rule
      from information_schema.referential_constraints rc
      join information_schema.key_column_usage kcu on kcu.constraint_name = rc.constraint_name and kcu.constraint_schema = rc.constraint_schema
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = rc.constraint_name and ccu.constraint_schema = rc.constraint_schema
      where rc.constraint_schema = 'public'`)).rows;
    // soft links: many practice tables use plain integer ids with no FK (migration comment
    // "-- plain integer, no FK - <table>"); read those from the migrations so cleanup still finds the rows
    const migDir = path.join(B, 'config', 'migrations');
    for (const mf of fs.readdirSync(migDir).filter(x => x.endsWith('.sql'))) {
      let cur = null;
      for (const l of fs.readFileSync(path.join(migDir, mf), 'utf8').split('\n')) {
        const m = l.match(/create table (?:if not exists )?(?:public\.)?(practice_\w+)/i); if (m) cur = m[1];
        const s = l.match(/^\s*(\w+_id)\s+(?:INTEGER|BIGINT|INT)\b.*no FK\W+(practice_\w+)/i);
        if (s && cur) fk.push({ child: cur, col: s[1], parent: s[2], pcol: 'id', delete_rule: 'SOFT' });
      }
    }
    // individual-tax child tables carry tax_return_id / review_pack_id without FK or comment
    for (const c of ['practice_individual_tax_income_entries', 'practice_individual_tax_deduction_entries', 'practice_individual_tax_items', 'practice_individual_tax_events', 'practice_individual_tax_calculations', 'practice_individual_tax_calculation_events', 'practice_individual_tax_review_packs', 'practice_individual_tax_review_pack_events'])
      fk.push({ child: c, col: 'tax_return_id', parent: 'practice_individual_tax_returns', pcol: 'id', delete_rule: 'SOFT' });
    fk.push({ child: 'practice_individual_tax_review_pack_events', col: 'review_pack_id', parent: 'practice_individual_tax_review_packs', pcol: 'id', delete_rule: 'SOFT' });
    const hasCompany = new Set((await db.query(`select table_name from information_schema.columns where table_schema='public' and column_name='company_id'`)).rows.map(r => r.table_name));
    const counts = {};
    await db.query('BEGIN');
    const del = async (table, col, ids, depth, rule) => {
      if (!ids.length) return;
      if (depth > 12) throw new Error('FK recursion too deep at ' + table);
      if (!/^practice_/.test(table)) { if (rule === 'NO ACTION' || rule === 'SOFT') throw new Error('refusing to delete from non-practice table ' + table + ' (via ' + col + ')'); return; }
      const rows = (await db.query(`select id${hasCompany.has(table) ? ', company_id' : ''} from ${table} where ${col} = any($1)`, [ids])).rows;
      if (!rows.length) return;
      const bad = rows.filter(r => hasCompany.has(table) && r.company_id !== null && Number(r.company_id) !== CO);
      if (bad.length) throw new Error(`refusing: ${table} rows ${bad.map(r => r.id).join(',')} are not in company ${CO}`);
      const rowIds = rows.map(r => r.id);
      for (const f of fk.filter(x => x.parent === table && x.pcol === 'id' && x.child !== table))
        await del(f.child, f.col, rowIds, depth + 1, f.delete_rule);
      for (const f of fk.filter(x => x.parent === table && x.pcol === 'id' && x.child === table))
        await db.query(`update ${table} set ${f.col} = null where ${f.col} = any($1)`, [rowIds]);
      const r = await db.query(`delete from ${table} where id = any($1)`, [rowIds]);
      counts[table] = (counts[table] || 0) + r.rowCount;
    };
    // integrity runs are company-level: remove the ones this script started (co 51 only)
    const runIds = (await db.query(`select id from practice_secretarial_integrity_runs where company_id = $1 and scan_started_at >= $2`, [CO, startedAt])).rows.map(r => r.id);
    await del('practice_secretarial_integrity_runs', 'id', runIds, 0, 'NO ACTION');
    const ev = await db.query(`delete from practice_secretarial_integrity_events where company_id = $1 and client_id is null and created_at >= $2`, [CO, startedAt]);
    if (ev.rowCount) counts.practice_secretarial_integrity_events_run = ev.rowCount;
    const own = (await db.query(`select id from practice_clients where id = any($1) and company_id = $2 and name like $3`, [clientIds, CO, 'SWEEP-%'])).rows.map(r => r.id);
    await del('practice_clients', 'id', own, 0, 'NO ACTION');
    await db.query('COMMIT');
    return counts;
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; }
  finally { await db.end(); }
}

// --cleanup <id,id>: only remove earlier seeded clients (e.g. after a DB outage interrupted cleanup)
if (process.argv[2] === '--cleanup') {
  const ids = String(process.argv[3] || '').split(',').map(Number).filter(Boolean);
  fkCleanup(ids).then(c => { console.log('cleanup deleted:', JSON.stringify(c)); process.exit(0); }, e => { console.error('CLEANUP FAILED:', e.message); process.exit(3); });
} else (async () => {
  const srv = app.listen(4562); const root = 'http://localhost:4562';
  const call = async (m, p, b) => { const r = await fetch(root + '/api/practice' + p, { method: m, headers: { Authorization: 'Bearer ' + T, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
  // step(): call + record; required steps throw, optional ones only report
  const step = async (label, m, p, b, pick, required) => {
    const r = await call(m, p, b);
    const ok = r.status >= 200 && r.status < 300;
    steps.push((ok ? 'ok  ' : 'FAIL') + ' ' + r.status + ' ' + label + (ok ? '' : ' ' + JSON.stringify(r.body).slice(0, 160)));
    if (!ok && required) throw new Error(label + ' failed ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    return ok && pick ? pick(r.body) : (ok ? r.body : null);
  };
  const newClient = async (name, extra) => {
    const { data, error } = await supabase.from('practice_clients').insert(Object.assign({ company_id: CO, name: TAG + ' ' + name, email: 'sweep@example.invalid', is_active: true }, extra || {})).select('id').single();
    if (error) throw new Error(error.message); clients.push(data.id); return data.id;
  };
  let code = 1;
  try {
    // ---- individual: ITR12 ----
    const ind = await newClient('Fictional Taxpayer');
    const ip = await step('individual profile', 'POST', '/taxpayer-profiles', { client_id: ind, taxpayer_type: 'individual', id_number: luhnId('850505580008'), profile_name: TAG + ' profile' }, b => b.taxpayer_profile.id, true);
    const rid = await step('ITR12 return', 'POST', '/individual-tax', { client_id: ind, taxpayer_profile_id: ip, tax_year: 2026, return_name: TAG + ' ITR12 2026' }, b => b.tax_return.id, true);
    await step('ITR12 salary', 'POST', `/individual-tax/${rid}/income`, { income_type: 'salary', gross_amount: 400000, tax_withheld: 60000 });
    await step('ITR12 travel allowance', 'POST', `/individual-tax/${rid}/income`, { income_type: 'travel_allowance', gross_amount: 60000 });
    await step('ITR12 medical', 'POST', `/individual-tax/${rid}/deductions`, { deduction_type: 'medical', amount: 3000 });
    await step('ITR12 tax inputs', 'PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1985-05-05', medical_months: 12, vehicles: [{ method: 'deemed', vehicle_value: 300000, total_km: 30000, business_km: 12000 }] });
    await step('ITR12 calculation', 'POST', `/individual-tax/${rid}/calculations/run-draft`, {});

    // ---- company: company tax ----
    const co = await newClient('Fictional Trading (Pty) Ltd');
    const cp = await step('company profile', 'POST', '/taxpayer-profiles', { client_id: co, taxpayer_type: 'company', profile_name: TAG + ' company profile' }, b => b.taxpayer_profile.id, true);
    const ct = await step('company tax return', 'POST', '/company-tax', { client_id: co, taxpayer_profile_id: cp, tax_year: 2026, return_name: TAG + ' ITR14 2026', financial_year_start: '2025-03-01', financial_year_end: '2026-02-28' }, b => b.company_tax_return.id, true);
    await step('CT default items', 'POST', `/company-tax/${ct}/generate-default-items`, {});
    await step('CT custom item', 'POST', `/company-tax/${ct}/items`, { item_type: 'custom', item_name: 'Fictional supporting schedule' });
    await step('CT adjustment', 'POST', `/company-tax/${ct}/adjustments`, { adjustment_type: 'add_back', description: 'Fictional entertainment add-back', amount: 12000 });
    await step('CT readiness', 'POST', `/company-tax/${ct}/recalculate-readiness`, {});
    await step('CT calculation', 'POST', `/company-tax/${ct}/calculations/run-draft`, { accounting_profit: 500000, taxable_income_before_adjustments: 500000 });
    await step('CT review pack', 'POST', `/company-tax/${ct}/review-packs/generate`, {});

    // ---- company: secretarial ----
    await step('secretarial profile', 'PUT', `/secretarial/${co}/profile`, { company_type: 'pty_ltd', company_status: 'active', registration_number: '2020/000000/07', financial_year_end: '02-28' });
    await step('director', 'POST', `/secretarial/${co}/directors`, { director_name: 'Fictional Director', id_or_passport_number: luhnId('800101580008'), role: 'director', appointment_date: '2020-01-01' });
    await step('shareholder', 'POST', `/secretarial/${co}/shareholders`, { shareholder_name: 'Fictional Shareholder', shareholder_type: 'individual', shares: 100, percentage: 100, issue_date: '2020-01-01' });
    await step('annual return', 'POST', `/secretarial/${co}/annual-returns`, { return_year: 2026, due_date: '2026-12-31' });
    await step('timeline note', 'POST', `/secretarial/${co}/timeline/note`, { notes: 'Fictional sweep note' });
    const cc = await step('change case', 'POST', '/secretarial-workflows', { client_id: co, change_type: 'director_appointment', change_title: TAG + ' appoint fictional director', requested_date: '2026-11-01' }, b => b.case.id);
    if (cc) await step('change checklist', 'POST', `/secretarial-workflows/${cc}/generate-checklist`, {});
    const res = await step('resolution', 'POST', '/secretarial-governance/resolutions', { client_id: co, change_case_id: cc || undefined, resolution_type: 'directors_resolution', resolution_title: TAG + ' fictional resolution', resolution_date: '2026-11-02' }, b => b.resolution.id);
    const mt = await step('meeting', 'POST', '/secretarial-governance/meetings', { client_id: co, meeting_type: 'directors_meeting', meeting_title: TAG + ' fictional meeting', meeting_date: '2026-11-03' }, b => b.meeting.id);
    if (mt) await step('attendee', 'POST', `/secretarial-governance/meetings/${mt}/attendees`, { attendee_name: 'Fictional Director', attendee_role: 'chairperson', attendee_type: 'director', attendance_status: 'present' });
    await step('decision', 'POST', '/secretarial-governance/decisions', { client_id: co, meeting_id: mt || undefined, resolution_id: res || undefined, decision_type: 'approval', decision_title: TAG + ' fictional decision', decision_date: '2026-11-03' });
    const ob = await step('obligation', 'POST', '/secretarial-calendar/obligations', { client_id: co, obligation_type: 'annual_return', title: TAG + ' annual return', frequency: 'annual', due_rule: { anchor: 'registration_date' } }, b => b.obligation.id);
    if (ob) await step('obligation schedule', 'POST', `/secretarial-calendar/obligations/${ob}/generate-schedule`, {});
    if (cc) await step('evidence checklist', 'POST', '/secretarial-evidence/checklists/generate', { client_id: co, source_type: 'change_case', source_id: cc });
    await step('integrity run', 'POST', '/secretarial-integrity/run', { run_type: 'manual' });
    await step('tax dispute', 'POST', '/tax-disputes', { client_id: co, source_type: 'manual', case_type: 'objection', title: TAG + ' fictional objection', tax_type: 'itr14', tax_year: 2026, priority: 'medium' });

    console.log('seed steps:\n  ' + steps.join('\n  '));
    console.log('seeded clients', clients.join(','));
    const sw = spawnSync(process.execPath, [path.join(__dirname, 'firmflow_ui_sweep.js'), PAGES], { env: Object.assign({}, process.env, { SWEEP_CLIENT_ID: String(co) }), encoding: 'utf8', timeout: 3600000 });
    console.log((sw.stdout || '').split('\n').filter(l => /^[✔✗]/.test(l)).join('\n'));
    if (sw.stderr) console.log(sw.stderr.split('\n').filter(l => /FATAL/.test(l)).join('\n'));
    code = steps.some(s => s.startsWith('FAIL')) ? 2 : 0;
  } catch (e) { console.error('seed failed:', e.message); console.log('seed steps:\n  ' + steps.join('\n  ')); }
  finally {
    try {
      const counts = await fkCleanup(clients);
      console.log('cleanup deleted:', JSON.stringify(counts));
    } catch (e) { console.error('CLEANUP FAILED:', e.message, '- seeded client ids', clients.join(',')); code = 3; }
    const { count } = await supabase.from('practice_clients').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', 'SWEEP-%');
    console.log('cleanup: SWEEP clients left in co ' + CO + ':', count);
    srv.close(); process.exit(code);
  }
})();
