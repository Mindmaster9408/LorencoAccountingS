'use strict';
// E2E — Checkout Charlie void (2026-12-04, audit R2 + R3), sandbox company 51 only.
// Sale → void puts stock back; void after a return is refused; void after cash-up
// is refused; a live sale on a closed session is refused, an offline-sync replay is not.
// Everything it creates is named "E2E-VOID …" and deleted again at the end.
// Run: node scripts/e2e/pos_void_e2e.js
const B = require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const { randomUUID } = require('crypto');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { supabase } = require(B + '/config/database');

const CO = 51;
const TAG = 'E2E-VOID';
const USER = 1; // super user (test bot 45 has no POS app access)
const app = express(); app.use(express.json());
app.use('/api/pos', authenticateToken, requireModule('pos'), require(B + '/modules/pos'));
const T = jwt.sign({ userId: USER, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e1', email: 'e2e1@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); } };
const made = { product: null, till: null, sessions: [], sales: [] };

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/pos`;
  const call = (method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + T, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const stock = async () => (await supabase.from('products').select('stock_quantity').eq('id', made.product).single()).data.stock_quantity;
  const sell = async (sessionId, qty, extra = {}) => {
    const r = await call('POST', '/sales', { items: [{ productId: made.product, quantity: qty }], paymentMethod: 'cash', tillSessionId: sessionId, idempotency_key: randomUUID(), ...extra });
    const id = r.body.saleId || r.body.sale_id || r.body.sale?.id; if (id) made.sales.push(id); return { ...r, id };
  };
  try {
    console.log('0. setup (product with 10 in stock, till, open session)');
    let { data: p, error: pe } = await supabase.from('products').insert({ company_id: CO, product_name: TAG + ' Widget', product_code: TAG + '-' + (Date.now() % 100000), unit_price: 50, stock_quantity: 10, is_active: true }).select().single();
    if (pe) throw new Error('product: ' + pe.message); made.product = p.id;
    const { data: till, error: te } = await supabase.from('tills').insert({ company_id: CO, till_name: TAG + ' Till', till_number: 'E2E' + (Date.now() % 10000), is_active: true }).select().single();
    if (te) throw new Error('till: ' + te.message); made.till = till.id;
    const openSession = async () => {
      const { data, error } = await supabase.from('till_sessions').insert({ company_id: CO, till_id: till.id, user_id: USER, opening_balance: 0, status: 'open', opened_at: new Date().toISOString(), notes: TAG }).select().single();
      if (error) throw new Error('session: ' + error.message); made.sessions.push(data.id); return data.id;
    };
    const s1 = await openSession();
    ok(made.product && made.till && s1, 'product, till and open session created');

    console.log('A. void puts the stock back (R2)');
    let a = await sell(s1, 2);
    ok(a.status === 201 || a.status === 200, 'sale of 2 created', a.body);
    ok(await stock() === 8, 'stock 10 → 8 after the sale');
    let r = await call('POST', `/sales/${a.id}/void`, { reason: TAG + ' wrong item', till_session_id: s1 });
    ok(r.status === 200 && r.body.stock_restored === 1 && r.body.stock_restore_failed === 0, 'void accepted, 1 line restored', r.body);
    ok(await stock() === 10, 'stock back to 10 after the void');
    const { data: adj } = await supabase.from('inventory_adjustments').select('quantity_change, reason, quantity_after').eq('company_id', CO).eq('product_id', made.product).eq('reason', 'sale_void');
    ok(adj && adj.length === 1 && adj[0].quantity_change === 2 && adj[0].quantity_after === 10, 'stock ledger row reason sale_void +2 → 10', adj);
    r = await call('POST', `/sales/${a.id}/void`, { reason: 'again', till_session_id: s1 });
    ok(r.status === 400, 'second void refused (already voided)', r.body);
    ok(await stock() === 10, 'stock still 10 — not restored twice');

    console.log('B. a sale with a return cannot be voided');
    const b = await sell(s1, 3);
    ok(await stock() === 7, 'sale of 3 → stock 7');
    r = await call('POST', `/sales/${b.id}/return`, { reason: TAG + ' one back', refund_method: 'cash', items: [{ product_id: made.product, quantity: 1 }], till_session_id: s1 });
    ok(r.status === 200 || r.status === 201, 'return of 1 accepted', r.body);
    ok(await stock() === 8, 'stock 8 after the return');
    r = await call('POST', `/sales/${b.id}/void`, { reason: 'try void', till_session_id: s1 });
    ok(r.status === 409 && r.body.code === 'HAS_RETURNS', 'void refused: HAS_RETURNS', r.body);
    ok(await stock() === 8, 'stock unchanged at 8');

    console.log('C. void after cash-up is refused (R3)');
    const c = await sell(s1, 1);
    ok(await stock() === 7, 'sale of 1 → stock 7');
    await supabase.from('till_sessions').update({ status: 'cashed_up', closed_at: new Date().toISOString() }).eq('id', s1);
    r = await call('POST', `/sales/${c.id}/void`, { reason: 'late void', till_session_id: s1 });
    ok(r.status === 409 && r.body.code === 'SESSION_CLOSED', 'void refused: SESSION_CLOSED', r.body);
    const { data: cRow } = await supabase.from('sales').select('status').eq('id', c.id).single();
    ok(cRow && cRow.status !== 'voided' && await stock() === 7, 'sale not voided, stock unchanged');

    console.log('D. live sale on a closed session refused; offline-sync replay allowed');
    const d = await sell(s1, 1);
    ok(d.status === 409 && d.body.code === 'SESSION_CLOSED', 'online sale on cashed-up session refused', d.body);
    ok(await stock() === 7, 'stock unchanged');
    const e = await sell(s1, 1, { source: 'offline_sync' });
    ok(e.status === 201 || e.status === 200, 'offline-sync sale on the same session still accepted', e.body);
    ok(await stock() === 6, 'stock 6 after offline sale');
    const s2 = await openSession();
    const f = await sell(s2, 1);
    ok(f.status === 201 || f.status === 200, 'sale on a fresh open session works', f.body);
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.message);
  } finally {
    console.log('Z. cleanup');
    const ids = made.sales.filter(Boolean);
    const del = async (t, col, vals) => { if (!vals.length) return; const { error } = await supabase.from(t).delete().in(col, vals); if (error) console.log('   cleanup', t, error.message); };
    await del('pos_returns', 'original_sale_id', ids);
    await del('sale_payments', 'sale_id', ids);
    await del('sale_items', 'sale_id', ids);
    await del('sales', 'id', ids);
    if (made.product) await del('inventory_adjustments', 'product_id', [made.product]);
    await del('till_sessions', 'id', made.sessions);
    if (made.till) await del('tills', 'id', [made.till]);
    if (made.product) await del('products', 'id', [made.product]);
    srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
