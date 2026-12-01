// Assets Phase 2 E2E — test company 51 ONLY (Rule H1). Same middleware chain as server.js.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL; // Leo pool → same Supabase Postgres as on Render
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const J = require(B + '/modules/accounting/services/journalService');
const dep = require(B + '/modules/assets/services/depreciationRunner');
const app = express(); app.use(express.json());
app.use('/api/assets', authenticateToken, requireModule('assets'), auditMiddleware, require(B + '/modules/assets'));
const CO = 51;
const tok = (userId, role) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const left = { journals: [] };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/assets`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + t }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const owner = tok(36, 'business_owner'), mgr = tok(37, 'store_manager');
  let carId = null;
  try {
    // ── setup: test clearing account in 51 ───────────────────────────────────
    let { data: clearing } = await supabase.from('accounts').select('id').eq('company_id', CO).eq('code', '9990').maybeSingle();
    if (!clearing) {
      ({ data: clearing } = await supabase.from('accounts').insert({ company_id: CO, code: '9990', name: 'E2E Asset Disposal Clearing', type: 'asset', sub_type: 'current_asset', reporting_group: 'other_current_assets', is_postable: true, description: 'Test account for Assets Phase 2 E2E' }).select('id').single());
    }
    left.clearingAccount = clearing.id;
    const { data: emp } = await supabase.from('employees').select('id').eq('company_id', CO).eq('is_active', true).limit(1).single();

    // ── role guard + settings ────────────────────────────────────────────────
    let r = await call(mgr, 'POST', '/assets', { asset_type: 'vehicle', name: 'X', purchase_cost: 1000, depreciation_method: 'straight_line', useful_life_months: 12, leo_asset_account_id: 500, leo_accum_account_id: 505, leo_expense_account_id: 579 });
    ok(r.status === 403, 'store_manager cannot set depreciation / Leo accounts (' + r.status + ')');
    r = await call(mgr, 'PUT', '/settings', { disposal_gain_loss_account_id: 534 });
    ok(r.status === 403, 'store_manager cannot change Leo settings');
    r = await call(owner, 'PUT', '/settings', { disposal_clearing_account_id: clearing.id, disposal_gain_loss_account_id: 534, auto_depreciation: true, reminders_enabled: false });
    ok(r.status === 200 && r.body.settings.disposal_gain_loss_account_id === 534, 'owner sets disposal accounts');
    r = await call(owner, 'PUT', '/settings', { reminder_recipients: 'good@example.test, not-an-email' });
    ok(r.status === 400, 'bad reminder address refused');
    r = await call(owner, 'GET', '/settings');
    ok(r.status === 200 && r.body.sarsDefaultLifeMonths.vehicle === 60 && r.body.usesStockton === true, 'settings: SARS defaults + Stockton detected');

    // ── asset linked to Leo ──────────────────────────────────────────────────
    r = await call(owner, 'POST', '/assets', { asset_type: 'vehicle', name: 'E2E P2 Bakkie', meter_unit: 'km', fuel_type: 'diesel', purchase_cost: 120000, purchase_date: '2026-09-10',
      depreciation_method: 'straight_line', useful_life_months: 60, leo_asset_account_id: 500, leo_accum_account_id: 505, leo_expense_account_id: 579, assigned_employee_id: emp.id });
    ok(r.status === 201 && r.body.asset.depreciation_start_date === '2026-09-10', 'asset created, start date defaults to purchase date');
    const A = r.body.asset.id; left.asset = A;
    r = await call(owner, 'POST', '/assets', { asset_type: 'vehicle', name: 'Bad', purchase_cost: 1000, depreciation_method: 'straight_line', useful_life_months: 12, leo_asset_account_id: 579, leo_accum_account_id: 505, leo_expense_account_id: 500 });
    ok(r.status === 400 && /must be an asset account/.test(r.body.error), 'wrong account types refused');

    r = await call(owner, 'GET', '/depreciation');
    ok(r.status === 200 && JSON.stringify(r.body.pending) === JSON.stringify(['2026-09', '2026-10', '2026-11']), 'pending months Sep–Nov ' + JSON.stringify(r.body.pending));
    r = await call(owner, 'POST', '/depreciation/run', { period: '2026-10' });
    ok(r.status === 409 && /2026-09 first/.test(r.body.error), 'must run oldest month first');
    r = await call(owner, 'POST', '/depreciation/run', { period: '2026-12' });
    ok(r.status === 400, 'current month refused');
    r = await call(owner, 'POST', '/depreciation/run', { period: '2026-09' });
    ok(r.status === 201 && r.body.total === 2000, 'September posted: R2 000');
    const sepJ = r.body.journalId; left.journals.push(sepJ);
    // Lines read straight from journal_lines: Leo's getJournalWithLines returns no lines (missing
    // journal_lines→coa_segment_values FK — see docs/OUDIT_GIDS_HR_BATES_INSIGHTS.md, finding L1).
    const sepHead = (await supabase.from('journals').select('status').eq('id', sepJ).single()).data;
    const sepLines = (await supabase.from('journal_lines').select('debit, credit').eq('journal_id', sepJ)).data || [];
    const dr = sepLines.reduce((s, l) => s + Number(l.debit), 0), cr = sepLines.reduce((s, l) => s + Number(l.credit), 0);
    ok(sepHead.status === 'posted' && dr === 2000 && cr === 2000, 'Leo journal posted and balanced (Dr 7520 / Cr 1720)');

    // scheduler path (only company 51 has linked assets)
    const sch = await dep.runScheduled();
    ok(sch.posted === 2, 'scheduler posted Oct + Nov automatically (' + JSON.stringify(sch) + ')');
    r = await call(owner, 'POST', '/depreciation/run', { period: '2026-11' });
    ok(r.status === 409, 'no double posting of November');
    const { count: liveEntries } = await supabase.from('asset_depreciation_entries').select('id', { count: 'exact', head: true }).eq('asset_id', A).eq('status', 'posted');
    ok(liveEntries === 3, '3 posted entries');

    // reversal in Leo → month can be redone
    // Runs of THIS asset (other test assets in 51 may have their own runs for the same months)
    const runOf = async (period) => {
      const { data: e } = await supabase.from('asset_depreciation_entries').select('run_id').eq('asset_id', A).eq('period_key', period).eq('status', 'posted').single();
      return (await supabase.from('asset_depreciation_runs').select('id, journal_id').eq('id', e.run_id).single()).data;
    };
    const octRun = await runOf('2026-10');
    left.journals.push(octRun.journal_id);
    const novRun = await runOf('2026-11');
    left.journals.push(novRun.journal_id);
    await J.reverseJournal(octRun.journal_id, CO, 36, 'E2E: test reversal');
    r = await call(owner, 'GET', '/depreciation');
    ok(JSON.stringify(r.body.pending) === JSON.stringify(['2026-10']) && r.body.runs.some(x => x.id === octRun.id && x.status === 'reversed'), 'reversed October detected, pending again');
    r = await call(owner, 'POST', '/depreciation/run', { period: '2026-10' });
    ok(r.status === 201 && r.body.total === 2000, 'October re-posted on a new journal');
    left.journals.push(r.body.journalId);

    // frozen after posting
    r = await call(owner, 'PUT', `/assets/${A}`, { leo_accum_account_id: 506 });
    ok(r.status === 409, 'accumulated account frozen after posting');
    r = await call(owner, 'PUT', `/assets/${A}`, { useful_life_months: 48 });
    ok(r.status === 200, 'useful life may still change (future months only)');
    await call(owner, 'PUT', `/assets/${A}`, { useful_life_months: 60 });

    // detail
    r = await call(owner, 'GET', `/assets/${A}`);
    ok(r.body.depreciation.accumulated === 6000 && r.body.depreciation.carrying === 114000 && r.body.depreciation.pendingMonths.length === 0, 'detail: accumulated R6 000, carrying R114 000, up to date');

    // Paytime company car (read-only display; row inserted for the test then removed)
    const { data: car } = await supabase.from('employee_company_cars').insert({ company_id: CO, employee_id: emp.id, description: 'E2E test car', determined_value: 400000, maintenance_plan: false, business_use_80: false, start_period: '2026-01' }).select('id').single();
    carId = car.id;
    r = await call(owner, 'GET', `/assets/${A}`);
    const cc = r.body.companyCar && r.body.companyCar.current[0];
    ok(cc && cc.monthlyValue === 14000 && cc.taxablePercentage === 80, 'company car from Paytime rules: R14 000/month, PAYE on 80%');
    r = await call(mgr, 'GET', `/assets/${A}`);
    ok(r.status === 200 && r.body.companyCar === null, 'store_manager does not see the payroll benefit');

    // Stockton parts
    const { data: item } = await supabase.from('inventory_items').select('id, current_stock, name').eq('company_id', CO).eq('is_active', true).gt('current_stock', 0).limit(1).single();
    r = await call(owner, 'POST', `/assets/${A}/services`, { service_date: '2026-11-20', service_type: 'repair', description: 'E2E repair with part', cost: 500 });
    const SV = r.body.record.id;
    r = await call(owner, 'POST', `/services/${SV}/parts`, { inventory_item_id: item.id, quantity: Number(item.current_stock) + 1000 });
    ok(r.status === 400 && /Stock not issued/.test(r.body.error), 'more than in stock refused');
    r = await call(owner, 'POST', `/services/${SV}/parts`, { inventory_item_id: item.id, quantity: 1 });
    ok(r.status === 201, 'part issued from Stockton');
    const PART = r.body.part.id;
    const after = (await supabase.from('inventory_items').select('current_stock').eq('id', item.id).single()).data;
    ok(Number(after.current_stock) === Number(item.current_stock) - 1, `stock ${item.current_stock} → ${after.current_stock}`);
    const { count: mv } = await supabase.from('stock_valuation_movements').select('id', { count: 'exact', head: true }).eq('company_id', CO).eq('source_type', 'asset_service').eq('source_id', String(PART));
    ok(mv === 1, 'stock movement in Stockton valuation ledger');
    r = await call(owner, 'DELETE', `/services/${SV}`);
    ok(r.status === 409, 'service with parts kept for the stock audit trail');
    r = await call(owner, 'POST', `/parts/${PART}/return`);
    const back = (await supabase.from('inventory_items').select('current_stock').eq('id', item.id).single()).data;
    ok(r.status === 200 && Number(back.current_stock) === Number(item.current_stock), 'part returned, stock restored');

    // reminders preview (no e-mail sent)
    await call(owner, 'POST', `/assets/${A}/renewals`, { renewal_type: 'licence_disc', expiry_date: '2026-11-25' });
    r = await call(owner, 'POST', '/reminders/preview');
    ok(r.status === 200 && (r.body.status === 'dry_run' || r.body.status === 'no_recipients') && (r.body.items || 0) > 0, `reminder preview built (${r.body.status}, ${r.body.items} items) — nothing sent`);

    // disposal
    r = await call(mgr, 'PUT', `/assets/${A}`, { status: 'sold', disposed_date: '2026-12-01', disposal_amount: 110000 });
    ok(r.status === 200 && r.body.disposal && r.body.disposal.status === 'pending', 'store_manager marks sold → disposal waits for the scheduler / accountant');
    r = await call(owner, 'POST', `/assets/${A}/disposal/post`);
    ok(r.status === 200 && r.body.status === 'posted' && r.body.gainLoss === -4000, `disposal posted: loss R4 000 (${JSON.stringify(r.body)})`);
    left.journals.push(r.body.journalId);
    const dispId = r.body.journalId;
    const lines = (await supabase.from('journal_lines').select('debit, credit').eq('journal_id', dispId)).data || [];
    const sum = lines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0);
    ok(Math.abs(sum) < 0.005 && lines.length === 4, 'disposal journal balanced: Dr accum 6 000, Dr clearing 110 000, Cr cost 120 000, Dr loss 4 000');
    r = await call(owner, 'PUT', `/assets/${A}`, { status: 'active' });
    ok(r.status === 409, 'asset frozen while disposal is posted');
    await J.reverseJournal(dispId, CO, 36, 'E2E: test reversal of disposal');
    r = await call(owner, 'PUT', `/assets/${A}`, { status: 'active', disposed_date: null, disposal_amount: null });
    ok(r.status === 200 && r.body.asset.status === 'active', 'after reversing in Leo the asset can change again');

    const { count: audits } = await supabase.from('audit_log').select('id', { count: 'exact', head: true }).eq('module', 'assets').eq('company_id', CO).in('entity_type', ['asset_depreciation_run', 'asset_disposal_journal', 'asset_service_part', 'asset_settings']);
    ok(audits >= 5, `audit rows for Phase 2 actions (${audits})`);
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally {
    if (carId) await supabase.from('employee_company_cars').delete().eq('id', carId);   // remove the test car row
    console.log(`\nRESULT ${pass}/${pass + fail}`);
    console.log('LEFT IN CO 51:', JSON.stringify(left), '(company car test row removed)');
    srv.close(); process.exit(fail ? 1 : 0);
  }
})();
