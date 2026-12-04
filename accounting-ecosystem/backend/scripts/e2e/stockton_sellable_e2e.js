'use strict';
// E2E — Stockton sellable round (2026-12-04), sandbox company 51 only.
// Opening stock through the stock ledger, CSV import (check → import → re-import
// is safe), PO receive stops cleanly when a stock update fails (forced in-process
// for one item), company name for the header badge.
// Everything it creates is named "E2E-SELL …" and deleted again at the end.
// Run: node scripts/e2e/stockton_sellable_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51;
const TAG = 'E2E-SELL';
const app = express(); app.use(express.json({ limit: '5mb' }));
app.use('/api/inventory', authenticateToken, require(B + '/modules/inventory'));
const T = jwt.sign({ userId: 1, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e1', email: 'e2e1@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); } };
const near = (a, b) => Math.abs(parseFloat(a) - parseFloat(b)) < 0.005;
const created = { warehouses: [], items: [], supplier: null, pos: [] };

// Force adjust_inventory_stock to fail for one item id (in-process only).
let failItemId = null;
const realRpc = supabase.rpc.bind(supabase);
supabase.rpc = (fn, args, ...rest) => {
  if (fn === 'adjust_inventory_stock' && failItemId && args && args.p_item_id === failItemId) {
    return Promise.resolve({ data: null, error: { message: 'forced E2E failure' } });
  }
  return realRpc(fn, args, ...rest);
};

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/inventory`;
  const call = (method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + T, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const item = async id => (await supabase.from('inventory_items').select('current_stock, average_cost').eq('id', id).single()).data;
  const whQty = async (id, wh) => { const { data } = await supabase.from('inventory_stock_locations').select('quantity_on_hand').eq('company_id', CO).eq('item_id', id).eq('warehouse_id', wh).is('location_id', null); return (data || []).reduce((t, x) => t + parseFloat(x.quantity_on_hand), 0); };
  const sfx = Date.now() % 100000;
  try {
    console.log('0. setup');
    let r = await call('POST', '/warehouses', { name: TAG + ' Store', warehouse_code: 'ES' + sfx });
    const wh = r.body.warehouse?.id; created.warehouses.push(wh);
    ok(wh, 'warehouse created', r.body);
    r = await call('GET', '/settings');
    ok(r.status === 200 && typeof r.body.settings.company_name === 'string' && r.body.settings.company_name.length > 0, 'settings carry the company name for the header badge', r.body.settings);

    console.log('A. opening stock goes through the stock ledger');
    r = await call('POST', '/items', { name: TAG + ' Flour', sku: TAG + '-FLR-' + sfx, unit: 'kg', item_type: 'raw_material', cost_price: '12.50', current_stock: '20', warehouse_id: wh });
    const flour = r.body.item?.id; if (flour) created.items.push(flour);
    ok(r.status === 201 && near(r.body.item.current_stock, 20), 'item created with opening stock 20', r.body);
    let it = await item(flour);
    ok(near(it.average_cost, 12.5), 'average cost 12.50 from the opening stock', it);
    const { data: mv } = await supabase.from('stock_movements').select('movement_type, quantity, warehouse_id, reference').eq('company_id', CO).eq('item_id', flour);
    ok(mv && mv.length === 1 && mv[0].warehouse_id === wh && mv[0].reference === 'Opening stock', 'one stock movement, in the chosen warehouse', mv);
    const { data: svm } = await supabase.from('stock_valuation_movements').select('source_type, qty, total_cost').eq('item_id', flour);
    ok(svm && svm.length === 1 && svm[0].source_type === 'opening_stock' && near(svm[0].total_cost, 250), 'valuation row opening_stock R250.00 (Leo link sees it)', svm);
    ok(near(await whQty(flour, wh), 20), 'per-warehouse stock 20');
    r = await call('POST', '/items', { name: TAG + ' Bad', current_stock: '-1' });
    ok(r.status === 400, 'negative opening stock refused', r.body);
    r = await call('POST', '/items', { name: TAG + ' Zero', sku: TAG + '-Z-' + sfx });
    if (r.body.item) created.items.push(r.body.item.id);
    ok(r.status === 201 && near(r.body.item.current_stock, 0), 'item without opening stock still works');

    console.log('B. CSV import — check, import, re-import');
    const rows = [
      { Name: TAG + ' Sugar', SKU: TAG + '-SUG-' + sfx, 'Cost Price': '22,00', 'Opening Stock': '5', Warehouse: 'ES' + sfx, 'Item Type': 'raw material' },
      { Name: TAG + ' Bread', SKU: TAG + '-BRD-' + sfx, 'Sell Price': '15.99', Unit: 'unit' },
      { Name: TAG + ' Ghost', SKU: TAG + '-GH-' + sfx, Warehouse: 'Nowhere' },
      { Name: TAG + ' Flour again', SKU: TAG + '-FLR-' + sfx },
    ];
    r = await call('POST', '/items/import', { rows });
    ok(r.status === 200 && r.body.dry_run === true && r.body.ok_count === 2 && r.body.error_count === 2 && r.body.opening_stock_rows === 1, 'check: 2 ok, 2 refused (unknown warehouse, existing SKU)', r.body);
    const { count: before } = await supabase.from('inventory_items').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%');
    ok(before === 2, 'check wrote nothing');
    r = await call('POST', '/items/import', { rows, dry_run: false });
    (r.body.created || []).forEach(c => created.items.push(c.id));
    ok(r.status === 201 && r.body.created_count === 2 && r.body.error_count === 2, 'import: 2 created, 2 skipped', r.body);
    const sugar = (r.body.created || []).find(c => c.name === TAG + ' Sugar')?.id;
    it = sugar && await item(sugar);
    ok(it && near(it.current_stock, 5) && near(it.average_cost, 22), 'imported Sugar: 5 in stock at R22.00', it);
    ok(near(await whQty(sugar, wh), 5), 'imported opening stock sits in the named warehouse');
    r = await call('POST', '/items/import', { rows, dry_run: false });
    ok(r.status === 400 && r.body.created_count === 0 && r.body.error_count === 4, 'importing the same file again creates nothing', r.body);
    r = await call('POST', '/items/import', { rows: [] });
    ok(r.status === 400, 'empty import refused');

    console.log('C. PO receive stops cleanly when a stock update fails');
    r = await call('POST', '/suppliers', { name: TAG + ' Supplier' });
    created.supplier = r.body.supplier?.id;
    r = await call('POST', '/purchase-orders', { supplier_id: created.supplier, lines: [{ item_id: flour, quantity: 10, unit_cost: 12.5 }, { item_id: sugar, quantity: 4, unit_cost: 22 }] });
    const po = r.body.purchase_order; if (po) created.pos.push(po.id);
    ok(r.status === 201, 'PO with flour 10 + sugar 4', r.body);
    await call('POST', `/purchase-orders/${po.id}/approve`);
    r = await call('GET', '/purchase-orders/' + po.id);
    const lines = r.body.purchase_order.lines;
    const lf = lines.find(l => l.inventory_items.id === flour), ls = lines.find(l => l.inventory_items.id === sugar);
    failItemId = sugar;
    r = await call('POST', `/purchase-orders/${po.id}/receive`, { lines: [{ po_item_id: lf.id, received_qty: 10 }, { po_item_id: ls.id, received_qty: 4 }] });
    ok(r.status === 200 && r.body.partial === true && r.body.lines_processed === 1 && r.body.lines_requested === 2 && r.body.failed_line && /forced/.test(r.body.failed_line.error), 'receive reports partial: 1 of 2 lines, sugar failed', r.body);
    ok(near((await item(flour)).current_stock, 30) && near((await item(sugar)).current_stock, 5), 'flour 20 → 30, sugar unchanged at 5');
    r = await call('GET', '/purchase-orders/' + po.id);
    const l2 = r.body.purchase_order.lines;
    ok(near(l2.find(l => l.id === lf.id).received_qty, 10) && near(l2.find(l => l.id === ls.id).received_qty, 0) && r.body.purchase_order.status === 'partial_receipt', 'PO: flour received 10, sugar still open, status partial', l2.map(l => l.received_qty));
    const { data: rc } = await supabase.from('purchase_receipts').select('id, total_value').eq('po_id', po.id);
    ok(rc && rc.length === 1 && near(rc[0].total_value, 125), 'receipt total = only the booked line (R125.00)', rc);
    r = await call('POST', `/purchase-orders/${po.id}/receive`, { lines: [{ po_item_id: ls.id, received_qty: 4 }] });
    ok(r.status === 500 && /Nothing was received/.test(r.body.error), 'all lines failing → error, nothing booked', r.body);
    const { data: rc2 } = await supabase.from('purchase_receipts').select('id').eq('po_id', po.id);
    ok(rc2.length === 1, 'no empty receipt header left behind');
    failItemId = null;
    r = await call('POST', `/purchase-orders/${po.id}/receive`, { lines: [{ po_item_id: ls.id, received_qty: 4 }] });
    ok(r.status === 200 && !r.body.partial && r.body.status === 'fully_received', 'retry books sugar — PO fully received', r.body);
    ok(near((await item(flour)).current_stock, 30) && near((await item(sugar)).current_stock, 9), 'flour still 30 (not doubled), sugar 9');
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.message);
  } finally {
    failItemId = null;
    console.log('Z. cleanup');
    const items = created.items.filter(Boolean);
    const del = async (t, col, vals) => { if (!vals.length) return; const { error } = await supabase.from(t).delete().in(col, vals); if (error) console.log('   cleanup', t, error.message); };
    const { data: rcpts } = created.pos.length ? await supabase.from('purchase_receipts').select('id').in('po_id', created.pos) : { data: [] };
    await del('purchase_receipt_lines', 'receipt_id', (rcpts || []).map(x => x.id));
    await del('purchase_receipts', 'po_id', created.pos);
    await del('purchase_orders', 'id', created.pos);
    for (const t of ['stock_valuation_movements', 'inventory_cost_layers', 'item_cost_history', 'inventory_stock_locations', 'supplier_item_history', 'stock_movements']) await del(t, 'item_id', items);
    await del('inventory_items', 'id', items);
    if (created.supplier) await del('suppliers', 'id', [created.supplier]);
    await del('warehouse_locations', 'warehouse_id', created.warehouses.filter(Boolean));
    await del('warehouses', 'id', created.warehouses.filter(Boolean));
    const left = {
      items: (await supabase.from('inventory_items').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
      warehouses: (await supabase.from('warehouses').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
      suppliers: (await supabase.from('suppliers').select('id', { count: 'exact', head: true }).eq('company_id', CO).like('name', TAG + '%')).count,
    };
    ok(left.items === 0 && left.warehouses === 0 && left.suppliers === 0, 'cleanup: nothing E2E-SELL left in company 51', left);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
