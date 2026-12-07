'use strict';
// E2E — Firmflow individual tax returns (2026-12-07), sandbox company 51 only (61 = other company).
// Create a return → income / deductions → tax inputs → run the calculation through the
// real routes and check it against a hand-worked SARS case; unsupported year refused;
// cross-company blocked; cancelled return locked. Everything it creates (fictional
// client "E2E-ITR", profile, returns and their rows) is deleted at the end.
// Run: node scripts/e2e/firmflow_individual_tax_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51, OTHER = 61;
const TAG = 'E2E-ITR';
const app = express(); app.use(express.json());
app.use('/api/practice', authenticateToken, require(B + '/modules/practice'));
const sign = co => jwt.sign({ userId: 1, companyId: co, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
const T51 = sign(CO), T61 = sign(OTHER);
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : ''); } };
const created = { client: null, profile: null, returns: [] };

// Fictional SA ID number, born 1955-06-01, with a valid check digit
function withLuhn(twelve) {
  let sum = 0;
  for (let i = 0; i < 12; i++) { let d = Number(twelve[11 - i]); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } sum += d; }
  return twelve + String((10 - (sum % 10)) % 10);
}
const FICTIONAL_ID = withLuhn('550601580008');

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, path, body, token = T51) => fetch(root + '/api/practice' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  try {
    console.log('0. setup — fictional client + taxpayer profile');
    const { data: cl, error: clErr } = await supabase.from('practice_clients').insert({ company_id: CO, name: TAG + ' J Tester', email: 'itr-e2e@example.invalid', is_active: true }).select('id').single();
    if (clErr) throw clErr;
    created.client = cl.id;
    let r = await call('POST', '/taxpayer-profiles', { client_id: cl.id, taxpayer_type: 'individual', id_number: FICTIONAL_ID, profile_name: TAG + ' profile' });
    created.profile = (r.body.taxpayer_profile || r.body.profile || r.body).id;
    ok(r.status === 201 && created.profile, 'taxpayer profile created', r.body);

    console.log('A. create return (New Return)');
    r = await call('POST', '/individual-tax', { client_id: cl.id, taxpayer_profile_id: created.profile, tax_year: 2026, return_name: TAG + ' ITR12 2026' });
    const rid = (r.body.tax_return || r.body).id; if (rid) created.returns.push(rid);
    ok(r.status === 201 && rid, 'return created', r.body);
    r = await call('GET', '/individual-tax?client_id=' + cl.id);
    ok(r.status === 200 && (r.body.individual_tax_returns || []).some(x => x.id === rid), 'return shows in the list', r.body);

    console.log('B. income + deductions');
    r = await call('POST', `/individual-tax/${rid}/income`, { income_type: 'pension', gross_amount: 200000, tax_withheld: 15000, description: 'Fictional pension fund' });
    ok(r.status === 201, 'pension R200 000, PAYE R15 000', r.body);
    r = await call('POST', `/individual-tax/${rid}/income`, { income_type: 'interest', gross_amount: 50000 });
    ok(r.status === 201, 'interest R50 000', r.body);
    r = await call('POST', `/individual-tax/${rid}/deductions`, { deduction_type: 'medical', amount: 5000, description: 'Out-of-pocket' });
    ok(r.status === 201, 'out-of-pocket medical R5 000', r.body);

    console.log('C. tax inputs');
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { medical_months: 13 });
    ok(r.status === 400 && /0 to 12/.test(r.body.error), '13 medical months refused', r.body);
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { medical_scheme_fees: 60000, medical_months: 12, medical_dependants: 1 });
    ok(r.status === 200 && r.body.tax_inputs.medical_scheme_fees === 60000 && r.body.tax_inputs.date_of_birth === null, 'inputs saved (no date of birth → from ID)', r.body);
    r = await call('GET', `/individual-tax/${rid}/tax-inputs`);
    ok(r.status === 200 && r.body.tax_inputs.medical_months === 12 && r.body.tax_inputs.medical_dependants === 1, 'inputs read back from the server', r.body);

    console.log('D. calculation (hand-worked: age 70 from ID, 2026 tables)');
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {});
    const c = r.body.calculation || {};
    ok(r.status === 201, 'calculation run', r.body);
    const n = v => (v == null ? null : Number(v));
    ok(n(c.taxable_after_deductions) === 215500, 'taxable income R215 500 (interest exemption R34 500 at 65+)', c.taxable_after_deductions);
    ok(n(c.normal_tax_before_rebates) === 38790, 'normal tax R38 790', c.normal_tax_before_rebates);
    ok(n(c.primary_rebate) === 17235 && n(c.secondary_rebate) === 9444 && n(c.tertiary_rebate) === 0, 'primary + secondary rebate (age from ID number)', [c.primary_rebate, c.secondary_rebate, c.tertiary_rebate]);
    ok(n(c.medical_tax_credit) === 8736 && n(c.additional_medical_credit) === 3375, 'medical credits R8 736 + R3 375 (limited to tax left)', [c.medical_tax_credit, c.additional_medical_credit]);
    ok(n(c.tax_after_rebates) === 0 && n(c.paye_withheld) === 15000 && n(c.estimated_refund) === 15000 && n(c.estimated_tax_payable) === 0, 'liability nil → refund R15 000', [c.tax_after_rebates, c.estimated_refund]);
    ok(c.tax_table_version === '[JS] 2026-v2', 'tax table version recorded', c.tax_table_version);
    ok(Array.isArray(c.calculation_lines) && c.calculation_lines.some(l => /secondary rebate/i.test(l.label)), 'calculation lines explain the steps');
    ok(!(c.warning_flags || []).includes('AGE_UNKNOWN_PRIMARY_REBATE_ONLY'), 'no age warning');

    console.log('E. date of birth captured overrides the ID number');
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1980-01-01', medical_scheme_fees: 60000, medical_months: 12, medical_dependants: 1 });
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {});
    ok(r.status === 201 && Number(r.body.calculation.secondary_rebate) === 0 && r.body.calculation.calculation_version === 2, 'age 46 → no secondary rebate, version 2', r.body.calculation);

    console.log('E2. travel allowance + logbook (phase 2)');
    r = await call('POST', `/individual-tax/${rid}/income`, { income_type: 'travel_allowance', gross_amount: 120000, description: 'IRP5 3701' });
    ok(r.status === 201, 'travel allowance R120 000 captured', r.body);
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1980-01-01', travel: { method: 'deemed', total_km: 100, business_km: 200 } });
    ok(r.status === 400 && /cannot be more/.test(r.body.error), 'business km above total km refused', r.body);
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1980-01-01',
      vehicles: [{ label: 'E2E bakkie', method: 'deemed', vehicle_value: 350000, total_km: 40000, business_km: 16000, fuel_borne: true, maintenance_borne: true }] });
    ok(r.status === 200 && r.body.tax_inputs.vehicles && r.body.tax_inputs.vehicles[0].business_km === 16000, 'logbook saved on the server', r.body);
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {});
    const tl = ((r.body.calculation || {}).calculation_lines || []).find(l => /travel deduction/i.test(l.label));
    ok(r.status === 201 && tl && Number(tl.amount) === -86557.2, 'travel deduction R86 557.20 from the 2026 SARS cost scale', tl);
    ok(Number(r.body.calculation.deduction_total) === 86557.2, 'deduction total includes the travel deduction', r.body.calculation && r.body.calculation.deduction_total);

    console.log('E3. second vehicle + simplified rate');
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { date_of_birth: '1980-01-01', vehicles: [
      { label: 'E2E bakkie', method: 'deemed', vehicle_value: 350000, total_km: 40000, business_km: 16000 },
      { label: 'E2E sedan', method: 'actual', total_km: 10000, business_km: 5000, actual_costs: { fuel: 20000 } }] });
    ok(r.status === 200 && r.body.tax_inputs.vehicles.length === 2, 'two vehicles saved', r.body);
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {});
    const tl2 = ((r.body.calculation || {}).calculation_lines || []).find(l => /travel deduction/i.test(l.label));
    ok(r.status === 201 && tl2 && Number(tl2.amount) === -96557.2 && /E2E sedan/.test(tl2.note), 'both vehicles counted: R86 557.20 + R10 000', tl2);

    r = await call('POST', '/individual-tax', { client_id: cl.id, taxpayer_profile_id: created.profile, tax_year: 2027, return_name: TAG + ' ITR12 2027' });
    const rid27 = (r.body.tax_return || r.body).id; if (rid27) created.returns.push(rid27);
    await call('POST', `/individual-tax/${rid27}/income`, { income_type: 'salary', gross_amount: 300000 });
    r = await call('POST', `/individual-tax/${rid27}/income`, { income_type: 'reimbursive_travel', gross_amount: 30000 });
    ok(r.status === 201, 'reimbursive travel R30 000 captured', r.body);
    r = await call('PUT', `/individual-tax/${rid27}/tax-inputs`, { reimbursive: { business_km: 5000, simplified: true } });
    ok(r.status === 200 && r.body.tax_inputs.reimbursive.simplified === true, 'simplified rate elected', r.body);
    r = await call('POST', `/individual-tax/${rid27}/calculations/run-draft`, {});
    const tl3 = ((r.body.calculation || {}).calculation_lines || []).find(l => /simplified rate/i.test(l.label));
    ok(r.status === 201 && tl3 && Number(tl3.amount) === -24750 && Number(r.body.calculation.taxable_after_deductions) === 305250,
      '2027: 5 000 km × 495c = R24 750, taxable income R305 250', tl3);

    console.log('F. unsupported year refused (no silent fallback)');
    r = await call('POST', '/individual-tax', { client_id: cl.id, taxpayer_profile_id: created.profile, tax_year: 2028, return_name: TAG + ' ITR12 2028' });
    const rid28 = (r.body.tax_return || r.body).id; if (rid28) created.returns.push(rid28);
    r = await call('POST', `/individual-tax/${rid28}/calculations/run-draft`, {});
    ok(r.status === 422 && r.body.code === 'TAX_YEAR_UNSUPPORTED' && /2028/.test(r.body.error), '2028 → 422 with a clear message', r.body);

    console.log('G. other company + cancelled return');
    r = await call('GET', `/individual-tax/${rid}/tax-inputs`, null, T61);
    ok(r.status === 404, 'company 61 cannot read the inputs', r.body);
    r = await call('PUT', `/individual-tax/${rid}/tax-inputs`, { medical_months: 1 }, T61);
    ok(r.status === 404, 'company 61 cannot change the inputs', r.body);
    r = await call('POST', `/individual-tax/${rid}/calculations/run-draft`, {}, T61);
    ok(r.status === 404, 'company 61 cannot run the calculation', r.body);
    r = await call('DELETE', `/individual-tax/${rid28}`);
    r = await call('PUT', `/individual-tax/${rid28}/tax-inputs`, { medical_months: 1 });
    ok(r.status === 400, 'cancelled return: inputs locked', r.body);

    console.log('G2. review pack from the new calculation');
    r = await call('POST', `/individual-tax/${rid}/review-packs/generate`, {});
    const pk = (r.body.review_pack || r.body.pack || r.body).id;
    ok((r.status === 201 || r.status === 200) && pk, 'review pack generated', r.body);
    if (pk) { r = await fetch(root + '/api/practice/individual-tax/review-packs/' + pk + '/report-html', { headers: { Authorization: 'Bearer ' + T51 } }); const html = await r.text(); ok(r.status === 200 && /refund|Refund/.test(html), 'review pack report renders', html.slice(0, 200)); }

    console.log('H. audit trail');
    const { data: ev } = await supabase.from('practice_individual_tax_events').select('event_type, metadata').eq('tax_return_id', rid).eq('event_type', 'individual_tax_inputs_updated');
    ok((ev || []).length >= 3 && ev.some(e => e.metadata && e.metadata.previous && e.metadata.previous.medical_months === 12), 'inputs changes logged with previous values', ev);
  } catch (e) {
    fail++; console.error('  ✘ crashed:', e.message);
  } finally {
    console.log('cleanup');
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
    if (created.client) await supabase.from('practice_clients').delete().eq('id', created.client).eq('company_id', CO);
    const { count } = await supabase.from('practice_individual_tax_returns').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('return_name', TAG + '%');
    ok(count === 0, 'nothing left behind', count);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
