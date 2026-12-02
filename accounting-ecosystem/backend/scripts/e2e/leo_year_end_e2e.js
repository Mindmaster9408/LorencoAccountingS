// Leo Year-End close E2E — same middleware chain as server.js, sandbox company 61 (TEST 2) only.
// Closes a short test "year" over 61's existing entries, checks everything, then REMOVES the close
// again (record, journal + lines, created periods) so 61 is left exactly as it was.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const db = require(B + '/modules/accounting/config/database');
const JournalService = require(B + '/modules/accounting/services/journalService');
const app = express(); app.use(express.json());
app.use('/api/accounting', authenticateToken, requireModule('accounting'), require(B + '/modules/accounting'));
const tok = (userId, companyId, role, sa) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '10m' });
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const CO = 61, FROM = '2026-03-01', TO = '2026-11-30', LABEL = 'E2E-TEST';

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/accounting`;
  const call = (t, method, path, body) => fetch(base + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const admin = tok(1, CO, 'business_owner', true);
  const cashier = tok(38, CO, 'cashier'); // no access to 61 → refused somewhere in the chain
  let closing = null;
  const periodsBefore = (await db.query('SELECT id FROM accounting_periods WHERE company_id = $1', [CO])).rows.map(r => r.id);
  try {
    const pre = await db.query('SELECT COUNT(*)::int n FROM year_end_close_records WHERE company_id = $1', [CO]);
    ok(pre.rows[0].n === 0, 'co 61 has no year-end records yet');

    let r = await call(admin, 'GET', `/year-end/preview?fromDate=${FROM}&toDate=${TO}`);
    ok(r.status === 200 && r.body.canClose === true, 'preview: can close');
    const previewNet = r.body.netIncome, previewLines = r.body.closingLines.length;
    ok(r.body.reAccount && r.body.reAccount.code === '3100', 'retained earnings found via the account role (3100)');
    ok(r.body.lockPlan.create.length >= 1, `lock plan creates ${r.body.lockPlan.create.length} locked period(s)`);
    ok(!JSON.stringify(r.body.checks).includes('httpStatus'), 'preview does not leak internal status codes');

    r = await call(admin, 'GET', '/year-end/preview?fromDate=2026-03-01&toDate=2027-02-28');
    ok(r.body.canClose === false && r.body.checks.some(c => c.code === 'year_not_ended'), 'a year that has not ended is blocked');
    r = await call(admin, 'GET', '/year-end/preview?fromDate=bad&toDate=2026-11-30');
    ok(r.status === 400, 'bad date refused (400)');

    const plBefore = await call(admin, 'GET', `/reports/profit-loss?fromDate=${FROM}&toDate=${TO}`);
    ok(plBefore.status === 200, `P&L before close: net ${plBefore.body.totals && plBefore.body.totals.netProfit}`);

    r = await call(cashier, 'POST', '/year-end/close', { fromDate: FROM, toDate: TO, financialYearLabel: LABEL });
    ok(r.status === 403, `user without access cannot close (${r.status})`);

    // ── CLOSE ──
    r = await call(admin, 'POST', '/year-end/close', { fromDate: FROM, toDate: TO, financialYearLabel: LABEL });
    ok(r.status === 201, `close 201 (${r.body.error || 'ok'})`);
    closing = r.body.closingJournalId;
    ok(r.body.netIncome === previewNet && r.body.lineCount === previewLines, 'close wrote exactly what the preview showed');
    ok(r.body.periodLock && r.body.periodLock.success, 'year locked in the same transaction');

    const jl = await db.query('SELECT SUM(debit)::numeric d, SUM(credit)::numeric c, COUNT(*)::int n FROM journal_lines WHERE journal_id = $1', [closing]);
    ok(Number(jl.rows[0].d) === Number(jl.rows[0].c) && jl.rows[0].n === previewLines, 'closing journal balanced');

    // Reports after the close
    const plAfter = await call(admin, 'GET', `/reports/profit-loss?fromDate=${FROM}&toDate=${TO}`);
    ok(plAfter.body.totals.netProfit === plBefore.body.totals.netProfit, `P&L for the closed year unchanged (${plAfter.body.totals.netProfit}, not R0)`);
    const bs = await call(admin, 'GET', `/reports/balance-sheet?asOfDate=${TO}`);
    ok(bs.status === 200 && bs.body.isBalanced === true, 'balance sheet still balances');
    ok(Math.abs(bs.body.currentYearEarnings) < 0.01, 'closed profit no longer in "current year earnings"');
    const re = (bs.body.equity || []).find(e => e.code === '3100');
    ok(re && Math.abs(re.balance - previewNet) < 0.01, `retained earnings carries the closed result (${re && re.balance})`);
    const tb = await call(admin, 'GET', `/reports/trial-balance?fromDate=${FROM}&toDate=${TO}`);
    ok(tb.status === 200, 'trial balance still works');

    // Locked + idempotent
    ok(await JournalService.isPeriodLocked(CO, '2026-06-15') === true, 'a date inside the closed year is locked');
    r = await call(admin, 'POST', '/year-end/close', { fromDate: FROM, toDate: TO, financialYearLabel: LABEL });
    ok(r.status === 409, 'closing the same year again → 409');
    r = await call(admin, 'GET', `/year-end/preview?fromDate=${FROM}&toDate=${TO}`);
    ok(r.body.checks.some(c => c.code === 'already_closed'), 'preview shows "already closed"');
    r = await call(admin, 'GET', '/year-end/preview?fromDate=2026-06-01&toDate=2026-11-30');
    ok(r.body.checks.some(c => c.code === 'overlaps_closed_year'), 'overlapping dates are blocked');
    r = await call(admin, 'GET', '/year-end/years');
    ok(r.status === 200 && r.body.records.some(x => x.closing_journal_id === closing), '/years lists the close record');
  } catch (e) { fail++; console.log('  ✘ crashed:', e.stack); }
  finally {
    // ── CLEAN UP: co 61 back to how it was ──
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM year_end_close_records WHERE company_id = $1 AND financial_year_label = $2', [CO, LABEL]);
      if (closing) {
        await client.query('DELETE FROM journal_lines WHERE journal_id = $1', [closing]);
        await client.query('DELETE FROM journals WHERE id = $1 AND company_id = $2 AND source_type = $3', [closing, CO, 'year_end_close']);
      }
      await client.query('DELETE FROM accounting_periods WHERE company_id = $1 AND NOT (id = ANY($2::int[]))', [CO, periodsBefore]);
      await client.query('COMMIT');
      const left = await db.query(`SELECT (SELECT COUNT(*) FROM year_end_close_records WHERE company_id = $1)::int r,
                                          (SELECT COUNT(*) FROM journals WHERE company_id = $1 AND source_type = 'year_end_close')::int j,
                                          (SELECT COUNT(*) FROM accounting_periods WHERE company_id = $1)::int p`, [CO]);
      ok(left.rows[0].r === 0 && left.rows[0].j === 0 && left.rows[0].p === periodsBefore.length, 'clean-up: co 61 back to how it was');
    } catch (e) { await client.query('ROLLBACK'); fail++; console.log('  ✘ clean-up failed:', e.message); }
    finally { client.release(); }
    console.log(`\nRESULT ${pass}/${pass + fail}`); srv.close(); process.exit(fail ? 1 : 0);
  }
})();
