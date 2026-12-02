// Supplier credit notes E2E (migration 203) — same middleware chain as server.js, sandbox company 51 only.
// Creates its own supplier + invoice (fictional), runs every credit-note path, then voids
// everything it created (credit notes, invoice) so the supplier owes 0 and the GL nets to zero.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');
const app = express(); app.use(express.json());
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = (userId, companyId, role) => jwt.sign({ userId, companyId, role, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const CO = 51, DATE = new Date().toISOString().slice(0, 10), TAG = 'E2E-SCN-' + Date.now().toString(36);

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const owner = tok(36, CO, 'business_owner');
  const cashier = tok(38, CO, 'cashier'); // → bookkeeper: may create, may NOT post/void
  const cleanup = { notes: [], invoiceId: null };
  const balanced = async jid => {
    const { rows } = await db.query('SELECT SUM(debit)::numeric d, SUM(credit)::numeric c FROM journal_lines WHERE journal_id = $1', [jid]);
    return Number(rows[0].d) === Number(rows[0].c) && Number(rows[0].d) > 0;
  };
  try {
    const { rows: acc } = await db.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = '5000' AND is_active`, [CO]);
    const expenseId = acc[0].id;

    // Fictional supplier + invoice 1000 + 15% VAT = 1150
    let r = await call(owner, 'POST', '/suppliers', { name: `Fiktiewe Verskaffer ${TAG}` });
    const supplierId = (r.body.supplier || r.body).id;
    ok(r.status === 201 && supplierId, 'test supplier created');
    r = await call(owner, 'POST', '/suppliers/invoices', { supplierId, invoiceNumber: `${TAG}-INV`, invoiceDate: DATE, dueDate: DATE,
      lines: [{ description: 'Stock', accountId: expenseId, quantity: 1, unitPrice: 1000, vatRate: 15 }] });
    const invoiceId = r.body.invoice && r.body.invoice.id; cleanup.invoiceId = invoiceId;
    ok(r.status === 201 && Number(r.body.invoice.total_amount) === 1150, 'supplier invoice 1150 created');

    // Prefill from invoice
    r = await call(owner, 'GET', `/suppliers/credit-notes/from-invoice/${invoiceId}`);
    ok(r.status === 200 && r.body.draft.canStillCredit === 1150 && r.body.draft.lines.length === 1, 'prefill from invoice: full credit, 1 line');

    // Draft linked: 200 + VAT = 230
    const body = { supplierId, sourceInvoiceId: invoiceId, creditNoteNumber: `${TAG}-CN1`, creditNoteDate: DATE, reason: 'Returned',
      lines: [{ description: 'Returned stock', accountId: expenseId, quantity: 1, unitPrice: 200, vatRate: 15 }] };
    r = await call(cashier, 'POST', '/suppliers/credit-notes', body);
    const cn1 = r.body.creditNote && r.body.creditNote.id; cleanup.notes.push(cn1);
    ok(r.status === 201 && Number(r.body.creditNote.total_inc_vat) === 230 && r.body.creditNote.status === 'draft', 'bookkeeper can create a draft (230)');
    r = await call(owner, 'POST', '/suppliers/credit-notes', body);
    ok(r.status === 409, 'same supplier + number again → 409');
    r = await call(cashier, 'POST', `/suppliers/credit-notes/${cn1}/post`);
    ok(r.status === 403, 'bookkeeper cannot post (403)');

    r = await call(owner, 'PUT', `/suppliers/credit-notes/${cn1}`, { ...body, lines: [{ ...body.lines[0], unitPrice: 200 }], reason: 'Returned (edited)' });
    ok(r.status === 200 && r.body.creditNote.reason === 'Returned (edited)', 'draft can be edited');

    // Post → applied 230 to invoice
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn1}/post`);
    ok(r.status === 200 && r.body.applied === 230 && r.body.unapplied === 0, `posted: 230 applied (${r.body.error || ''})`);
    const j1 = r.body.journalId;
    ok(await balanced(j1), 'credit note journal balanced');
    const { rows: jl } = await db.query(`SELECT a.code, jl.debit, jl.credit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE jl.journal_id = $1 ORDER BY jl.id`, [j1]);
    ok(jl.some(l => l.code === '2000' && Number(l.debit) === 230) && jl.some(l => l.code === '1400' && Number(l.credit) === 30) &&
       jl.some(l => l.code === '5000' && Number(l.credit) === 200), 'GL: DR creditors 230, CR cost 200, CR VAT input 30');
    let inv = (await db.query('SELECT amount_paid, status FROM supplier_invoices WHERE id = $1', [invoiceId])).rows[0];
    ok(Number(inv.amount_paid) === 230 && inv.status === 'part_paid', 'invoice: 230 settled, part_paid (owing 920)');
    r = await call(owner, 'PUT', `/suppliers/credit-notes/${cn1}`, body);
    ok(r.status === 409, 'a posted credit note cannot be edited');

    // Over-credit refused (only 920 left to credit)
    const big = { ...body, creditNoteNumber: `${TAG}-CN2`, lines: [{ ...body.lines[0], unitPrice: 900 }] }; // 1035
    r = await call(owner, 'POST', '/suppliers/credit-notes', big);
    const cn2 = r.body.creditNote && r.body.creditNote.id; cleanup.notes.push(cn2);
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/post`);
    ok(r.status === 422 && /exceed the invoice total/.test(r.body.error), 'credit beyond the invoice total refused (422)');
    const { rows: noJ } = await db.query(`SELECT COUNT(*)::int n FROM journals WHERE company_id = $1 AND reference = $2 AND source_type = 'supplier_credit_note'`, [CO, `${TAG}-CN2`]);
    ok(noJ[0].n === 0, 'refused post wrote no journal');

    // Unlinked credit note 115 → unapplied credit
    r = await call(owner, 'POST', '/suppliers/credit-notes', { supplierId, creditNoteNumber: `${TAG}-CN3`, creditNoteDate: DATE,
      lines: [{ description: 'Discount', accountId: expenseId, unitPrice: 100, vatRate: 15 }] });
    const cn3 = r.body.creditNote.id; cleanup.notes.push(cn3);
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn3}/post`);
    ok(r.status === 200 && r.body.applied === 0 && r.body.unapplied === 115, 'unlinked credit note: 115 unapplied credit');

    // Sub-ledger everywhere: owing 920 − 115 = 805
    r = await call(owner, 'GET', `/suppliers/${supplierId}`);
    ok(Number(r.body.supplier.balance_owing) === 805, `supplier balance 805 (${r.body.supplier.balance_owing})`);
    r = await call(owner, 'GET', '/suppliers/aging');
    const ag = (r.body.aging || []).find(a => a.supplier_id === supplierId);
    ok(ag && ag.total === 805 && ag.unapplied_credit === 115, `aged creditors 805 incl. −115 unapplied (${ag && ag.total})`);
    r = await call(owner, 'GET', `/supplier-statements/${supplierId}/statement?periodStart=${DATE}&periodEnd=${DATE}`);
    const stBal = r.body.closingBalance ?? (r.body.statement && r.body.statement.closingBalance);
    ok(r.status === 200 && Number(stBal) === 805, `supplier statement closing 805 (${stBal}, status ${r.status})`);
    r = await call(owner, 'GET', `/reports/control-account-reconciliation?asAt=${DATE}&type=ap`);
    const apd = r.body.ap && (r.body.ap.details || []).find(d => d.supplierId === supplierId);
    ok(apd && apd.outstanding === 805 && apd.unappliedCredit === 115, `AP reconciliation detail 805 (${apd && apd.outstanding})`);
    r = await call(owner, 'GET', `/suppliers/credit-notes?supplierId=${supplierId}`);
    ok(r.status === 200 && r.body.creditNotes.length === 3, 'list shows the 3 notes');

    // Invoice void blocked while credit applied
    r = await call(owner, 'POST', `/suppliers/invoices/${invoiceId}/void`, { reason: 'E2E' });
    ok(r.status === 409 && /credit notes/.test(r.body.error), 'invoice void refused while a credit is applied');

    // Void cn1 → invoice back to 0 settled, journal reversed
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn1}/void`, { reason: 'E2E' });
    ok(r.status === 200 && r.body.journalReversed === true, 'posted credit note voided + journal reversed');
    inv = (await db.query('SELECT amount_paid, status FROM supplier_invoices WHERE id = $1', [invoiceId])).rows[0];
    ok(Number(inv.amount_paid) === 0 && inv.status === 'unpaid', 'invoice back to unpaid (credit taken off)');
    const { rows: rev } = await db.query('SELECT status FROM journals WHERE id = $1', [j1]);
    ok(rev[0].status === 'reversed', 'original journal marked reversed');
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn1}/void`, {});
    ok(r.status === 409, 'void twice → 409');

    // Draft void (cn2) and the unlinked one (cn3)
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn2}/void`, { reason: 'E2E' });
    ok(r.status === 200 && r.body.journalReversed === false, 'draft voided without GL');
    r = await call(owner, 'POST', `/suppliers/credit-notes/${cn3}/void`, { reason: 'E2E' });
    ok(r.status === 200, 'unlinked credit note voided');
    r = await call(owner, 'POST', `/suppliers/invoices/${invoiceId}/void`, { reason: 'E2E clean-up' });
    ok(r.status === 200, 'test invoice voided');
    cleanup.invoiceId = null;
    r = await call(owner, 'GET', `/suppliers/${supplierId}`);
    ok(Number(r.body.supplier.balance_owing) === 0, 'supplier owes 0 at the end');

    // Tenant guard: another company cannot see the note
    r = await call(tok(1, 61, 'business_owner'), 'GET', `/suppliers/credit-notes/${cn1}`);
    ok(r.status === 404 || r.status === 403, `other company cannot open it (${r.status})`);
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally { console.log(`\nRESULT ${pass}/${pass + fail}  (left in co 51: voided test documents tagged ${TAG})`); srv.close(); process.exit(fail ? 1 : 0); }
})();
