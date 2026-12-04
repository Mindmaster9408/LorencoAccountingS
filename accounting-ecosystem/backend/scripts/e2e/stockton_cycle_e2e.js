'use strict';
// E2E — Stockton full cycle (2026-12-04), sandbox company 51 only.
// Receive (PO) → move (transfer) → count → manufacture (BOM + work order), sending
// exactly the payloads the Stockton screen sends. Everything it creates is named
// "E2E-STK …" and deleted again at the end (fictional items, supplier, warehouses).
// Run: node scripts/e2e/stockton_cycle_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51;
const TAG = 'E2E-STK';
const app = express(); app.use(express.json());
app.use('/api/inventory', authenticateToken, require(B + '/modules/inventory'));
const sign = (userId, role, isSuperAdmin) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin, username: 'e2e' + userId, email: `e2e${userId}@test`, fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
const T_MAIN = sign(1, 'super_admin', true);          // does the work
const T_APPROVER = sign(45, 'business_owner', false); // test bot user of co 51 — second person for maker-checker
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); } };
const near = (a, b) => Math.abs(parseFloat(a) - parseFloat(b)) < 0.005;
const created = { warehouses: [], items: [], supplier: null, pos: [], transfers: [], counts: [], boms: [], wos: [] };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/inventory`;
  const call = (method, path, body, token = T_MAIN) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const stock = async id => (await supabase.from('inventory_items').select('current_stock, average_cost').eq('id', id).single()).data;
  // stock per warehouse (2026-12-04, migration 213)
  const whQty = async (item, wh) => { const { data } = await supabase.from('inventory_stock_locations').select('quantity_on_hand').eq('company_id', CO).eq('item_id', item).eq('warehouse_id', wh).is('location_id', null); return (data || []).reduce((t, x) => t + parseFloat(x.quantity_on_hand), 0); };
  try {
    console.log('0. setup (warehouses, supplier, items)');
    let r = await call('POST', '/warehouses', { name: TAG + ' Warehouse A', warehouse_code: 'E2EA' + Date.now() % 10000 });
    const whA = r.body.warehouse?.id; created.warehouses.push(whA);
    r = await call('POST', '/warehouses', { name: TAG + ' Warehouse B', warehouse_code: 'E2EB' + Date.now() % 10000 });
    const whB = r.body.warehouse?.id; created.warehouses.push(whB);
    ok(whA && whB, 'two warehouses created', r.body);
    r = await call('POST', '/suppliers', { name: TAG + ' Supplier' });
    const sup = r.body.supplier?.id; created.supplier = sup;
    ok(sup, 'supplier created', r.body);
    const mkItem = async (name, unit, item_type, warehouse_id) => {
      const x = await call('POST', '/items', { name: TAG + ' ' + name, sku: TAG + '-' + name.toUpperCase() + '-' + (Date.now() % 100000), item_type, unit, costing_method: 'average', cost_price: '', min_stock: '', warehouse_id });
      const id = x.body.item?.id; if (id) created.items.push(id); return id;
    };
    const flour = await mkItem('Flour', 'kg', 'raw_material', whA);
    const sugar = await mkItem('Sugar', 'kg', 'raw_material', whA);
    const bread = await mkItem('Bread', 'each', 'finished_good', whA);
    const salt  = await mkItem('Salt', 'kg', 'raw_material', null);
    ok(flour && sugar && bread && salt, 'four items created');

    console.log('A. purchase order — prices, supplier, received %, warehouse');
    r = await call('POST', '/purchase-orders', { supplier_id: sup, lines: [{ item_id: flour, quantity: 100, unit_cost: 12.5 }, { item_id: sugar, quantity: 50, unit_cost: 22 }] });
    const po = r.body.purchase_order; if (po) created.pos.push(po.id);
    ok(r.status === 201 && near(po.subtotal, 2350), 'PO saved with total R2,350.00 (prices no longer dropped)', r.body);
    r = await call('POST', '/purchase-orders', { supplier_id: sup, lines: [{ item_id: salt, quantity: 1, unit_price: 9.99 }] });
    if (r.body.purchase_order) created.pos.push(r.body.purchase_order.id);
    ok(r.status === 201 && near(r.body.purchase_order.subtotal, 9.99), 'older callers sending unit_price still get their price', r.body);
    ok(near(po.tax_amount, 0) && near(po.total_inc_vat, 2350), 'company 51 is not VAT-registered → no VAT by default', po);
    r = await call('GET', '/settings');
    ok(r.body.settings && r.body.settings.default_vat_rate === 0 && r.body.settings.vat_registered === false, 'settings tell the screen: default VAT 0 %', r.body.settings);
    r = await call('POST', '/purchase-orders', { supplier_id: sup, tax_amount: 999, lines: [{ item_id: flour, quantity: 10, unit_cost: 12.5, vat_rate: 15 }, { item_id: sugar, quantity: 3, unit_cost: 100, vat_rate: 0 }] });
    const vpo = r.body.purchase_order; if (vpo) created.pos.push(vpo.id);
    ok(r.status === 201 && near(vpo.subtotal, 425) && near(vpo.tax_amount, 18.75) && near(vpo.total_inc_vat, 443.75), 'PO with a 15 % and a 0 % line: R425 + VAT R18.75 = R443.75 (tax_amount 999 sent is ignored)', r.body);
    r = await call('GET', '/purchase-orders/' + vpo.id);
    const vl = r.body.purchase_order.lines || [];
    ok(vl.some(l => near(l.vat_rate, 15) && near(l.vat_amount, 18.75)) && vl.some(l => near(l.vat_rate, 0) && near(l.vat_amount, 0)), 'detail lines carry vat_rate + vat_amount', vl);
    r = await call('POST', '/purchase-orders', { supplier_id: sup, lines: [{ item_id: flour, quantity: 1, unit_cost: 1, vat_rate: 150 }] });
    ok(r.status === 400, 'VAT rate 150 % refused', r.body);
    r = await call('GET', '/purchase-orders/' + po.id);
    const lines = r.body.purchase_order.lines;
    ok(r.body.purchase_order.suppliers?.name === TAG + ' Supplier', 'detail returns the supplier (screen reads suppliers.name)');
    ok(lines.length === 2 && near(lines.find(l => l.inventory_items.id === flour).unit_cost, 12.5), 'detail lines carry unit_cost 12.50');
    r = await call('POST', `/purchase-orders/${po.id}/approve`);
    ok(r.status === 200, 'PO approved', r.body);
    const lf = lines.find(l => l.inventory_items.id === flour), ls = lines.find(l => l.inventory_items.id === sugar);
    r = await call('POST', `/purchase-orders/${po.id}/receive`, { lines: [{ po_item_id: lf.id, received_qty: 100, unit_cost: undefined }, { po_item_id: ls.id, received_qty: 25 }] });
    ok(r.status === 200 || r.status === 201, 'partial receipt (flour 100, sugar 25) — no warehouse sent, like the screen', r.body);
    r = await call('GET', '/purchase-orders');
    const listed = r.body.purchase_orders.find(p => p.id === po.id);
    ok(listed && near(listed.received_pct, 0.833), 'list shows Received% = 83% (125 of 150)', listed);
    r = await call('POST', `/purchase-orders/${po.id}/receive`, { lines: [{ po_item_id: ls.id, received_qty: 25 }] });
    r = await call('GET', '/purchase-orders');
    ok(near(r.body.purchase_orders.find(p => p.id === po.id).received_pct, 1), 'after the rest: Received% = 100%');
    let s = await stock(flour);
    ok(near(s.current_stock, 100) && near(s.average_cost, 12.5), 'flour: 100 kg on hand at R12.50 average');
    s = await stock(sugar);
    ok(near(s.current_stock, 50) && near(s.average_cost, 22), 'sugar: 50 kg on hand at R22.00 average');
    r = await call('GET', '/movements?limit=50');
    const mv = (r.body.movements || []).filter(m => m.item_id === flour);
    ok(mv.length === 1 && mv[0].movement_type === 'in', 'movement has a type ("in", not undefined)', mv);
    ok(mv[0] && mv[0].warehouse_id === whA && mv[0].warehouses?.name === TAG + ' Warehouse A', 'movement has a location — the item\'s own warehouse', mv[0]);
    r = await call('GET', '/movements?type=in&limit=200');
    ok(r.status === 200 && r.body.movements.every(m => m.movement_type === 'in'), 'type filter works (was filtering a column that does not exist)', r.body);

    console.log('B. quick receive — fallback warehouse + bad warehouse refused');
    const { data: defWh } = await supabase.from('warehouses').select('id').eq('company_id', CO).eq('is_default', true).eq('is_active', true).maybeSingle();
    r = await call('POST', '/quick-receive', { supplier_id: sup, item_id: salt, quantity: 10, unit_cost: 5, reference: TAG + '-QR1' });
    ok(r.status === 200 || r.status === 201, 'quick receive saved', r.body);
    const { data: saltMv } = await supabase.from('stock_movements').select('warehouse_id').eq('company_id', CO).eq('item_id', salt);
    ok(saltMv.length === 1 && defWh && saltMv[0].warehouse_id === defWh.id, 'item without a warehouse → company default warehouse', { saltMv, defWh });
    r = await call('POST', '/quick-receive', { supplier_id: sup, item_id: salt, quantity: 1, unit_cost: 5, reference: TAG + '-QR2', warehouse_id: 999999 });
    ok(r.status === 400 && /not found/.test(r.body.error), 'unknown warehouse id → 400, nothing written', r.body);
    ok(near((await stock(salt)).current_stock, 10), 'salt still 10 kg');

    console.log('C. warehouse transfer — appears in the list, ships, receives; over-transfer blocked');
    r = await call('POST', '/transfers', { from_warehouse_id: whA, to_warehouse_id: whB, notes: TAG, lines: [{ item_id: flour, quantity_requested: 20 }] });
    const tr = r.body.transfer; if (tr) created.transfers.push(tr.id);
    ok(r.status === 201 && tr, 'transfer created', r.body);
    r = await call('GET', '/transfers');
    ok((r.body.transfers || []).some(t => t.id === tr.id), 'transfer shows in the Transfers list (bug #3)');
    r = await call('PUT', `/transfers/${tr.id}/approve`, {});
    ok(r.status === 200, 'approved', r.body);
    r = await call('PUT', `/transfers/${tr.id}/ship`, {});
    ok(r.status === 200 && !(r.body.errors || []).length, 'shipped', r.body);
    r = await call('PUT', `/transfers/${tr.id}/receive`, {});
    ok(r.status === 200, 'received', r.body);
    r = await call('GET', `/transfers/${tr.id}`);
    ok(r.body.transfer?.transfer_status === 'received', 'status = received');
    ok(near((await stock(flour)).current_stock, 100), 'company total for flour unchanged (100 kg) after the move');
    ok(near(await whQty(flour, whA), 80) && near(await whQty(flour, whB), 20), 'per warehouse: A 80 kg, B 20 kg', { a: await whQty(flour, whA), b: await whQty(flour, whB) });
    r = await call('POST', '/transfers', { from_warehouse_id: whB, to_warehouse_id: whA, notes: TAG + ' B short', lines: [{ item_id: flour, quantity_requested: 30 }] });
    const short = r.body.transfer; if (short) created.transfers.push(short.id);
    await call('PUT', `/transfers/${short.id}/approve`, {});
    r = await call('PUT', `/transfers/${short.id}/ship`, {});
    ok(r.status >= 400 || (r.body.errors || []).length > 0, 'shipping 30 kg from B (only 20 there, 100 company-wide) is refused', r.body);
    ok(near(await whQty(flour, whB), 20) && near(await whQty(flour, whA), 80), 'warehouses unchanged after the refusal');
    const shortAfter = (await call('GET', `/transfers/${short.id}`)).body.transfer;
    if (shortAfter && ['draft', 'approved'].includes(shortAfter.transfer_status)) await call('PUT', `/transfers/${short.id}/cancel`, {});
    r = await call('POST', '/stock-counts', { count_type: 'cycle', blind_count: false, notes: TAG + ' B', mode: 'items', item_ids: [flour], warehouse_id: whB });
    const sessB = r.body.session; if (sessB) created.counts.push(sessB.id);
    r = sessB ? await call('GET', `/stock-counts/${sessB.id}`) : { body: {} };
    const lineB = (r.body.lines || r.body.session?.lines || [])[0];
    ok(lineB && near(lineB.system_quantity, 20), 'a count of warehouse B expects 20 kg (not the company 100)', lineB);
    if (sessB) await call('POST', `/stock-counts/${sessB.id}/cancel`, {});
    r = await call('POST', '/transfers', { from_warehouse_id: whA, to_warehouse_id: whB, notes: TAG + ' too much', lines: [{ item_id: flour, quantity_requested: 500 }] });
    const big = r.body.transfer; if (big) created.transfers.push(big.id);
    r = await call('PUT', `/transfers/${big.id}/ship`, {});
    const bigAfter = (await call('GET', `/transfers/${big.id}`)).body.transfer;
    ok(r.status >= 400 || (r.body.errors || []).length > 0, 'shipping 500 kg with 100 kg on hand is refused', r.body);
    ok(near((await stock(flour)).current_stock, 100), 'flour still 100 kg after the refused shipment', bigAfter?.transfer_status);
    if (bigAfter && ['draft', 'approved'].includes(bigAfter.transfer_status)) await call('PUT', `/transfers/${big.id}/cancel`, {});

    console.log('D. stock count — list, create, count, submit, approve (2nd person), apply');
    r = await call('GET', '/stock-counts');
    ok(r.status === 200 && r.body.success === true && r.body.summary && Array.isArray(r.body.sessions), 'Stock Counts list answers with success + summary (was "Failed")', r.body);
    r = await call('POST', '/stock-counts', { count_type: 'cycle', blind_count: false, notes: TAG, mode: 'items', item_ids: [flour] });
    const sess = r.body.session; if (sess) created.counts.push(sess.id);
    ok(r.status === 201 && r.body.success === true && r.body.line_count === 1, 'count session created with 1 line', r.body);
    r = await call('GET', `/stock-counts/${sess.id}`);
    const line = (r.body.lines || [])[0];
    ok(r.body.success === true && line && line.item_id === flour, 'session detail opens', r.body);
    r = await call('PATCH', `/stock-counts/${sess.id}/lines/${line.id}`, { counted_quantity: 98, variance_reason: 'damage' });
    ok(r.status === 200 && r.body.success === true, 'line counted: 98 kg', r.body);
    r = await call('GET', '/stock-counts');
    const listedSess = r.body.sessions.find(x => x.id === sess.id);
    ok(listedSess && listedSess.counted_count === 1 && listedSess.line_count === 1, 'list shows 1/1 counted');
    r = await call('POST', `/stock-counts/${sess.id}/submit`);
    ok(r.status === 200 && r.body.success === true, 'submitted', r.body);
    r = await call('POST', `/stock-counts/${sess.id}/approve`, { action: 'approved' });
    ok(r.status === 400, 'the person who submitted cannot approve (maker-checker)', r.body);
    r = await call('POST', `/stock-counts/${sess.id}/approve`, { action: 'approved', notes: TAG }, T_APPROVER);
    ok(r.status === 200 && r.body.success === true, 'approved by a second person', r.body);
    r = await call('POST', `/stock-counts/${sess.id}/apply`);
    ok(r.status === 200 && r.body.success === true && r.body.applied === 1, 'variance applied (1 movement)', r.body);
    ok(near((await stock(flour)).current_stock, 98), 'flour now 98 kg');
    ok(near(await whQty(flour, whA) + await whQty(flour, whB), 98), 'warehouses still add up to the company total (98)');

    console.log('E. manufacture — BOM, work order, release, issue, complete');
    r = await call('POST', '/boms', { item_id: bread, name: TAG + ' Bread recipe', version: '1', output_qty: 100, lines: [{ item_id: flour, quantity: 50 }, { item_id: sugar, quantity: 5 }] });
    const bom = r.body.bom || r.body.bom_header || r.body; const bomId = bom.id;
    if (bomId) created.boms.push(bomId);
    ok((r.status === 201 || r.status === 200) && bomId, 'BOM created (50 kg flour + 5 kg sugar → 100 loaves)', r.body);
    r = await call('POST', '/work-orders', { item_id: String(bread), bom_id: String(bomId), quantity_to_produce: '100', planned_start_date: null, planned_end_date: null, notes: TAG });
    const wo = r.body.work_order || r.body; const woId = wo.id;
    if (woId) created.wos.push(woId);
    ok((r.status === 201 || r.status === 200) && woId, 'work order created', r.body);
    r = await call('POST', `/work-orders/${woId}/release`);
    ok(r.status === 200, 'released (materials reserved)', r.body);
    r = await call('POST', `/work-orders/${woId}/start`);
    ok(r.status === 200, 'started', r.body);
    r = await call('POST', `/work-orders/${woId}/complete`, { quantity_produced: 100, wastage_qty: 0, wastage_reason: 'spoilage', operator_notes: null });
    ok(r.status === 422, 'completing before issuing materials is refused', r.body);
    r = await call('GET', `/work-orders/${woId}`);
    const mats = r.body.work_order?.materials || [];
    ok(mats.length === 2, 'work order has 2 materials', r.body);
    r = await call('POST', `/work-orders/${woId}/issue-materials`, { issues: mats.map(m => ({ material_id: String(m.id), qty: parseFloat(m.required_qty) - parseFloat(m.issued_qty || 0) })) });
    ok(r.status === 200, 'materials issued (the step bug #1 was missing)', r.body);
    r = await call('POST', `/work-orders/${woId}/complete`, { quantity_produced: 100, wastage_qty: 0, wastage_reason: 'spoilage', operator_notes: null });
    ok(r.status === 200, 'work order completed', r.body);
    r = await call('GET', `/work-orders/${woId}`);
    ok(r.body.work_order?.status === 'completed', 'status = completed', r.body.work_order?.status);
    const sb = await stock(bread), sf = await stock(flour), ss = await stock(sugar);
    ok(near(sb.current_stock, 100), 'bread: 100 loaves on hand', sb);
    ok(near(sf.current_stock, 48) && near(ss.current_stock, 45), 'flour 48 kg, sugar 45 kg left', { sf, ss });
    ok(near(sb.average_cost, 7.35), 'loaf cost R7.35 (R735 recipe ÷ 100)', sb);
    ok(near(await whQty(flour, whA) + await whQty(flour, whB), 48) && near(await whQty(bread, whA), 100), 'after production: flour warehouses = 48, bread 100 in A');
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    console.log('cleanup');
    const items = created.items.filter(Boolean);
    const del = async (table, col, ids, extra) => {
      if (!ids || !ids.length) return;
      let q = supabase.from(table).delete().in(col, ids);
      if (extra) q = extra(q);
      const { error } = await q;
      if (error && !/does not exist|Could not find/.test(error.message)) console.log('   ! cleanup', table, error.message);
    };
    const { data: batches } = created.wos.length ? await supabase.from('production_batches').select('id').in('work_order_id', created.wos) : { data: [] };
    const batchIds = (batches || []).map(b => b.id);
    for (const t of ['production_batch_qc_inspections', 'production_labour_entries', 'production_machine_entries', 'production_variances', 'production_wastage']) await del(t, 'batch_id', batchIds);
    await del('production_batches', 'work_order_id', created.wos); // before lots: batches point at their lot
    await del('inventory_stock_lots', 'item_id', items);
    await del('work_order_routing_steps', 'work_order_id', created.wos);
    await del('work_order_costs', 'work_order_id', created.wos);
    await del('stock_reservations', 'item_id', items);
    await del('work_order_materials', 'work_order_id', created.wos);
    await del('work_orders', 'id', created.wos);
    await del('bom_routing_steps', 'bom_id', created.boms);
    await del('bom_lines', 'bom_id', created.boms);
    await del('bom_headers', 'id', created.boms);
    await del('stock_count_sessions', 'id', created.counts); // lines + approvals cascade
    await del('warehouse_transfer_lines', 'transfer_id', created.transfers);
    await del('warehouse_transfers', 'id', created.transfers);
    const { data: rcpts } = created.pos.length ? await supabase.from('purchase_receipts').select('id').in('po_id', created.pos) : { data: [] };
    await del('purchase_receipt_lines', 'receipt_id', (rcpts || []).map(x => x.id));
    await del('purchase_receipts', 'po_id', created.pos);
    await del('purchase_orders', 'id', created.pos); // order items cascade
    for (const t of ['stock_valuation_movements', 'inventory_cost_layers', 'item_cost_history', 'inventory_stock_locations', 'supplier_item_history', 'stock_count_lines', 'stock_movements']) await del(t, 'item_id', items);
    await del('inventory_items', 'id', items);
    if (created.supplier) await del('suppliers', 'id', [created.supplier]);
    await del('warehouse_locations', 'warehouse_id', created.warehouses.filter(Boolean));
    await del('warehouses', 'id', created.warehouses.filter(Boolean));
    const left = {
      items: (await supabase.from('inventory_items').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
      warehouses: (await supabase.from('warehouses').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
      suppliers: (await supabase.from('suppliers').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
    };
    ok(left.items === 0 && left.warehouses === 0 && left.suppliers === 0, 'cleanup: nothing E2E-STK left in company 51', left);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
