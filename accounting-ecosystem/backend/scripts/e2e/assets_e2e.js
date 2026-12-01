// Assets Phase 1 E2E against test company 51 only (Rule H1). Same middleware chain as server.js.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const { todaySA } = require(B + '/shared/utils/expiry');
const app = express(); app.use(express.json());
app.use('/api/assets', authenticateToken, requireModule('assets'), auditMiddleware, require(B + '/modules/assets'));
const CO = 51, today = todaySA();
const daysAgo = n => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const inDays = n => daysAgo(-n);
const tok = (userId, role) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const left = {};
const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/assets`;
  const call = (t, method, path, body, form) => fetch(base + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + t }, body && !form ? { 'Content-Type': 'application/json' } : {}), body: form ? body : body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  try {
    const owner = tok(36, 'business_owner'), mgr = tok(37, 'store_manager'), cashier = tok(38, 'cashier');
    let r = await call(owner, 'GET', '/context');
    ok(r.status === 200 && r.body.company.id === CO && Array.isArray(r.body.employees), 'owner context + employees');
    r = await call(cashier, 'GET', '/assets');
    ok(r.status === 403, 'cashier refused (' + r.status + ')');
    r = await call(mgr, 'GET', '/assets');
    ok(r.status === 200, 'store_manager allowed');

    const emp = r.status === 200 && (await call(owner, 'GET', '/context')).body.employees[0];
    const reg = 'E2E ' + Math.floor(Math.random() * 9000 + 1000) + ' GP';
    r = await call(owner, 'POST', '/assets', { asset_type: 'vehicle', name: 'E2E Bakkie', registration_number: reg.toLowerCase(), make: 'Toyota', model: 'Hilux', model_year: 2022, fuel_type: 'diesel', meter_unit: 'km', assigned_employee_id: emp && emp.id, purchase_cost: 450000, company_id: 1 });
    ok(r.status === 201 && r.body.asset.company_id === CO && r.body.asset.registration_number === reg, 'asset created, reg upper-cased, company_id cannot be smuggled');
    const A = r.body.asset.id; left.asset = A;
    r = await call(owner, 'POST', '/assets', { asset_type: 'vehicle', name: 'Dup', registration_number: reg });
    ok(r.status === 409, 'duplicate live registration refused (' + r.status + ')');
    const { data: otherEmp } = await supabase.from('employees').select('id').neq('company_id', CO).limit(1).single();
    r = await call(owner, 'POST', '/assets', { asset_type: 'equipment', name: 'X', assigned_employee_id: otherEmp.id });
    ok(r.status === 400, 'employee of another company refused');
    const { data: otherAsset } = await supabase.from('assets').select('id').neq('company_id', CO).limit(1).maybeSingle();
    r = await call(owner, 'GET', '/assets/' + (otherAsset ? otherAsset.id : 999999));
    ok(r.status === 404, 'other company asset → 404');

    // meter history
    r = await call(owner, 'POST', `/assets/${A}/readings`, { reading_date: daysAgo(200), reading: 40000 });
    ok(r.status === 201, 'manual reading');
    r = await call(owner, 'POST', `/assets/${A}/readings`, { reading_date: daysAgo(100), reading: 39000 });
    ok(r.status === 400 && /lower than/.test(r.body.error), 'rollback reading refused');
    r = await call(owner, 'POST', `/assets/${A}/readings`, { reading_date: inDays(3), reading: 99999 });
    ok(r.status === 400, 'future reading refused');

    // fuel (full-tank chain → L/100km), readings linked
    r = await call(owner, 'POST', `/assets/${A}/fuel`, { fill_date: daysAgo(60), litres: 60, cost: 1300, meter_reading: 45000, full_tank: true, driver_employee_id: emp && emp.id });
    ok(r.status === 201, 'fuel fill 1'); const F1 = r.body.record && r.body.record.id;
    r = await call(owner, 'POST', `/assets/${A}/fuel`, { fill_date: daysAgo(40), litres: 50, cost: 1100, meter_reading: 45500, full_tank: true });
    ok(r.status === 201, 'fuel fill 2'); const F2 = r.body.record && r.body.record.id;
    const { data: linked } = await supabase.from('asset_meter_readings').select('id, source, reading').eq('asset_id', A).eq('source', 'fuel');
    ok(linked && linked.length === 2, 'fuel readings linked into meter history');
    r = await call(owner, 'PUT', `/fuel/${F2}`, { meter_reading: 45600 });
    const { data: linked2 } = await supabase.from('asset_meter_readings').select('reading').eq('asset_id', A).eq('source', 'fuel').eq('source_id', F2).single();
    ok(r.status === 200 && Number(linked2.reading) === 45600, 'editing fuel reading updates linked reading');
    r = await call(owner, 'PUT', `/fuel/${F1}`, { meter_reading: 46000 });
    ok(r.status === 400, 'edit that breaks history refused');

    // schedule + service
    r = await call(owner, 'POST', `/assets/${A}/schedules`, { name: 'Major service', interval_months: 12, interval_meter: 15000, last_service_date: daysAgo(380), last_service_meter: 30000 });
    ok(r.status === 201, 'schedule created'); const SCH = r.body.record.id;
    r = await call(owner, 'POST', `/assets/${A}/schedules`, { name: 'No interval' });
    ok(r.status === 400, 'schedule without interval refused');
    r = await call(owner, 'GET', `/assets/${A}`);
    const due1 = r.body.schedules.find(s => s.id === SCH).due;
    ok(due1.urgency === 'expired' && due1.meterLeft === -600, `service overdue by date and km (${due1.meterLeft})`);

    r = await call(owner, 'POST', `/assets/${A}/services`, { service_date: daysAgo(10), service_type: 'scheduled', schedule_id: SCH, description: 'E2E major service', meter_reading: 46200, cost: 4800, supplier_name: 'E2E Workshop' });
    ok(r.status === 201, 'service logged'); const SV = r.body.record.id;
    const { data: sch } = await supabase.from('asset_service_schedules').select('last_service_date, last_service_meter').eq('id', SCH).single();
    ok(sch.last_service_date === daysAgo(10) && Number(sch.last_service_meter) === 46200, 'schedule last service follows the log');
    r = await call(owner, 'GET', `/assets/${A}`);
    ok(r.body.schedules.find(s => s.id === SCH).due.urgency === 'ok' && r.body.asset.current_meter === 46200, 'schedule ok after service; current meter 46200');

    // renewals
    r = await call(owner, 'POST', `/assets/${A}/renewals`, { renewal_type: 'licence_disc', expiry_date: daysAgo(5), cost: 600 });
    ok(r.status === 201, 'licence disc (expired)'); const R1 = r.body.record.id;
    r = await call(owner, 'GET', '/overview');
    ok(r.status === 200 && r.body.items.some(i => i.kind === 'renewal' && i.assetId === A && i.urgency === 'expired'), 'overview flags expired licence disc');
    r = await call(owner, 'POST', `/assets/${A}/renewals`, { renewal_type: 'licence_disc', issue_date: today, expiry_date: inDays(365), cost: 650 });
    ok(r.status === 201, 'licence disc renewed');
    const { data: old } = await supabase.from('asset_renewals').select('status').eq('id', R1).single();
    ok(old.status === 'replaced', 'old disc marked replaced');
    r = await call(owner, 'GET', '/overview');
    ok(!r.body.items.some(i => i.kind === 'renewal' && i.assetId === A), 'renewed disc gone from attention list');
    ok(r.body.costs12m >= 1300 + 1100 + 4800 + 600 + 650 && r.body.topAssets.some(t => t.assetId === A), `overview costs (${r.body.costs12m}) + top assets`);

    // metrics
    r = await call(owner, 'GET', `/assets/${A}`);
    const m = r.body.metrics12;
    ok(m.litresPer100 === 8.33 || m.litresPer100 === 8.3, `L/100km from full tanks (${m.litresPer100})`);
    ok(m.distance === 6200 && m.costPerUnit > 0, `distance 6200 km, cost/km ${m.costPerUnit}`);

    // documents
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('%PDF-1.4\n% E2E licence disc\n%%EOF')], { type: 'application/pdf' }), 'disc.pdf');
    fd.append('category', 'licence_disc'); fd.append('title', 'E2E disc');
    r = await call(owner, 'POST', `/assets/${A}/documents`, fd, true);
    ok(r.status === 201, 'document uploaded'); const D = r.body.document && r.body.document.id;
    r = await call(owner, 'GET', `/documents/${D}/url`);
    const f = await fetch(r.body.url); ok(f.status === 200 && (await f.text()).includes('E2E licence disc'), 'signed URL serves original');
    const { data: bucket } = await supabase.storage.getBucket('asset-files'); ok(bucket && bucket.public === false, 'bucket asset-files private');
    const { error: trg } = await supabase.from('asset_documents').update({ storage_path: 'x' }).eq('id', D);
    ok(!!trg, 'stored file path immutable (trigger)');
    r = await call(owner, 'DELETE', `/documents/${D}`); ok(r.status === 200, 'document soft-removed');

    // delete service → linked reading removed; manual reading of fuel cannot be deleted directly
    const fuelReading = (await supabase.from('asset_meter_readings').select('id').eq('asset_id', A).eq('source', 'fuel').limit(1).single()).data;
    r = await call(owner, 'DELETE', `/readings/${fuelReading.id}`); ok(r.status === 409, 'linked reading cannot be deleted directly');
    r = await call(owner, 'DELETE', `/services/${SV}`);
    const { data: svR } = await supabase.from('asset_meter_readings').select('id').eq('source', 'service').eq('source_id', SV);
    ok(r.status === 200 && svR.length === 0, 'deleting service removes its reading');

    // dispose
    r = await call(owner, 'PUT', `/assets/${A}`, { status: 'sold' });
    ok(r.status === 400, 'sold without date refused');
    r = await call(owner, 'PUT', `/assets/${A}`, { status: 'sold', disposed_date: today, disposal_amount: 300000 });
    ok(r.status === 200, 'asset sold');
    r = await call(owner, 'GET', '/assets');
    ok(!r.body.assets.some(a => a.id === A), 'sold asset hidden from "in use" list');
    r = await call(owner, 'POST', '/assets', { asset_type: 'vehicle', name: 'E2E new owner of reg', registration_number: reg });
    ok(r.status === 201, 'registration reusable after sale'); left.asset2 = r.body.asset && r.body.asset.id;

    const { count } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('module', 'assets').eq('company_id', CO);
    ok(count > 0, `audit rows (${count})`);
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally { console.log(`\nRESULT ${pass}/${pass + fail}`); console.log('LEFT IN CO 51:', JSON.stringify(left)); srv.close(); process.exit(fail ? 1 : 0); }
})();
