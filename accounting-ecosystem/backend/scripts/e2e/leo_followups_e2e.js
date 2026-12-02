// Leo follow-ups E2E (migration 204) — same middleware chain as server.js, sandboxes only.
//   A. re-open a closed year            → co 61 (cleaned up completely afterwards)
//   B. apply unapplied supplier credit   → co 51 (own fictional supplier; everything voided afterwards)
//   C. purchase analysis net of credits  → co 51 (same supplier)
//   D. company logo save / serve / print → co 51 (logo removed again afterwards)
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');
const JournalService = require(B + '/modules/accounting/services/journalService');
const app = express(); app.use(express.json({ limit: '2mb' }));
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = (userId, companyId, role, sa) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const TODAY = new Date().toISOString().slice(0, 10), TAG = 'E2E-FU-' + Date.now().toString(36);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'); // valid 1x1 PNG

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting`;
  const call = (t, method, path, body, raw) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => raw ? ({ status: r.status, type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer()) }) : ({ status: r.status, body: await r.json().catch(() => ({})) }));

  // ── A. Re-open a year (co 61) ───────────────────────────────────────────────
  const CO_A = 61, FROM = '2026-03-01', TO = '2026-11-30';
  const admin61 = tok(1, CO_A, 'business_owner', true);
  const periodsBefore = (await db.query('SELECT id FROM accounting_periods WHERE company_id = $1', [CO_A])).rows.map(r => r.id);
  const journalsA = [];
  try {
    console.log('A. re-open a closed year (co 61)');
    let r = await call(admin61, 'POST', '/year-end/close', { fromDate: FROM, toDate: TO, financialYearLabel: `${TAG}-A` });
    ok(r.status === 201, `close ${r.status} ${r.body.error || ''}`);
    const closingId = r.body.closingJournalId; journalsA.push(closingId);
    const net = r.body.netIncome;
    const rec = (await db.query(`SELECT id FROM year_end_close_records WHERE company_id = $1 AND financial_year_label = $2`, [CO_A, `${TAG}-A`])).rows[0];
    const plBefore = await call(admin61, 'GET', `/reports/profit-loss?fromDate=${FROM}&toDate=${TO}`);

    try { await JournalService.reverseJournal(closingId, CO_A, 1, 'E2E loose reversal'); ok(false, 'loose reversal of the closing journal should be refused'); }
    catch (e) { ok(/re-open the year/.test(e.message), 'closing journal cannot be reversed on its own'); }

    r = await call(admin61, 'POST', `/year-end/records/${rec.id}/reopen`, { reason: 'no' });
    ok(r.status === 400, 'reason shorter than 5 characters refused');
    r = await call(tok(1, CO_A, 'accountant'), 'POST', `/year-end/records/${rec.id}/reopen`, { reason: 'E2E test re-open' });
    ok(r.status === 403, `non-admin cannot re-open (${r.status})`);

    r = await call(admin61, 'POST', `/year-end/records/${rec.id}/reopen`, { reason: 'E2E test re-open' });
    ok(r.status === 200 && r.body.unlockedPeriods.length >= 1, `re-opened, ${r.body.unlockedPeriods && r.body.unlockedPeriods.length} period(s) unlocked (${r.body.error || ''})`);
    const reopenId = r.body.reopenJournalId; journalsA.push(reopenId);
    const { rows: js } = await db.query(`SELECT id, status, source_type, to_char(date,'YYYY-MM-DD') d, reversal_of_journal_id, reversed_by_journal_id FROM journals WHERE id = ANY($1::int[])`, [[closingId, reopenId]]);
    const cj = js.find(x => x.id === closingId), rj = js.find(x => x.id === reopenId);
    ok(cj.status === 'reversed' && cj.reversed_by_journal_id === reopenId, 'closing journal marked reversed');
    ok(rj.status === 'posted' && rj.source_type === 'year_end_close' && rj.d === TO && rj.reversal_of_journal_id === closingId, 'counter-journal: posted, year_end_close, dated on the year-end');
    const { rows: sums } = await db.query(`SELECT SUM(debit)::numeric d, SUM(credit)::numeric c FROM journal_lines WHERE journal_id = ANY($1::int[])`, [[closingId, reopenId]]);
    ok(Number(sums[0].d) === Number(sums[0].c), 'closing + counter-journal net to zero');
    ok(await JournalService.isPeriodLocked(CO_A, '2026-06-15') === false, 'year is unlocked');
    const st = (await db.query('SELECT status, reopen_reason FROM year_end_close_records WHERE id = $1', [rec.id])).rows[0];
    ok(st.status === 'reopened' && st.reopen_reason === 'E2E test re-open', 'record kept as history: reopened + reason');

    const plAfter = await call(admin61, 'GET', `/reports/profit-loss?fromDate=${FROM}&toDate=${TO}`);
    ok(plAfter.body.totals.netProfit === plBefore.body.totals.netProfit, 'P&L for the year unchanged');
    const bs = await call(admin61, 'GET', `/reports/balance-sheet?asOfDate=${TO}`);
    const re = (bs.body.equity || []).find(e => e.code === '3100');
    ok(bs.body.isBalanced && Math.abs(bs.body.currentYearEarnings - net) < 0.01 && (!re || Math.abs(re.balance) < 0.01),
      `balance sheet: profit back in current year earnings (${bs.body.currentYearEarnings}), retained earnings 0`);

    r = await call(admin61, 'POST', `/year-end/records/${rec.id}/reopen`, { reason: 'again please' });
    ok(r.status === 409, 're-open twice → 409');
    r = await call(admin61, 'GET', `/year-end/preview?fromDate=${FROM}&toDate=${TO}`);
    ok(r.body.canClose === true, 'the re-opened year can be closed again (preview)');
    r = await call(admin61, 'POST', '/year-end/close', { fromDate: FROM, toDate: TO, financialYearLabel: `${TAG}-A2` });
    ok(r.status === 201, `closed again (${r.body.error || 'ok'})`);
    journalsA.push(r.body.closingJournalId);
    r = await call(admin61, 'GET', '/year-end/years');
    ok(r.status === 200 && r.body.records.filter(x => x.status === 'reopened').length === 1, '/years shows the re-open history');
  } catch (e) { fail++; console.log('  ✘ A crashed:', e.stack); }
  finally {
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM year_end_close_records WHERE company_id = $1 AND financial_year_label LIKE $2`, [CO_A, `${TAG}-%`]);
      const ids = journalsA.filter(Boolean);
      if (ids.length) {
        await client.query('UPDATE journals SET reversed_by_journal_id = NULL WHERE id = ANY($1::int[]) AND company_id = $2', [ids, CO_A]);
        await client.query('DELETE FROM journal_lines WHERE journal_id = ANY($1::int[])', [ids]);
        await client.query(`DELETE FROM journals WHERE id = ANY($1::int[]) AND company_id = $2 AND source_type = 'year_end_close' AND reversal_of_journal_id IS NOT NULL`, [ids, CO_A]);
        await client.query(`DELETE FROM journals WHERE id = ANY($1::int[]) AND company_id = $2 AND source_type = 'year_end_close'`, [ids, CO_A]);
      }
      await client.query('DELETE FROM accounting_periods WHERE company_id = $1 AND NOT (id = ANY($2::int[]))', [CO_A, periodsBefore]);
      await client.query('COMMIT');
      const left = (await db.query(`SELECT (SELECT COUNT(*) FROM year_end_close_records WHERE company_id = $1)::int r,
        (SELECT COUNT(*) FROM journals WHERE company_id = $1 AND source_type = 'year_end_close')::int j,
        (SELECT COUNT(*) FROM accounting_periods WHERE company_id = $1)::int p`, [CO_A])).rows[0];
      ok(left.r === 0 && left.j === 0 && left.p === periodsBefore.length, 'A clean-up: co 61 back to how it was');
    } catch (e) { await client.query('ROLLBACK'); fail++; console.log('  ✘ A clean-up failed:', e.message); }
    finally { client.release(); }
  }

  // ── B + C. Supplier credit allocations + purchase analysis (co 51) ───────────
  const CO = 51, owner = tok(36, CO, 'business_owner');
  try {
    console.log('B. apply unapplied supplier credit + C. purchase analysis (co 51)');
    const expenseId = (await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5000' AND is_active`, [CO])).rows[0].id;
    let r = await call(owner, 'POST', '/suppliers', { name: `Fiktiewe Verskaffer ${TAG}` });
    const supplierId = r.body.supplier.id;
    const mkInv = async n => (await call(owner, 'POST', '/suppliers/invoices', { supplierId, invoiceNumber: `${TAG}-INV${n}`, invoiceDate: TODAY, dueDate: TODAY,
      lines: [{ description: 'Stock', accountId: expenseId, quantity: 1, unitPrice: 1000, vatRate: 15 }] })).body.invoice.id;
    const inv1 = await mkInv(1), inv2 = await mkInv(2);
    ok(inv1 && inv2, 'two test invoices of 1150');
    const mkCn = async (n, linked, amount) => {
      const c = await call(owner, 'POST', '/suppliers/credit-notes', { supplierId, sourceInvoiceId: linked || null, creditNoteNumber: `${TAG}-CN${n}`, creditNoteDate: TODAY,
        lines: [{ description: 'Credit', accountId: expenseId, unitPrice: amount, vatRate: 15 }] });
      const id = c.body.creditNote.id; await call(owner, 'POST', `/suppliers/credit-notes/${id}/post`); return id;
    };
    const cn1 = await mkCn(1, inv1, 200);   // 230 applied to inv1
    const cn2 = await mkCn(2, null, 100);   // 115 unapplied
    r = await call(owner, 'GET', `/suppliers/credit-notes/${cn2}`);
    ok(Number(r.body.creditNote.unapplied_amount) === 115, 'unlinked note: 115 unapplied');

    r = await call(tok(38, CO, 'cashier'), 'POST', `/suppliers/credit-notes/${cn2}/apply`, { invoiceId: inv2 });
    ok(r.status === 403, 'bookkeeper cannot apply credit');
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/apply`, { invoiceId: inv2, amount: 200 });
    ok(r.status === 422, 'more than the unapplied credit refused');
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/apply`, { invoiceId: inv2 });
    ok(r.status === 200 && r.body.applied === 115 && r.body.invoiceOwing === 1035 && r.body.unappliedLeft === 0, `115 applied to invoice 2 (owing ${r.body.invoiceOwing})`);
    const i2 = (await db.query('SELECT amount_paid, status FROM supplier_invoices WHERE id = $1', [inv2])).rows[0];
    ok(Number(i2.amount_paid) === 115 && i2.status === 'part_paid', 'invoice 2 part_paid, 115 settled');
    ok(r.body.creditNote.allocations.length === 1 && r.body.creditNote.allocations[0].invoice_id === inv2, 'allocation recorded');
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/apply`, { invoiceId: inv2 });
    ok(r.status === 409, 'nothing left to apply → 409');
    r = await call(owner, 'GET', `/suppliers/${supplierId}`);
    ok(Number(r.body.supplier.balance_owing) === 2300 - 230 - 115, `supplier balance ${r.body.supplier.balance_owing} (2300 − 345)`);
    r = await call(owner, 'GET', '/suppliers/aging');
    const ag = (r.body.aging || []).find(a => a.supplier_id === supplierId);
    ok(ag && ag.total === 1955 && !ag.unapplied_credit, `aged creditors 1955, no unapplied credit left (${ag && ag.total})`);

    // C. purchase analysis: 2000 − 200 − 100 = 1700 ex VAT
    r = await call(owner, 'GET', `/suppliers/purchase-analysis?fromDate=${TODAY}&toDate=${TODAY}`);
    const ps = (r.body.bySupplier || []).find(s => s.supplierId === supplierId);
    ok(ps && ps.spend === 1700 && ps.invoiceCount === 2 && ps.creditNoteCount === 2, `purchase analysis net of credit notes: ${ps && ps.spend}`);
    r = await call(owner, 'GET', `/suppliers/purchase-analysis/pdf?fromDate=${TODAY}&toDate=${TODAY}`, null, true);
    ok(r.status === 200 && /pdf/.test(r.type) && r.buf.slice(0, 4).toString() === '%PDF', 'purchase analysis PDF still works');

    // Void cn2 → its allocation to invoice 2 is taken off
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/void`, { reason: 'E2E' });
    ok(r.status === 200, 'credit note with an allocation voided');
    const i2b = (await db.query('SELECT amount_paid, status FROM supplier_invoices WHERE id = $1', [inv2])).rows[0];
    ok(Number(i2b.amount_paid) === 0 && i2b.status === 'unpaid', 'invoice 2 back to unpaid');
    const allocLeft = (await db.query('SELECT COUNT(*)::int n FROM supplier_credit_note_allocations WHERE credit_note_id = ANY($1::int[])', [[cn2]])).rows[0].n;
    ok(allocLeft === 0, 'allocations of the voided note removed');
    const posted1 = (await db.query('SELECT COUNT(*)::int n FROM supplier_credit_note_allocations WHERE credit_note_id = $1', [cn1])).rows[0].n;
    ok(posted1 === 1, 'the linked note (posted) has its allocation row');

    // clean-up: void cn1, both invoices
    await call(owner, 'POST', `/suppliers/credit-notes/${cn1}/void`, { reason: 'E2E clean-up' });
    for (const id of [inv1, inv2]) await call(owner, 'POST', `/suppliers/invoices/${id}/void`, { reason: 'E2E clean-up' });
    r = await call(owner, 'GET', `/suppliers/${supplierId}`);
    ok(Number(r.body.supplier.balance_owing) === 0, 'B clean-up: supplier owes 0');
  } catch (e) { fail++; console.log('  ✘ B/C crashed:', e.stack); }

  // ── D. Company logo (co 51) ─────────────────────────────────────────────────
  try {
    console.log('D. company logo (co 51)');
    let r = await call(owner, 'GET', `/company/${CO}`);
    ok(r.status === 200 && r.body.hasLogo === false && !('logoData' in r.body), 'no logo yet; the logo is never in the company response');
    r = await call(owner, 'PUT', `/company/${CO}`, { logoData: 'data:image/png;base64,' + Buffer.from('not a png').toString('base64') });
    ok(r.status === 400, 'fake image refused');
    r = await call(owner, 'PUT', `/company/${CO}`, { logoData: 'data:image/png;base64,' + PNG.toString('base64') });
    ok(r.status === 200 && r.body.logo === 'uploaded', 'logo uploaded');
    r = await call(owner, 'GET', `/company/${CO}`);
    ok(r.body.hasLogo === true, 'hasLogo true');
    r = await call(owner, 'GET', `/company/${CO}/logo`, null, true);
    ok(r.status === 200 && r.type === 'image/png' && r.buf.equals(PNG), 'logo served back byte-for-byte');
    r = await call(tok(1, 61, 'business_owner'), 'GET', `/company/${CO}/logo`, null, true);
    ok(r.status === 403, 'another company cannot fetch it');
    const invId = (await db.query(`SELECT id FROM customer_invoices WHERE company_id = $1 AND status NOT IN ('draft','void') ORDER BY id DESC LIMIT 1`, [CO])).rows[0].id;
    r = await call(owner, 'GET', `/customer-invoices/${invId}/pdf`, null, true);
    ok(r.status === 200 && r.buf.toString('latin1').includes('/Subtype /Image'), 'invoice PDF now contains the logo image');
  } catch (e) { fail++; console.log('  ✘ D crashed:', e.stack); }
  finally {
    const r = await call(owner, 'PUT', `/company/${CO}`, { removeLogo: true });
    const after = await call(owner, 'GET', `/company/${CO}`);
    ok(r.status === 200 && after.body.hasLogo === false, 'D clean-up: logo removed again');
  }

  console.log(`\nRESULT ${pass}/${pass + fail}  (co 51 keeps voided test documents tagged ${TAG})`);
  srv.close(); process.exit(fail ? 1 : 0);
})();
