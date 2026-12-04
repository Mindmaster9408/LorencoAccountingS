'use strict';
// E2E — Stockton → Ledger Leo daily stock journal (2026-12-04, migration 212),
// sandbox company 51 only. Switch on → movements → one DRAFT journal per day →
// no double posting → opening journal → draft deleted in Leo frees the movements →
// posted → reversed frees them again → switch off. Everything it creates (items,
// supplier, journals, account 2060 if it added it, link rows) is removed at the end.
// Run: node scripts/e2e/stockton_leo_link_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL; // Leo pool → same Supabase Postgres as on Render
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');
const J = require(B + '/modules/accounting/services/journalService');

const CO = 51;
const TAG = 'E2E-LEO';
const app = express(); app.use(express.json());
app.use('/api/inventory', authenticateToken, require(B + '/modules/inventory'));
const token = jwt.sign({ userId: 1, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : ''); } };
const near = (a, b) => Math.abs(parseFloat(a) - parseFloat(b)) < 0.005;
const created = { items: [], supplier: null, grniAccount: null, wipAccount: null, wipRole: false, journals: new Set(), boms: [], wos: [] };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/inventory`;
  const call = (method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const lines = async jid => (await supabase.from('journal_lines').select('account_id, debit, credit').eq('journal_id', jid)).data || [];
  const acct = async code => (await supabase.from('accounts').select('id').eq('company_id', CO).eq('code', code).maybeSingle()).data?.id;
  const { data: rolesBefore } = await supabase.from('account_roles').select('*').eq('company_id', CO);
  const { data: settingsBefore } = await supabase.from('inventory_gl_settings').select('*').eq('company_id', CO).maybeSingle();
  try {
    if (settingsBefore) throw new Error('company 51 already has a Stockton → Leo setting — refusing to run over it');
    const inv = await acct('1200'), adj = await acct('5400'), equity = await acct('3000');

    console.log('A. accounts + switch on');
    let r = await call('GET', '/leo-link');
    ok(r.status === 200 && r.body.settings.enabled === false, 'status: switched off by default', r.body);
    const had2060 = !!(await acct('2060'));
    if (!had2060) {
      ok(r.body.missing.includes('grni'), 'GRNI reported missing (no account 2060 yet)', r.body.missing);
      r = await call('PUT', '/leo-link', { enabled: true });
      ok(r.status === 422 && /Goods Received Not Invoiced/.test(r.body.error), 'cannot switch on without a GRNI account', r.body);
      r = await call('POST', '/leo-link/create-grni-account');
      created.grniAccount = r.body.account?.id;
      ok(r.status === 201 && r.body.account.code === '2060', 'account 2060 Goods Received Not Invoiced added', r.body);
      r = await call('POST', '/leo-link/create-grni-account');
      ok(r.status === 409, 'adding it twice is refused', r.body);
    }
    const grni = await acct('2060');
    r = await call('GET', '/leo-link');
    ok(r.body.missing.length === 0 && r.body.accounts.inventory.code === '1200' && r.body.accounts.grni.code === '2060', 'all four accounts resolved', r.body.accounts);

    // stock that exists BEFORE switch-on → opening value, never in a daily journal
    r = await call('POST', '/suppliers', { name: TAG + ' Supplier' }); created.supplier = r.body.supplier?.id;
    r = await call('POST', '/items', { name: TAG + ' Widget', sku: TAG + '-' + (Date.now() % 100000), item_type: 'raw_material', unit: 'each', costing_method: 'average' });
    const item = r.body.item?.id; created.items.push(item);
    r = await call('POST', '/quick-receive', { supplier_id: created.supplier, item_id: item, quantity: 10, unit_cost: 5, reference: TAG + '-BEFORE' });
    ok(r.status === 200 || r.status === 201, 'stock received before switch-on (10 × R5)', r.body);
    const valueBefore = (await call('GET', '/leo-link')).body.stocktonValue;
    await new Promise(res => setTimeout(res, 1200));   // start_at strictly after that movement

    r = await call('PUT', '/leo-link', { enabled: true });
    ok(r.status === 200 && r.body.settings.enabled && r.body.settings.start_at, 'switched on', r.body);
    ok(near(r.body.settings.opening_value, valueBefore), `opening value = Stockton value at switch-on (${valueBefore})`, r.body.settings);

    console.log('B. movements → one draft journal');
    r = await call('POST', '/quick-receive', { supplier_id: created.supplier, item_id: item, quantity: 100, unit_cost: 12.5, reference: TAG + '-R1' });
    ok(r.status === 200 || r.status === 201, 'received 100 more (R1,250 at R12.50)', r.body);
    r = await call('POST', '/movements', { item_id: item, type: 'out', quantity: 2, reference: TAG + '-LOSS', notes: 'damaged' });
    ok(r.status === 200 || r.status === 201, 'manual loss of 2', r.body);
    const { data: itemRow } = await supabase.from('inventory_items').select('average_cost').eq('id', item).single();
    const lossValue = Math.round(2 * parseFloat(itemRow.average_cost) * 100) / 100;
    r = await call('GET', '/leo-link');
    ok(r.body.pending.count === 2 && near(r.body.pending.value, 1250 + lossValue), `2 movements waiting (R${(1250 + lossValue).toFixed(2)}), the pre-switch-on receipt is not among them`, r.body.pending);

    r = await call('POST', '/leo-link/run');
    const day = r.body.days?.[0];
    ok(r.status === 200 && r.body.created === 1 && day.status === 'draft', 'one draft journal created', r.body);
    const j1 = day.journal_id; created.journals.add(j1);
    const { data: jh } = await supabase.from('journals').select('status, source_type, reference, date').eq('id', j1).single();
    ok(jh.status === 'draft' && jh.source_type === 'inventory' && /^STK-/.test(jh.reference), 'it is a DRAFT inventory journal in Leo', jh);
    let jl = await lines(j1);
    const dr = (a) => jl.filter(l => l.account_id === a).reduce((t, l) => t + parseFloat(l.debit), 0);
    const cr = (a) => jl.filter(l => l.account_id === a).reduce((t, l) => t + parseFloat(l.credit), 0);
    ok(near(dr(inv), 1250) && near(cr(grni), 1250), 'receipt: Dr Inventory 1,250 / Cr GRNI 1,250', jl);
    ok(near(dr(adj), lossValue) && near(cr(inv), lossValue), `loss: Dr Stock adjustments ${lossValue} / Cr Inventory`, jl);
    ok(near(jl.reduce((t, l) => t + parseFloat(l.debit), 0), jl.reduce((t, l) => t + parseFloat(l.credit), 0)), 'balanced');

    r = await call('POST', '/leo-link/run');
    ok(r.status === 200 && r.body.created === 0, 'running again creates nothing (no double posting)', r.body);

    console.log('C. opening journal');
    r = await call('POST', '/leo-link/opening', { contraAccountId: equity });
    const jOpen = r.body.journal?.id; if (jOpen) created.journals.add(jOpen);
    ok(r.status === 201 && jOpen, 'opening journal created as draft', r.body);
    jl = await lines(jOpen);
    ok(near(jl.find(l => l.account_id === inv)?.debit, valueBefore) && near(jl.find(l => l.account_id === equity)?.credit, valueBefore), `Dr Inventory / Cr 3000 for ${valueBefore}`, jl);
    r = await call('POST', '/leo-link/opening', { contraAccountId: equity });
    ok(r.status === 409, 'a second opening journal is refused', r.body);

    console.log('D. draft deleted in Leo → movements go into the next journal');
    await supabase.from('journal_lines').delete().eq('journal_id', j1);
    await supabase.from('journals').delete().eq('id', j1).eq('company_id', CO);
    r = await call('POST', '/leo-link/run');
    const j2 = r.body.days?.[0]?.journal_id; if (j2) created.journals.add(j2);
    ok(r.body.created === 1 && j2 && j2 !== j1, 'a new draft holds the same movements', r.body);
    let st = (await call('GET', '/leo-link')).body;
    ok(st.runs.some(x => x.status === 'cancelled') && st.runs.some(x => x.journal_id === j2 && x.status === 'draft'), 'old run cancelled, new run draft', st.runs);

    console.log('E. posted in Leo → reflected; reversed → movements free again');
    await J.postJournal(j2, CO, 1);
    await J.postJournal(jOpen, CO, 1);
    st = (await call('GET', '/leo-link')).body;
    r = await call('POST', '/leo-link/run');   // sync step marks it posted
    st = (await call('GET', '/leo-link')).body;
    ok(st.runs.find(x => x.journal_id === j2)?.status === 'posted', 'run shows posted after the accountant posts it', st.runs);
    ok(near(st.leo.grni, 1250), 'GRNI in Leo = 1,250 (received, not invoiced)', st.leo);
    ok(near(st.leo.difference, 0), 'Stockton value = Leo Inventory to the cent (opening + daily journal posted)', { stockton: st.stocktonValue, leo: st.leo });
    const rev = await J.reverseJournal(j2, CO, 1, TAG + ' test reversal');
    const revId = rev?.reversalJournal?.id || rev?.reversal?.id || rev?.id; if (revId) created.journals.add(revId);
    r = await call('POST', '/leo-link/run');
    const j3 = r.body.days?.[0]?.journal_id; if (j3) created.journals.add(j3);
    ok(r.body.created === 1 && j3, 'after a reversal in Leo the movements go into a new draft', r.body);

    console.log('G. work in progress (migration 213) — production via WIP, close-out of a cancelled order');
    let wipId = await acct('1210');
    if (!wipId) {
      const { data: wa, error: waErr } = await supabase.from('accounts').insert({ company_id: CO, code: '1210', name: TAG + ' Work in Progress', type: 'asset',
        sub_type: 'current_asset', reporting_group: 'inventory', sort_order: 1210, is_active: true }).select('id').single();
      if (waErr) throw waErr;
      wipId = wa.id; created.wipAccount = wipId;
    }
    if (!(rolesBefore || []).some(x => x.role === 'inventory_wip')) {
      const { error: rErr } = await supabase.from('account_roles').insert({ company_id: CO, role: 'inventory_wip', account_id: wipId });
      if (rErr) throw rErr;
      created.wipRole = true;
    }
    const cogs = (await call('GET', '/leo-link')).body.accounts.cogs?.id;
    r = await call('GET', '/leo-link');
    ok(r.body.accounts.inventory_wip?.id === wipId && r.body.leo.wip !== null, 'WIP account picked up from the account role', r.body.accounts.inventory_wip);
    r = await call('POST', '/items', { name: TAG + ' Dough', sku: TAG + '-D-' + (Date.now() % 100000), item_type: 'raw_material', unit: 'kg', costing_method: 'average' });
    const dough = r.body.item?.id; created.items.push(dough);
    r = await call('POST', '/items', { name: TAG + ' Pie', sku: TAG + '-P-' + (Date.now() % 100000), item_type: 'finished_good', unit: 'each', costing_method: 'average' });
    const pie = r.body.item?.id; created.items.push(pie);
    await call('POST', '/quick-receive', { supplier_id: created.supplier, item_id: dough, quantity: 100, unit_cost: 4, reference: TAG + '-DOUGH' });
    r = await call('POST', '/boms', { item_id: pie, name: TAG + ' Pie recipe', version: '1', output_qty: 5, lines: [{ item_id: dough, quantity: 10 }] });
    const bomId = (r.body.bom || r.body.bom_header || r.body).id; if (bomId) created.boms.push(bomId);
    const runWo = async (finish) => {
      let x = await call('POST', '/work-orders', { item_id: String(pie), bom_id: String(bomId), quantity_to_produce: '5', notes: TAG });
      const id = (x.body.work_order || x.body).id; if (id) created.wos.push(id);
      await call('POST', `/work-orders/${id}/release`); await call('POST', `/work-orders/${id}/start`);
      x = await call('GET', `/work-orders/${id}`);
      const mats = x.body.work_order?.materials || [];
      x = await call('POST', `/work-orders/${id}/issue-materials`, { issues: mats.map(m => ({ material_id: String(m.id), qty: parseFloat(m.required_qty) - parseFloat(m.issued_qty || 0) })) });
      const issued = x.status === 200;
      x = finish ? await call('POST', `/work-orders/${id}/complete`, { quantity_produced: 5, wastage_qty: 0, wastage_reason: 'spoilage', operator_notes: null })
                 : await call('POST', `/work-orders/${id}/cancel`, {});
      return { id, issued, endOk: x.status === 200, body: x.body };
    };
    const wo1 = await runWo(true), wo2 = await runWo(false);
    ok(wo1.issued && wo1.endOk, 'work order 1: 10 kg dough issued (R40), 5 pies completed', wo1.body);
    ok(wo2.issued && wo2.endOk, 'work order 2: 10 kg dough issued (R40), then cancelled', wo2.body);
    r = await call('POST', '/leo-link/run');
    const dayRun = (r.body.days || []).find(d => !d.closeout), closeRun = (r.body.days || []).find(d => d.closeout);
    if (dayRun?.journal_id) created.journals.add(dayRun.journal_id);
    if (closeRun?.journal_id) created.journals.add(closeRun.journal_id);
    ok(dayRun?.status === 'draft' && closeRun?.status === 'draft' && closeRun.closeout === 1, 'run: the day journal + a WIP close-out journal for 1 work order', r.body);
    jl = await lines(dayRun.journal_id);
    const sumAcc = (ls, a, side) => ls.filter(l => l.account_id === a).reduce((t, l) => t + parseFloat(l[side]), 0);
    ok(near(sumAcc(jl, wipId, 'debit'), 80) && near(sumAcc(jl, wipId, 'credit'), 40), 'day journal: Dr WIP 80 (two issues) / Cr WIP 40 (pies completed)', jl);
    ok(sumAcc(jl, cogs, 'debit') === 0 && sumAcc(jl, cogs, 'credit') === 0, 'production did not touch cost of sales');
    const cl = await lines(closeRun.journal_id);
    ok(near(sumAcc(cl, cogs, 'debit'), 40) && near(sumAcc(cl, wipId, 'credit'), 40) && cl.length === 2, 'close-out: Dr Cost of sales 40 / Cr WIP 40 (cancelled order)', cl);
    const { data: posts } = await supabase.from('inventory_gl_postings').select('wo_ref, wip_amount').eq('company_id', CO).eq('status', 'active').not('wo_ref', 'is', null);
    const net = ref => (posts || []).filter(p => p.wo_ref === String(ref)).reduce((t, p) => t + parseFloat(p.wip_amount), 0);
    ok(near(net(wo1.id), 0) && near(net(wo2.id), 40), 'postings remember each order\'s WIP (order 1 nets 0, order 2 = 40)', posts);
    r = await call('POST', '/leo-link/run');
    ok(r.body.created === 0, 'running again: no second close-out', r.body);
    st = (await call('GET', '/leo-link')).body;
    ok(near(st.wipOpenInRuns, 0), 'no WIP left for unfinished orders', st.wipOpenInRuns);
    await supabase.from('journal_lines').delete().eq('journal_id', closeRun.journal_id);
    await supabase.from('journals').delete().eq('id', closeRun.journal_id).eq('company_id', CO);
    r = await call('POST', '/leo-link/run');
    const again = (r.body.days || []).find(d => d.closeout); if (again?.journal_id) created.journals.add(again.journal_id);
    ok(again?.status === 'draft' && near(again.value, 40), 'close-out draft deleted in Leo → made again on the next run', r.body);

    console.log('F. switch off');
    r = await call('PUT', '/leo-link', { enabled: false });
    ok(r.status === 200 && r.body.settings.enabled === false, 'switched off', r.body);
    r = await call('POST', '/leo-link/run');
    ok(r.status === 422, 'no run while switched off', r.body);
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    console.log('cleanup');
    const { data: refJournals } = await supabase.from('journals').select('id').eq('company_id', CO).or('reference.like.STK-%,description.ilike.%' + TAG + '%');
    for (const j of refJournals || []) created.journals.add(j.id);
    const { data: revs } = created.journals.size ? await supabase.from('journals').select('id').eq('company_id', CO).in('reversal_of_journal_id', [...created.journals]) : { data: [] };
    for (const j of revs || []) created.journals.add(j.id);
    const jids = [...created.journals].filter(Boolean);
    await supabase.from('inventory_gl_postings').delete().eq('company_id', CO);
    await supabase.from('inventory_gl_wip_closeouts').delete().eq('company_id', CO);
    await supabase.from('inventory_gl_settings').delete().eq('company_id', CO);
    await supabase.from('inventory_gl_runs').delete().eq('company_id', CO);
    if (jids.length) {
      await supabase.from('journals').update({ reversal_of_journal_id: null }).in('id', jids).then(() => {}, () => {});
      await supabase.from('journals').update({ reversed_by_journal_id: null }).in('id', jids).then(() => {}, () => {});
      const { error: lErr } = await supabase.from('journal_lines').delete().in('journal_id', jids);
      if (lErr) console.log('   ! cleanup journal_lines', lErr.message);
      const { error: jErr } = await supabase.from('journals').delete().in('id', jids).eq('company_id', CO);
      if (jErr) console.log('   ! cleanup journals', jErr.message);
    }
    const items = created.items.filter(Boolean);
    const delIn = async (t, col, ids) => { if (ids.length) { const { error } = await supabase.from(t).delete().in(col, ids); if (error && !/does not exist|Could not find/.test(error.message)) console.log('   ! cleanup', t, error.message); } };
    const { data: batches } = created.wos.length ? await supabase.from('production_batches').select('id').in('work_order_id', created.wos) : { data: [] };
    const batchIds = (batches || []).map(b => b.id);
    for (const t of ['production_batch_qc_inspections', 'production_labour_entries', 'production_machine_entries', 'production_variances', 'production_wastage']) await delIn(t, 'batch_id', batchIds);
    await delIn('production_batches', 'work_order_id', created.wos);
    await delIn('inventory_stock_lots', 'item_id', items);
    for (const t of ['work_order_routing_steps', 'work_order_costs', 'work_order_materials']) await delIn(t, 'work_order_id', created.wos);
    await delIn('stock_reservations', 'item_id', items);
    await delIn('work_orders', 'id', created.wos);
    for (const t of ['bom_routing_steps', 'bom_lines']) await delIn(t, 'bom_id', created.boms);
    await delIn('bom_headers', 'id', created.boms);
    if (created.wipRole) await supabase.from('account_roles').delete().eq('company_id', CO).eq('role', 'inventory_wip');
    if (created.wipAccount) { const { error } = await supabase.from('accounts').delete().eq('id', created.wipAccount).eq('company_id', CO); if (error) console.log('   ! cleanup account 1210', error.message); }
    for (const t of ['stock_valuation_movements', 'inventory_cost_layers', 'item_cost_history', 'inventory_stock_locations', 'supplier_item_history', 'stock_movements']) {
      if (items.length) await supabase.from(t).delete().in('item_id', items);
    }
    if (items.length) await supabase.from('inventory_items').delete().in('id', items);
    if (created.supplier) await supabase.from('suppliers').delete().eq('id', created.supplier);
    if (created.grniAccount) {
      await supabase.from('account_roles').delete().eq('company_id', CO).eq('account_id', created.grniAccount);
      const { error } = await supabase.from('accounts').delete().eq('id', created.grniAccount).eq('company_id', CO);
      if (error) console.log('   ! cleanup account 2060', error.message);
    }
    const { data: rolesAfter } = await supabase.from('account_roles').select('*').eq('company_id', CO);
    const left = {
      journals: (await supabase.from('journals').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('reference', 'STK-%')).count,
      items: (await supabase.from('inventory_items').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
      acct2060: created.grniAccount ? (await supabase.from('accounts').select('id', { count: 'exact', head: true }).eq('id', created.grniAccount)).count : 0,
      settings: (await supabase.from('inventory_gl_settings').select('company_id', { count: 'exact', head: true }).eq('company_id', CO)).count,
      roles: JSON.stringify((rolesAfter || []).map(x => x.role).sort()) === JSON.stringify((rolesBefore || []).map(x => x.role).sort()),
    };
    ok(!left.journals && !left.items && !left.acct2060 && !left.settings && left.roles, 'cleanup: company 51 back as it was', left);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
