// Historical customer / supplier documents E2E (migration 209) — same middleware chain as server.js,
// sandbox company 51 only (61 used only to prove isolation). Fictional parties only.
// Imports a file, checks preview / confirm rules, the GL staying untouched, immutability,
// statements, aged debtors / creditors, FIFO against a live unallocated receipt, the control
// recon, isolation, then rolls everything back (batches → rolled_back, payment voided,
// created parties deactivated).
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken'), XLSX = require('xlsx');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');
const app = express(); app.use(express.json());
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = (userId, companyId, role) => jwt.sign({ userId, companyId, role, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const CO = 51, OTHER = 61, CUTOVER = '2020-02-29', TODAY = new Date().toISOString().slice(0, 10);
const TAG = 'E2E-HIST-' + Date.now().toString(36).toUpperCase();
const HDR = ['Code', 'Name', 'Date', 'Type', 'Reference', 'Description', 'Amount', 'Due date (optional)'];
const r2 = n => Math.round(n * 100) / 100;

function xlsx(sheets) {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const upload = (t, path, buf, fields) => {
    const fd = new FormData();
    fd.append('file', new Blob([buf]), `${TAG}.xlsx`);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    return fetch(base + path, { method: 'POST', headers: { Authorization: 'Bearer ' + t }, body: fd })
      .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  };
  const owner = tok(36, CO, 'business_owner');
  const bookkeeper = tok(38, CO, 'cashier'); // → bookkeeper: may view, may NOT import / roll back
  const otherOwner = tok(1, OTHER, 'business_owner'); // a user who really has access to 61, so our own tenant scoping is tested
  const noAccess = tok(36, OTHER, 'business_owner');   // user 36 has no access to 61 → refused at the door
  const created = { batches: [], customers: [], suppliers: [], paymentId: null };
  const H = '/historical-party-documents';
  const journalCount = async () => (await db.query('SELECT COUNT(*)::int n, COALESCE(SUM(jl.debit),0)::numeric d FROM journals j LEFT JOIN journal_lines jl ON jl.journal_id = j.id WHERE j.company_id = $1', [CO])).rows[0];

  try {
    // Leftover active batch from an aborted earlier run would block this one
    const { rows: stale } = await db.query(`SELECT id FROM historical_party_batches WHERE company_id = $1 AND status = 'active'`, [CO]);
    for (const s of stale) await call(owner, 'POST', `${H}/batches/${s.id}/rollback`, { reason: 'E2E: stale batch from an earlier run' });

    // ── Template + context ─────────────────────────────────────────────────
    let res = await fetch(base + H + '/template', { headers: { Authorization: 'Bearer ' + bookkeeper } });
    const tpl = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
    ok(res.status === 200 && ['Instructions', 'Customers', 'Suppliers'].every(n => tpl.SheetNames.includes(n)), 'template downloads (bookkeeper may view): Instructions, Customers, Suppliers');
    let r = await call(owner, 'GET', H + '/context');
    ok(r.status === 200 && Array.isArray(r.body.batches), 'context loads');

    // ── Control balances at cutover (to build a file that matches AR exactly) ──
    const ctl = async (code) => {
      const { rows } = await db.query(`SELECT COALESCE(SUM(jl.debit),0) d, COALESCE(SUM(jl.credit),0) c FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
        JOIN accounts a ON a.id = jl.account_id WHERE j.company_id = $1 AND j.status IN ('posted','reversed') AND j.date <= $2 AND a.code = $3`, [CO, CUTOVER, code]);
      return { d: Number(rows[0].d), c: Number(rows[0].c) };
    };
    const ar = await ctl('1100'), ap = await ctl('2000');
    const ctlAR = r2(ar.d - ar.c), ctlAP = r2(ap.c - ap.d);
    console.log(`  · control on ${CUTOVER}: AR ${ctlAR}, AP ${ctlAP}`);

    const A = `${TAG}-A`, Bc = `${TAG}-B`, nameC = `Fiktiewe Klant C ${TAG}`, S1 = `${TAG}-S1`;
    const custRows = [
      [A, `Fiktiewe Klant A ${TAG}`, '2019-03-15', 'Invoice', 'INV1', 'Goods', 1000, '2019-04-14'],
      [A, `Fiktiewe Klant A ${TAG}`, '15/04/2019', 'Receipt', 'EFT', '', 1000, null],
      [A, `Fiktiewe Klant A ${TAG}`, '2019-11-20', 'Faktuur', 'INV2', '', '2 300,00', null],
      [A, `Fiktiewe Klant A ${TAG}`, '2020-01-05', 'Credit note', 'CN1', 'Discount', 300, null],
      [A, `Fiktiewe Klant A ${TAG}`, '2020-02-20', 'Invoice', 'INV3', '', 500, null],
      [Bc, `Fiktiewe Klant B ${TAG}`, '2019-06-01', 'Invoice', 'INV9', '', 800, null],
      [Bc, `Fiktiewe Klant B ${TAG}`, '2019-07-01', 'Payment', 'EFT', '', 1000, null],
      [null, nameC, '2020-02-01', 'Invoice', 'C1', '', 100, null],
    ];
    const balancing = r2(ctlAR - (2500 - 200 + 100));
    if (Math.abs(balancing) >= 0.01) custRows.push([null, nameC, CUTOVER, 'Adjustment', 'BAL', 'Balancing to the TB', balancing, null]);
    const supRows = [
      [S1, `Fiktiewe Verskaffer ${TAG}`, '2019-08-01', 'Invoice', 'SINV1', '', 5000, '2019-08-31'],
      [S1, `Fiktiewe Verskaffer ${TAG}`, '2019-09-01', 'Payment', 'EFT', '', 2000, null],
    ];
    const good = xlsx({ Customers: [HDR, ...custRows], Suppliers: [HDR, ...supRows] });

    // ── Preview: errors ────────────────────────────────────────────────────
    const bad = xlsx({ Customers: [HDR, [A, 'X', '2020-03-01', 'Invoice', '', '', 10], [A, 'X', '31/02/2019', 'Invoice', '', '', 10], [A, 'X', '2019-01-01', 'Quote', '', '', 10]] });
    r = await upload(owner, H + '/preview', bad, { cutoverDate: CUTOVER, createMissing: true });
    ok(r.status === 200 && r.body.parties.customer.errors.map(e => e.row).join() === '2,3,4' && !r.body.parties.customer.canConfirm,
      'preview: rows 2 (after cutover), 3 (bad date), 4 (bad type) rejected, cannot confirm');
    r = await upload(owner, H + '/preview', good, { cutoverDate: 'nonsense' });
    ok(r.status === 400, 'preview without a valid cutover date → 400');
    r = await upload(bookkeeper, H + '/preview', good, { cutoverDate: CUTOVER });
    ok(r.status === 403, 'bookkeeper cannot import (403)');

    // ── Preview: unknown parties, then create-missing ──────────────────────
    r = await upload(owner, H + '/preview', good, { cutoverDate: CUTOVER, createMissing: false });
    ok(r.status === 200 && r.body.parties.customer.unknownParties.length === 3 && !r.body.parties.customer.canConfirm, 'unknown customers block without "create missing"');
    const before = await journalCount();
    r = await upload(owner, H + '/preview', good, { cutoverDate: CUTOVER, createMissing: true });
    const pv = r.body, pc = pv.parties && pv.parties.customer, ps = pv.parties && pv.parties.supplier;
    ok(r.status === 200 && pc.canConfirm && ps.canConfirm, 'preview with create-missing: customers + suppliers can be confirmed');
    ok(pc.documentCount === custRows.length && pc.partyCount === 3 && pc.totalBalance === ctlAR, `customers: ${pc.documentCount} docs, 3 parties, total = control AR ${ctlAR}`);
    ok(pc.controlDifference === 0 && pc.needsAcknowledgement === false, 'customers match the control account → no acknowledgement needed');
    const pa = pc.parties.find(p => p.code === A);
    ok(pa && pa.balance === 2500 && pa.openInvoices === 2 && pa.isNew, 'customer A: balance 2500, 2 open invoices (FIFO), new');
    ok(pc.parties.find(p => p.code === Bc).unappliedCredit === 200, 'customer B: overpaid → 200 credit');
    ok(ps.totalBalance === 3000 && ps.needsAcknowledgement === (Math.abs(ctlAP - 3000) >= 0.01), `suppliers: total 3000 vs control ${ctlAP} → acknowledgement ${ps.needsAcknowledgement}`);
    ok(/^[0-9a-f]{64}$/.test(pv.sha256), 'file fingerprint (sha256) returned');

    // Recon before (as at cutover)
    r = await call(owner, 'GET', `/reports/control-account-reconciliation?asAt=${CUTOVER}`);
    const recBefore = r.body;

    // ── Confirm rules ──────────────────────────────────────────────────────
    r = await upload(owner, H + '/confirm', good, { cutoverDate: CUTOVER, createMissing: true, expectedSha256: 'f'.repeat(64) });
    ok(r.status === 409, 'confirm with another file fingerprint → 409');
    if (ps.needsAcknowledgement) {
      r = await upload(owner, H + '/confirm', good, { cutoverDate: CUTOVER, createMissing: true, expectedSha256: pv.sha256, partyTypes: 'supplier' });
      ok(r.status === 409 && /accept the difference/.test(r.body.error), 'supplier difference not acknowledged → 409');
    }
    r = await upload(owner, H + '/confirm', good, { cutoverDate: CUTOVER, createMissing: true, expectedSha256: pv.sha256, partyTypes: 'customer,supplier', acknowledgeDifference: true });
    ok(r.status === 201 && r.body.batches.length === 2, `confirmed: 2 batches (${r.body.error || ''})`);
    for (const b of r.body.batches || []) created.batches.push(b.id);
    const cb = (r.body.batches || []).find(b => b.partyType === 'customer') || {};
    ok(cb.newParties === 3 && cb.documentCount === custRows.length, 'customer batch: 3 customers created, all documents saved');
    const after = await journalCount();
    ok(after.n === before.n && Number(after.d) === Number(before.d), 'GL untouched: no journal or journal line added by the import');

    const { rows: cust } = await db.query(`SELECT id, customer_number, name FROM customers WHERE company_id = $1 AND (customer_number LIKE $2 OR name = $3)`, [CO, TAG + '%', nameC]);
    created.customers = cust.map(c => c.id);
    const idA = (cust.find(c => c.customer_number === A) || {}).id, idB = (cust.find(c => c.customer_number === Bc) || {}).id;
    const { rows: sup } = await db.query(`SELECT id FROM suppliers WHERE company_id = $1 AND supplier_code = $2`, [CO, S1]);
    created.suppliers = sup.map(s => s.id);
    ok(idA && idB && cust.length === 3 && sup.length === 1, 'parties exist in Leo (customer code = customer_number, supplier code kept)');

    // ── Second import while active → blocked ───────────────────────────────
    r = await upload(owner, H + '/confirm', good, { cutoverDate: CUTOVER, createMissing: true, acknowledgeDifference: true });
    ok(r.status === 422 && /active import already exists/.test(r.body.error), 'second import while one is active → 422');

    // ── Immutability (DB triggers) ─────────────────────────────────────────
    const rejects = async (sql, params) => { try { await db.query(sql, params); return false; } catch (e) { return true; } };
    ok(await rejects('UPDATE historical_party_documents SET amount = amount + 1 WHERE batch_id = $1', [cb.id]), 'DB: a historical document cannot be changed');
    ok(await rejects('DELETE FROM historical_party_documents WHERE batch_id = $1', [cb.id]), 'DB: a historical document cannot be deleted');
    ok(await rejects('UPDATE historical_party_batches SET total_balance = 0 WHERE id = $1', [cb.id]), 'DB: batch figures cannot change');
    ok(await rejects('DELETE FROM historical_party_batches WHERE id = $1', [cb.id]), 'DB: a batch cannot be deleted');
    ok(await rejects(`INSERT INTO historical_party_documents (batch_id, company_id, party_type, customer_id, doc_date, doc_type, amount) VALUES ($1,$2,'customer',$3,'2020-03-15','invoice',10)`, [cb.id, CO, idA]),
      'DB: a document dated after the cutover is refused');
    ok(await rejects(`INSERT INTO historical_party_documents (batch_id, company_id, party_type, customer_id, doc_date, doc_type, amount) VALUES ($1,$2,'customer',$3,'2019-03-15','receipt',10)`, [cb.id, CO, idA]),
      'DB: a receipt with a positive amount is refused');

    // ── Statement ──────────────────────────────────────────────────────────
    r = await call(owner, 'GET', `/customer-statements/${idA}/statement?periodStart=2019-01-01&periodEnd=${TODAY}`);
    const st = r.body;
    ok(r.status === 200 && st.movements.filter(m => m.historical).length === 5 && st.closingBalance === 2500, 'statement A from 2019: 5 historical lines, closing 2500');
    ok(st.movements[1].type === 'payment' && st.movements[3].type === 'credit_note' && st.movements[1].amount === -1000, 'receipt shows as payment (−1000), credit note as credit note');
    r = await call(owner, 'GET', `/customer-statements/${idA}/statement?periodStart=2020-03-01&periodEnd=${TODAY}`);
    ok(r.body.openingBalance === 2500 && r.body.movements.length === 0, 'statement from after cutover: history is the opening balance (2500)');
    r = await call(owner, 'GET', `/supplier-statements/${created.suppliers[0]}/statement?periodStart=2019-01-01&periodEnd=${TODAY}`);
    ok(r.status === 200 && r.body.closingBalance === 3000 && r.body.movements.length === 2, 'supplier statement: 2 historical lines, closing 3000');

    // ── Aged debtors / creditors ───────────────────────────────────────────
    r = await call(owner, 'GET', `/customer-invoices/aging?asAt=${CUTOVER}&customerId=${idA}`);
    let eA = (r.body.customers || [])[0] || {};
    ok(eA.total === 2500 && eA.days90plus === 2000 && eA.days30 === 500 && eA.invoiceCount === 2, 'aged debtors at cutover, A: 2000 >90 days (INV2), 500 in 30 days (INV3)');
    r = await call(owner, 'GET', `/customer-invoices/aging?asAt=${CUTOVER}&customerId=${idB}`);
    const eB = (r.body.customers || [])[0] || {};
    ok(eB.total === -200 && eB.current === -200, 'aged debtors, B: historical overpayment shows as −200 credit');
    r = await call(owner, 'GET', '/suppliers/aging');
    const eS = (r.body.aging || []).find(s => s.supplier_id === created.suppliers[0]) || {};
    ok(eS.total === 3000 && eS.days90plus === 3000, 'aged creditors: supplier 3000 >90 days');

    // ── Recon as at cutover: sub-ledger now includes the history ──────────
    r = await call(owner, 'GET', `/reports/control-account-reconciliation?asAt=${CUTOVER}`);
    const rec = r.body;
    ok(r2(rec.ar.subledgerBalance - recBefore.ar.subledgerBalance) === ctlAR && r2(recBefore.ar.difference - rec.ar.difference) === ctlAR,
      `recon AR: sub-ledger +${ctlAR} (history), difference reduced by the same`);
    ok(r2(rec.ap.subledgerBalance - recBefore.ap.subledgerBalance) === 3000, 'recon AP: sub-ledger +3000 (history)');
    ok((rec.ar.details || []).some(d => d.customerId === idA && d.historical === 2500), 'recon AR detail lists customer A with historical 2500');

    // ── Live unallocated receipt after cutover settles the oldest history (FIFO) ──
    r = await call(owner, 'POST', '/customer-invoices/payments', { customerId: idA, customerName: `Fiktiewe Klant A ${TAG}`, paymentDate: TODAY,
      paymentMethod: 'bank_transfer', reference: TAG, amount: 2100, bankLedgerAccountId: 489 });
    created.paymentId = r.body.payment && r.body.payment.id;
    ok(r.status === 201 || r.status === 200, `live unallocated receipt 2100 recorded (${r.body.error || ''})`);
    r = await call(owner, 'GET', `/customer-invoices/aging?asAt=${TODAY}&customerId=${idA}`);
    eA = (r.body.customers || [])[0] || {};
    ok(eA.total === 400 && eA.invoiceCount === 1, 'aged debtors today, A: INV2 settled, INV3 400 left (FIFO)');
    r = await call(owner, 'GET', `/customer-statements/${idA}/statement?periodStart=2019-01-01&periodEnd=${TODAY}`);
    ok(r.body.closingBalance === 400, 'statement A: 2500 − 2100 = 400');
    r = await call(owner, 'POST', `/customer-invoices/payments/${created.paymentId}/void`, { reason: 'E2E cleanup' });
    ok(r.status === 200, `live receipt voided (${r.body.error || ''})`);
    created.paymentId = null;
    r = await call(owner, 'GET', `/customer-invoices/aging?asAt=${TODAY}&customerId=${idA}`);
    ok(((r.body.customers || [])[0] || {}).total === 2500, 'after the void, A is back to 2500');

    // ── Isolation ──────────────────────────────────────────────────────────
    r = await call(noAccess, 'GET', H + '/context');
    ok(r.status === 403, 'a user without access to company 61 is refused (403)');
    r = await call(otherOwner, 'GET', `/customer-statements/${idA}/statement?periodStart=2019-01-01&periodEnd=${TODAY}`);
    ok(r.status === 404, 'company 61 cannot see company 51 customer statement (404)');
    r = await call(otherOwner, 'GET', H + '/context');
    ok(r.status === 200 && !(r.body.batches || []).some(b => created.batches.includes(b.id)), 'company 61 does not see company 51 batches');
    r = await call(otherOwner, 'GET', `${H}/batches/${cb.id}/documents`);
    ok(r.status === 404, 'company 61 cannot read company 51 batch documents');
    r = await call(otherOwner, 'POST', `${H}/batches/${cb.id}/rollback`, { reason: 'not mine' });
    ok(r.status === 404, 'company 61 cannot roll back company 51 batch');

    // ── View + rollback ────────────────────────────────────────────────────
    r = await call(bookkeeper, 'GET', `${H}/batches/${cb.id}/documents`);
    ok(r.status === 200 && r.body.documents.length === custRows.length, 'bookkeeper can view the imported documents');
    r = await call(bookkeeper, 'POST', `${H}/batches/${cb.id}/rollback`, { reason: 'try' });
    ok(r.status === 403, 'bookkeeper cannot roll back (403)');
    r = await call(owner, 'POST', `${H}/batches/${cb.id}/rollback`, { reason: '' });
    ok(r.status === 400, 'roll back without a reason → 400');
    for (const id of created.batches) {
      r = await call(owner, 'POST', `${H}/batches/${id}/rollback`, { reason: `E2E ${TAG} cleanup` });
      ok(r.status === 200, `batch ${id} rolled back`);
    }
    r = await call(owner, 'POST', `${H}/batches/${cb.id}/rollback`, { reason: 'again' });
    ok(r.status === 404, 'rolling back twice → 404');
    const { rows: kept } = await db.query('SELECT COUNT(*)::int n FROM historical_party_documents WHERE batch_id = $1', [cb.id]);
    ok(kept[0].n === custRows.length, 'rolled-back documents are kept (audit), not deleted');
    const { rows: audit } = await db.query(`SELECT action_type FROM accounting_audit_log WHERE company_id = $1 AND entity_type = 'historical_party_batch' AND entity_id = $2`, [CO, String(cb.id)]);
    ok(audit.some(a => a.action_type === 'HISTORICAL_DOCS_IMPORTED') && audit.some(a => a.action_type === 'HISTORICAL_DOCS_ROLLED_BACK'), 'audit log has import + rollback');

    r = await call(owner, 'GET', `/customer-statements/${idA}/statement?periodStart=2019-01-01&periodEnd=${TODAY}`);
    ok(r.body.closingBalance === 0 && !r.body.movements.some(m => m.historical), 'after rollback: statement A has no history');
    r = await call(owner, 'GET', `/customer-invoices/aging?asAt=${CUTOVER}&customerId=${idA}`);
    ok((r.body.customers || []).length === 0, 'after rollback: A not in aged debtors');
    r = await call(owner, 'GET', `/reports/control-account-reconciliation?asAt=${CUTOVER}`);
    ok(r.body.ar.subledgerBalance === recBefore.ar.subledgerBalance && r.body.ap.subledgerBalance === recBefore.ap.subledgerBalance, 'after rollback: recon back to before');
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.stack || err.message);
  } finally {
    try {
      if (created.paymentId) await call(owner, 'POST', `/customer-invoices/payments/${created.paymentId}/void`, { reason: 'E2E cleanup' });
      for (const id of created.batches) {
        await db.query(`UPDATE historical_party_batches SET status = 'rolled_back', rolled_back_at = NOW(), rollback_reason = 'E2E cleanup' WHERE id = $1 AND status = 'active'`, [id]);
      }
      if (created.customers.length) await db.query('UPDATE customers SET is_active = false WHERE id = ANY($1::int[]) AND company_id = $2', [created.customers, CO]);
      if (created.suppliers.length) await db.query('UPDATE suppliers SET is_active = false WHERE id = ANY($1::int[]) AND company_id = $2', [created.suppliers, CO]);
    } catch (e) { console.log('  ! cleanup:', e.message); }
    console.log(`\n${pass} passed, ${fail} failed`);
    srv.close(); process.exit(fail ? 1 : 0);
  }
})();
