// Insights Phase 4 E2E — AUTOMATIC intercompany elimination with REAL Leo invoices.
// WRITES ONLY IN THE TWO SANDBOXES (51 + the 2nd "TEST" company passed as 2nd argument; Rule H1).
//
// 1. 51 gets a customer linked to the 2nd sandbox; the 2nd sandbox gets a supplier linked to 51
//    (both kept — sandbox test parties).
// 2. Through Ledger Leo's OWN routes: 51 posts a R1 000 + 15% VAT customer invoice to that customer;
//    the 2nd sandbox captures the same invoice as a supplier invoice.
// 3. The saved test group (re-activated) consolidates: revenue and expense eliminated, intercompany
//    receivable/payable eliminated, no mismatch, balance sheet balances.
// 4. Both invoices are VOIDED through Leo (reversal journals) — the elimination nets to zero again —
//    and the group is deactivated again.
// Usage: node scripts/e2e/insights_groups_ic_e2e.js . <secondTestCompanyId>
const B = process.argv[2] && process.argv[2] !== '.' ? process.argv[2] : require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');

const CO = 51, CO2 = Number(process.argv[3]);
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = companyId => jwt.sign({ userId: 1, companyId, role: 'business_owner', isSuperAdmin: true, username: 'e2e', email: 'e2e@example.test', fullName: 'E2E (super)' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, detail) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, detail !== undefined ? '\n      ' + JSON.stringify(detail).slice(0, 500) : ''); } };
const pad = n => String(n).padStart(2, '0');
const near = (a, b) => a != null && b != null && Math.abs(a - b) < 0.01;

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  const t51 = tok(CO), t2 = tok(CO2);
  let groupId = null, custInvId = null, suppInvId = null;
  try {
    const { rows: [c2] } = await pg.query(`SELECT id, company_name, is_active FROM companies WHERE id = $1`, [CO2 || 0]);
    if (!c2 || CO2 === CO || !/test/i.test(c2.company_name) || !c2.is_active) throw new Error('2nd argument must be an active sandbox company with "TEST" in its name (not 51)');
    const { rows: [g] } = await pg.query(`SELECT id FROM insights_groups WHERE name = 'E2E Test Group' AND parent_company_id = $1 ORDER BY id LIMIT 1`, [CO]);
    if (!g) throw new Error('Run insights_groups_e2e.js first (it creates the test group)');
    groupId = g.id;
    let r = await call(t51, 'POST', `/api/insights/groups/${groupId}/active`, { active: true });
    ok(r.status === 200, 'test group re-activated');

    const now = new Date();
    const py = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear(), pm = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
    const from = `${py}-${pad(pm)}-01`, to = `${py}-${pad(pm)}-${pad(new Date(Date.UTC(py, pm, 0)).getUTCDate())}`, invDate = `${py}-${pad(pm)}-15`;
    const before = (await call(t51, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`)).body;
    // earlier runs leave voided invoices dated in this month (void posted later) — compare differences, not totals
    const bp = (before.intercompany.pairs || []).find(p => p.seller === CO && p.buyer === CO2) || { sellerPl: 0, buyerPl: 0, receivable: 0, payable: 0 };
    const dpair = p => p && { sales: Math.round((p.sellerPl - bp.sellerPl) * 100) / 100, purchases: Math.round((p.buyerPl - bp.buyerPl) * 100) / 100, receivable: Math.round((p.receivable - bp.receivable) * 100) / 100, payable: Math.round((p.payable - bp.payable) * 100) / 100, plDifference: p.plDifference, bsDifference: p.bsDifference };

    // ── linked parties (sandbox) ──
    const findOrMake = async (table, row, match) => {
      const { data } = await supabase.from(table).select('id').eq('company_id', row.company_id).eq('linked_company_id', row.linked_company_id).ilike('name', match).maybeSingle();
      if (data) return data.id;
      const { data: ins, error } = await supabase.from(table).insert(row).select('id').single();
      if (error) throw new Error(`${table}: ${error.message}`);
      return ins.id;
    };
    const custId = await findOrMake('customers', { company_id: CO, name: 'E2E TEST 2 (group company)', linked_company_id: CO2, is_active: true }, 'E2E TEST 2%');
    const suppId = await findOrMake('suppliers', { company_id: CO2, supplier_code: 'E2E-GRP', name: 'E2E TEST (group company)', supplier_name: 'E2E TEST (group company)', linked_company_id: CO, is_active: true }, 'E2E TEST (group%');
    ok(custId && suppId, 'linked customer (51 → 2nd sandbox) and supplier (2nd sandbox → 51) ready');

    const acct = async (cid, codeLike, type) => (await pg.query(`SELECT id FROM accounts WHERE company_id = $1 AND type = $2 AND is_active AND COALESCE(is_postable, TRUE) AND sub_type = $3 ORDER BY code LIMIT 1`, [cid, type, codeLike])).rows[0];
    const income51 = await acct(CO, 'operating_income', 'income');
    const expense2 = await acct(CO2, 'operating_expense', 'expense');
    ok(income51 && expense2, 'income account in 51 and expense account in the 2nd sandbox');

    // ── Leo: customer invoice in 51 (draft → post) ──
    r = await call(t51, 'POST', '/api/accounting/customer-invoices', { customerId: custId, invoiceDate: invDate, lines: [{ description: 'E2E group service', quantity: 1, unitPrice: 1000, vatRate: 15, accountId: income51.id }] });
    custInvId = r.body && (r.body.invoice ? r.body.invoice.id : r.body.id);
    ok((r.status === 201 || r.status === 200) && custInvId, 'Leo: customer invoice draft created in 51', r.body);
    r = await call(t51, 'POST', `/api/accounting/customer-invoices/${custInvId}/post`);
    ok(r.status === 200 || r.status === 201, 'Leo: customer invoice posted (journal)', r.body);

    // ── Leo: supplier invoice in the 2nd sandbox ──
    r = await call(t2, 'POST', '/api/accounting/suppliers/invoices', { supplierId: suppId, invoiceNumber: `E2E-IC-${Date.now()}`, invoiceDate: invDate, lines: [{ description: 'E2E group service', quantity: 1, unitPrice: 1000, vatRate: 15, accountId: expense2.id }] });
    suppInvId = r.body && (r.body.invoice ? r.body.invoice.id : r.body.id);
    ok((r.status === 201 || r.status === 200) && suppInvId, 'Leo: supplier invoice captured in the 2nd sandbox', r.body);
    const { rows: [jIds] } = await pg.query('SELECT (SELECT journal_id FROM customer_invoices WHERE id = $1) AS cj, (SELECT journal_id FROM supplier_invoices WHERE id = $2) AS sj', [custInvId, suppInvId]);
    ok(jIds.cj && jIds.sj, 'both invoices have a posted Leo journal', jIds);

    // ── consolidation eliminates them ──
    r = await call(t51, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    const c = r.body;
    const pl = k => c.pl.lines.find(l => l.key === k);
    const pair = (c.intercompany.pairs || []).find(p => p.seller === CO && p.buyer === CO2);
    const d = dpair(pair);
    ok(d && near(d.sales, 1000) && near(d.purchases, 1000) && near(d.plDifference, 0), 'intercompany pair: sales +1 000 = purchases +1 000, no difference', d);
    ok(d && near(d.receivable, 1150) && near(d.payable, 1150) && near(d.bsDifference, 0), 'intercompany balances at period end: receivable +1 150 = payable +1 150', d);
    ok(near(pl('operatingIncome').elim - before.pl.lines.find(l => l.key === 'operatingIncome').elim, -1000), 'revenue eliminated by 1 000');
    ok(near(pl('operatingExpenses').elim - before.pl.lines.find(l => l.key === 'operatingExpenses').elim, -1000), 'operating expenses eliminated by 1 000');
    ok(near(pl('netProfit').group - pl('netProfit').own, before.pl.lines.find(l => l.key === 'netProfit').group - before.pl.lines.find(l => l.key === 'netProfit').own), 'group net profit not changed by the elimination');
    const bl = (cc, sec, k) => (cc.bs.sections.find(s => s.key === sec).lines.find(l => l.key === k) || { elim: 0 }).elim;
    ok(near(bl(c, 'assets', 'debtors') - bl(before, 'assets', 'debtors'), -1150) && near(bl(c, 'liabilities', 'creditors') - bl(before, 'liabilities', 'creditors'), -1150),
      'debtors and creditors eliminated by 1 150 (from the GL control lines)', [bl(c, 'assets', 'debtors'), bl(before, 'assets', 'debtors'), bl(c, 'liabilities', 'creditors'), bl(before, 'liabilities', 'creditors')]);
    ok(c.bs.balanced && !c.warnings.some(w => /does not match/.test(w)), 'group balance sheet balances, no mismatch warning');

    // ── void both through Leo → elimination nets to zero ──
    r = await call(t51, 'POST', `/api/accounting/customer-invoices/${custInvId}/void`, { reason: 'E2E test — reverse' });
    ok(r.status === 200, 'Leo: customer invoice voided', r.body);
    r = await call(t2, 'POST', `/api/accounting/suppliers/invoices/${suppInvId}/void`, { reason: 'E2E test — reverse' });
    ok(r.status === 200, 'Leo: supplier invoice voided', r.body);
    // The voids are dated TODAY, so the invoice month still carries the invoice in Leo's own books:
    // the elimination there must still match both sides; through today everything nets to zero.
    r = await call(t51, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${to}`);
    const after = r.body;
    const pair2 = (after.intercompany.pairs || []).find(p => p.seller === CO && p.buyer === CO2);
    const d2 = dpair(pair2);
    ok(d2 && near(d2.sales, 1000) && near(d2.receivable, 1150) && near(d2.payable, 1150) && near(d2.bsDifference, 0) && after.bs.balanced,
      'invoice month (void posted later): still eliminated on both sides, as in Leo books for that month', d2);
    const today = new Date().toISOString().slice(0, 10);
    r = await call(t51, 'GET', `/api/insights/groups/${groupId}/consolidation?from=${from}&to=${today}`);
    const pair3 = (r.body.intercompany.pairs || []).find(p => p.seller === CO && p.buyer === CO2);
    ok(!pair3 || (near(pair3.sellerPl, 0) && near(pair3.buyerPl, 0) && near(pair3.receivable, 0) && near(pair3.payable, 0)), 'through today: invoice + void net to zero on both sides', pair3);
    ok(r.body.bs.balanced && !r.body.warnings.some(w => /does not match/.test(w)), 'through today: balances, no mismatch');
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  } finally {
    if (groupId) { await call(tok(CO), 'POST', `/api/insights/groups/${groupId}/active`, { active: false }).catch(() => {}); console.log('  (test group deactivated again)'); }
    await pg.end(); srv.close();
    console.log(`\nRESULT ${pass}/${pass + fail}`);
    process.exit(fail ? 1 : 0);
  }
})();
