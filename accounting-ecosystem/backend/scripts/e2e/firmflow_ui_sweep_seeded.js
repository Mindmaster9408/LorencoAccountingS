// Seed fictional tax data in sandbox company 51, run the sweep on the tax pages, then remove everything.
// Usage: node scripts/e2e/firmflow_ui_sweep_seeded.js [pagesCsv]   (from backend/; default = all pages)
const path = require('path'), { spawnSync } = require('child_process');
const fs = require('fs');
const B = path.join(__dirname, '..', '..');
const PAGES = process.argv[2] || fs.readdirSync(path.join(B, 'frontend-practice')).filter(f => f.endsWith('.html')).join(',');
const { createRequire } = require('module');
const req = createRequire(path.join(B, 'server.js'));
process.chdir(B);
req('dotenv').config({ path: path.join(B, '.env') });
const express = req('express'), jwt = req('jsonwebtoken');
const { authenticateToken } = req(path.join(B, 'middleware/auth'));
const { supabase } = req(path.join(B, 'config/database'));
const CO = 51, TAG = 'SWEEP-' + Date.now().toString(36);
const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, req(path.join(B, 'modules/practice')));
const T = jwt.sign({ userId: 1, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '30m' });
// fictional SA ID with valid Luhn: 850505 5800 08x
function luhnId(base12) { let sum = 0; for (let i = 0; i < 12; i++) { let d = +base12[i]; if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; } return base12 + ((10 - (sum % 10)) % 10); }
const created = { client: null, profile: null, returns: [] };
(async () => {
  const srv = app.listen(4562); const root = 'http://localhost:4562';
  const call = async (m, p, b) => { const r = await fetch(root + '/api/practice' + p, { method: m, headers: { Authorization: 'Bearer ' + T, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, body: j }; };
  let code = 1;
  try {
    const { data: cl, error } = await supabase.from('practice_clients').insert({ company_id: CO, name: TAG + ' Fictional Taxpayer', email: 'sweep@example.invalid', is_active: true }).select('id').single();
    if (error) throw new Error(error.message); created.client = cl.id;
    let r = await call('POST', '/taxpayer-profiles', { client_id: cl.id, taxpayer_type: 'individual', id_number: luhnId('850505580008'), profile_name: TAG + ' profile' });
    created.profile = r.body && r.body.taxpayer_profile && r.body.taxpayer_profile.id;
    if (!created.profile) throw new Error('profile not created ' + JSON.stringify(r.body).slice(0, 200));
    r = await call('POST', '/individual-tax', { client_id: cl.id, taxpayer_profile_id: created.profile, tax_year: 2026, return_name: TAG + ' ITR12 2026' });
    const rid = r.body && r.body.tax_return && r.body.tax_return.id;
    if (!rid) throw new Error('return not created ' + JSON.stringify(r.body).slice(0, 200));
    created.returns.push(rid);
    await call('POST', `/individual-tax/${rid}/income`, { income_type: 'salary', gross_amount: 400000, tax_withheld: 60000 });
    await call('POST', `/individual-tax/${rid}/income`, { income_type: 'travel_allowance', gross_amount: 60000 });
    await call('POST', `/individual-tax/${rid}/deductions`, { deduction_type: 'medical', amount: 3000 });
    await call('PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1985-05-05', medical_months: 12, vehicles: [{ method: 'deemed', vehicle_value: 300000, total_km: 30000, business_km: 12000 }] });
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {});
    console.log('seeded client', cl.id, 'profile', created.profile, 'return', rid, 'calc', r.status);
    const res = spawnSync(process.execPath, [path.join(__dirname, 'firmflow_ui_sweep.js'), PAGES], { env: Object.assign({}, process.env, { SWEEP_CLIENT_ID: String(cl.id) }), encoding: 'utf8', timeout: 3600000 });
    console.log((res.stdout || '').split('\n').filter(l => /^[✔✗]/.test(l)).join('\n'));
    if (res.stderr) console.log(res.stderr.split('\n').filter(l => /FATAL/.test(l)).join('\n'));
    code = 0;
  } catch (e) { console.error('seed failed:', e.message); }
  finally {
    const ids = created.returns;
    if (ids.length) {
      const { data: packs } = await supabase.from('practice_individual_tax_review_packs').select('id').in('tax_return_id', ids);
      const packIds = (packs || []).map(p => p.id);
      if (packIds.length) await supabase.from('practice_individual_tax_review_pack_events').delete().in('review_pack_id', packIds);
      await supabase.from('practice_individual_tax_review_packs').delete().in('tax_return_id', ids);
      await supabase.from('practice_individual_tax_calculation_events').delete().in('tax_return_id', ids);
      await supabase.from('practice_individual_tax_calculations').delete().in('tax_return_id', ids);
      for (const t of ['practice_individual_tax_income_entries', 'practice_individual_tax_deduction_entries', 'practice_individual_tax_items', 'practice_individual_tax_events'])
        await supabase.from(t).delete().in('tax_return_id', ids);
      await supabase.from('practice_individual_tax_returns').delete().in('id', ids).eq('company_id', CO);
    }
    if (created.profile) await supabase.from('practice_taxpayer_profiles').delete().eq('id', created.profile).eq('company_id', CO);
    if (created.client) await supabase.from('practice_entity_lifecycle_events').delete().eq('client_id', created.client).eq('company_id', CO);
    if (created.client) await supabase.from('practice_entity_lifecycle_profiles').delete().eq('client_id', created.client).eq('company_id', CO);
    if (created.client) await supabase.from('practice_clients').delete().eq('id', created.client).eq('company_id', CO);
    const { count: c1 } = await supabase.from('practice_clients').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%');
    const { count: c2 } = await supabase.from('practice_individual_tax_returns').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('return_name', TAG + '%');
    console.log('cleanup: clients left', c1, 'returns left', c2);
    srv.close(); process.exit(code);
  }
})();
