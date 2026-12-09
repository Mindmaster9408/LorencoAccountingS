const express = require('express');
const { supabase } = require('../../../config/database');
const db = require('../config/database'); // direct pg Pool — avoids .in() URL-length limits
const { authenticate, hasPermission } = require('../middleware/auth');
const { getBadge } = require('../services/reportTruthBadge');
const { getRoleAccount } = require('../services/accountRoles'); // audit R9
const { fetchAllRows } = require('../../payroll/services/fetchAllRows'); // shared paging helper (Supabase 1000-row cap), read-only use
const { unappliedCreditBySupplier } = require('../services/supplierCreditNoteService'); // migration 203
const { historicalOpenItemsByParty } = require('../services/historicalPartyDocs'); // migration 209
const {
  classifyAccountBalance,
  buildProfitLossTotals,
  aggregateLinesByMonth,
  buildMonthlySeries,
  monthRangeLabels,
  rollupMonthlySeries,
  buildProfitLossMatrix,
} = require('../services/profitLossService');
const {
  generateTrialBalancePdf,
  generateBalanceSheetPdf,
  generateProfitLossPdf,
  generateGeneralLedgerPdf,
  generateCashFlowPdf,
} = require('../services/reportPdfService');
// GL line fetching moved to a shared service 2026-11-11 (verbatim) so Insights
// reads the ledger through the exact same SQL — see services/glReportData.js.
const {
  fetchFyStartMonth,
  fetchAccountBalances,
  aggregateLines,
  balanceOf,
} = require('../services/glReportData');

// Shared by every /*/pdf route below — same company fields, same lookup.
async function fetchCompanyForPdf(companyId) {
  const { data } = await supabase
    .from('companies')
    .select('company_name, trading_name, registration_number, vat_number')
    .eq('id', companyId)
    .maybeSingle();
  return data || {};
}

const P_AND_L_GRANULARITIES = ['monthly', 'quarterly', 'yearly', 'financial_year'];

const router = express.Router();

// One calendar day before a 'YYYY-MM-DD' date string, for the opening balance sheet snapshot.
function dayBefore(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * GET /api/reports/trial-balance
 */
router.get('/trial-balance', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, journalSourceMode: rawMode } = req.query;
    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate are required' });
    }
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';

    const { accounts, lines, journalCount } = await fetchAccountBalances(req.user.companyId, { fromDate, toDate, journalSourceMode });
    const agg = aggregateLines(lines);

    const result = accounts.map(a => {
      const d = parseFloat(agg[a.id]?.debit  || 0);
      const c = parseFloat(agg[a.id]?.credit || 0);
      return { ...a, total_debit: d, total_credit: c, balance: d - c };
    }).sort((a, b) => a.code.localeCompare(b.code));

    const summary = { asset: {}, liability: {}, equity: {}, income: {}, expense: {}, total: {} };
    ['asset','liability','equity','income','expense','total'].forEach(k => {
      summary[k] = { debit: 0, credit: 0, balance: 0 };
    });
    result.forEach(a => {
      const t = summary[a.type] || summary.total;
      t.debit   += a.total_debit;
      t.credit  += a.total_credit;
      t.balance += a.balance;
      summary.total.debit   += a.total_debit;
      summary.total.credit  += a.total_credit;
      summary.total.balance += a.balance;
    });

    res.json({
      fromDate, toDate,
      accounts: result,
      summary,
      journalCount: journalCount || 0,
      isBalanced: Math.abs(summary.total.debit - summary.total.credit) < 0.01,
      reportTruth: getBadge('posted_gl_only', { journalSourceMode }),
    });

  } catch (error) {
    console.error('Error generating trial balance:', error);
    res.status(500).json({ error: 'Failed to generate trial balance' });
  }
});

/**
 * GET /api/reports/trial-balance/pdf
 * Same data/logic as /trial-balance above, rendered as a downloadable PDF
 * instead of JSON. Kept as its own route (not a `?format=pdf` flag on the
 * JSON one) so the response Content-Type is unambiguous and cacheable
 * correctly by any intermediary.
 */
router.get('/trial-balance/pdf', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, journalSourceMode: rawMode } = req.query;
    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate are required' });
    }
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';

    const { accounts, lines } = await fetchAccountBalances(req.user.companyId, { fromDate, toDate, journalSourceMode });
    const agg = aggregateLines(lines);
    const result = accounts.map(a => {
      const d = parseFloat(agg[a.id]?.debit  || 0);
      const c = parseFloat(agg[a.id]?.credit || 0);
      return { ...a, balance: d - c };
    }).sort((a, b) => a.code.localeCompare(b.code));

    const company = await fetchCompanyForPdf(req.user.companyId);
    const pdfBuffer = await generateTrialBalancePdf({ company, fromDate, toDate, accounts: result });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="trial-balance-${fromDate}-to-${toDate}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating trial balance PDF:', error);
    res.status(500).json({ error: 'Failed to generate trial balance PDF' });
  }
});

/**
 * GET /api/reports/general-ledger/full
 *
 * The whole General Ledger — every active account's transactions, opening
 * and closing balance — in one report, instead of drilling into one account
 * at a time. Registered BEFORE /general-ledger/:something-style routes would
 * be, and before the plain /general-ledger route below, so "full" is never
 * captured as an :accountId-shaped param by an earlier, broader route.
 *
 * By default, accounts with no opening balance AND no activity in the period
 * are omitted (an inactive/never-used account adds noise, not information).
 * Pass includeZeroActivity=true to list every active account regardless.
 *
 * Pass accountIds=1,2,3 to restrict the report to just those accounts (the
 * "pick which accounts, or All" selector on general-ledger-full.html) —
 * omit it, or pass it empty, for every account.
 */
router.get('/general-ledger/full', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, journalSourceMode: rawMode, includeZeroActivity, accountIds } = req.query;
    const companyId = req.user.companyId;
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    let glSourceClause = '';
    if (journalSourceMode === 'manual') {
      glSourceClause = ` AND (j.source_type IS NULL OR j.source_type = 'manual')`;
    } else if (journalSourceMode === 'system') {
      glSourceClause = ` AND j.source_type IS NOT NULL AND j.source_type != 'manual'`;
    }

    let acctQ = supabase
      .from('accounts')
      .select('id, code, name, type, sub_type, reporting_group')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .order('code');

    if (accountIds) {
      const idList = String(accountIds).split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
      if (idList.length) acctQ = acctQ.in('id', idList);
    }

    const { data: accounts, error: acctErr } = await acctQ;
    if (acctErr) throw new Error(acctErr.message);

    // One query for opening-balance lines (everything before fromDate), one for
    // in-period lines — across ALL accounts at once, grouped by account_id in JS
    // below. This is the same "single JOIN, no .in() batching" approach the
    // single-account /general-ledger route uses, just without the account filter.
    const obParams = fromDate ? [companyId, fromDate] : null;
    const periodParams = [companyId];
    let periodDateClauses = '';
    if (fromDate) { periodParams.push(fromDate); periodDateClauses += ` AND j.date >= $${periodParams.length}`; }
    if (toDate)   { periodParams.push(toDate);   periodDateClauses += ` AND j.date <= $${periodParams.length}`; }

    const [obResult, periodResult] = await Promise.all([
      obParams
        ? db.query(
            `SELECT jl.account_id, jl.debit, jl.credit
             FROM journal_lines jl
             INNER JOIN journals j ON j.id = jl.journal_id
             WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed')
               AND j.date < $2${glSourceClause}`,
            obParams
          )
        : Promise.resolve({ rows: [] }),
      db.query(
        `SELECT jl.account_id, jl.journal_id, jl.description AS line_description, jl.debit, jl.credit,
                j.date::text AS date, j.reference, j.description AS journal_description, j.source_type
         FROM journal_lines jl
         INNER JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed')${periodDateClauses}${glSourceClause}`,
        periodParams
      ),
    ]);

    // Group opening balances by account
    const openingByAccount = {};
    for (const l of obResult.rows) {
      const id = l.account_id;
      openingByAccount[id] = (openingByAccount[id] || 0) + parseFloat(l.debit || 0) - parseFloat(l.credit || 0);
    }

    // Group period lines by account
    const linesByAccount = {};
    for (const l of periodResult.rows) {
      const id = l.account_id;
      if (!linesByAccount[id]) linesByAccount[id] = [];
      linesByAccount[id].push({
        journal_id: l.journal_id,
        date: l.date,
        reference: l.reference,
        journal_description: l.journal_description,
        line_description: l.line_description,
        source_type: l.source_type,
        debit: parseFloat(l.debit || 0),
        credit: parseFloat(l.credit || 0),
      });
    }

    // Accounts explicitly picked by the user should always show, even with zero
    // activity — otherwise picking "Bank" for a bank with no movement this period
    // just makes it silently vanish, which reads as a bug, not a filter. Only
    // fall back to hiding zero-activity accounts when no explicit pick was made
    // (i.e. "All accounts"), and even then only unless the caller opts in.
    const wantZero = includeZeroActivity === 'true' || !!accountIds;
    const ledger = [];
    for (const account of accounts) {
      const openingBalance = openingByAccount[account.id] || 0;
      const lines = (linesByAccount[account.id] || []).slice()
        .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.journal_id - b.journal_id);

      if (!wantZero && openingBalance === 0 && lines.length === 0) continue;

      let running = openingBalance;
      const transactions = lines.map(line => {
        running += line.debit - line.credit;
        return { ...line, balance: running };
      });
      const totalDebit  = transactions.reduce((s, t) => s + t.debit,  0);
      const totalCredit = transactions.reduce((s, t) => s + t.credit, 0);
      const closingBalance = openingBalance + totalDebit - totalCredit;

      ledger.push({ account, openingBalance, transactions, totalDebit, totalCredit, closingBalance });
    }

    res.json({
      fromDate: fromDate || null, toDate: toDate || null,
      accountCount: ledger.length,
      ledger,
      reportTruth: getBadge('posted_gl_only', { journalSourceMode }),
    });
  } catch (error) {
    console.error('Error generating full general ledger:', error);
    res.status(500).json({ error: 'Failed to generate full general ledger' });
  }
});

/**
 * GET /api/reports/general-ledger
 */
router.get('/general-ledger', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { accountId, fromDate, toDate, journalSourceMode: rawMode } = req.query;
    if (!accountId) return res.status(400).json({ error: 'accountId is required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    let glSourceClause = '';
    if (journalSourceMode === 'manual') {
      glSourceClause = ` AND (j.source_type IS NULL OR j.source_type = 'manual')`;
    } else if (journalSourceMode === 'system') {
      glSourceClause = ` AND j.source_type IS NOT NULL AND j.source_type != 'manual'`;
    }

    const { data: account, error: aErr } = await supabase
      .from('accounts').select('*')
      .eq('id', accountId).eq('company_id', req.user.companyId).single();
    if (aErr || !account) return res.status(404).json({ error: 'Account not found' });

    // Opening balance and period lines via SQL JOIN — no .in() batching
    // Both run in parallel since they are independent queries.
    const obParams = fromDate ? [req.user.companyId, fromDate, accountId] : null;
    const periodParams = [req.user.companyId, accountId];
    let periodDateClauses = '';
    if (fromDate) { periodParams.push(fromDate); periodDateClauses += ` AND j.date >= $${periodParams.length}`; }
    if (toDate)   { periodParams.push(toDate);   periodDateClauses += ` AND j.date <= $${periodParams.length}`; }

    const [obResult, periodResult] = await Promise.all([
      obParams
        ? db.query(
            `SELECT jl.debit, jl.credit
             FROM journal_lines jl
             INNER JOIN journals j ON j.id = jl.journal_id
             WHERE j.company_id = $1 AND j.status = 'posted' AND j.reversal_of_journal_id IS NULL
               AND j.date < $2 AND jl.account_id = $3${glSourceClause}`,
            obParams
          )
        : Promise.resolve({ rows: [] }),
      db.query(
        `SELECT jl.journal_id, jl.description AS line_description, jl.debit, jl.credit,
                j.date::text AS date, j.reference,
                j.description AS journal_description, j.source_type
         FROM journal_lines jl
         INNER JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = $1 AND j.status = 'posted' AND j.reversal_of_journal_id IS NULL
           AND jl.account_id = $2${periodDateClauses}${glSourceClause}`,
        periodParams
      ),
    ]);

    // Opening balance
    let openingBalance = 0;
    for (const l of obResult.rows) {
      openingBalance += parseFloat(l.debit || 0) - parseFloat(l.credit || 0);
    }

    // Period transactions — map without running balance, sort by date/journal, then accumulate.
    // Running balance must be computed after sort — computing it during the map
    // produces wrong per-row balances because DB row order is not date order.
    const mapped = periodResult.rows.map(l => ({
      journal_id: l.journal_id,
      date: l.date,
      reference: l.reference,
      journal_description: l.journal_description,
      line_description: l.line_description,
      source_type: l.source_type,
      debit: parseFloat(l.debit || 0),
      credit: parseFloat(l.credit || 0),
    }));
    mapped.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.journal_id - b.journal_id);
    let running = openingBalance;
    const transactions = mapped.map(line => {
      running += line.debit - line.credit;
      return { ...line, balance: running };
    });

    const totalDebit   = transactions.reduce((s, t) => s + t.debit,  0);
    const totalCredit  = transactions.reduce((s, t) => s + t.credit, 0);
    const closingBalance = openingBalance + totalDebit - totalCredit;

    res.json({ account, fromDate: fromDate || null, toDate: toDate || null,
               openingBalance, transactions, totalDebit, totalCredit, closingBalance,
               reportTruth: getBadge('posted_gl_only', { journalSourceMode }) });

  } catch (error) {
    console.error('Error generating general ledger:', error);
    res.status(500).json({ error: 'Failed to generate general ledger' });
  }
});

/**
 * GET /api/reports/general-ledger/pdf
 * Same data/logic as /general-ledger above, rendered as a downloadable PDF.
 */
router.get('/general-ledger/pdf', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { accountId, fromDate, toDate, journalSourceMode: rawMode } = req.query;
    if (!accountId) return res.status(400).json({ error: 'accountId is required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    let glSourceClause = '';
    if (journalSourceMode === 'manual') glSourceClause = ` AND (j.source_type IS NULL OR j.source_type = 'manual')`;
    else if (journalSourceMode === 'system') glSourceClause = ` AND j.source_type IS NOT NULL AND j.source_type != 'manual'`;

    const { data: account, error: aErr } = await supabase
      .from('accounts').select('*')
      .eq('id', accountId).eq('company_id', req.user.companyId).single();
    if (aErr || !account) return res.status(404).json({ error: 'Account not found' });

    const obParams = fromDate ? [req.user.companyId, fromDate, accountId] : null;
    const periodParams = [req.user.companyId, accountId];
    let periodDateClauses = '';
    if (fromDate) { periodParams.push(fromDate); periodDateClauses += ` AND j.date >= $${periodParams.length}`; }
    if (toDate)   { periodParams.push(toDate);   periodDateClauses += ` AND j.date <= $${periodParams.length}`; }

    const [obResult, periodResult] = await Promise.all([
      obParams
        ? db.query(
            `SELECT jl.debit, jl.credit FROM journal_lines jl INNER JOIN journals j ON j.id = jl.journal_id
             WHERE j.company_id = $1 AND j.status = 'posted' AND j.reversal_of_journal_id IS NULL AND j.date < $2 AND jl.account_id = $3${glSourceClause}`,
            obParams
          )
        : Promise.resolve({ rows: [] }),
      db.query(
        `SELECT jl.journal_id, jl.description AS line_description, jl.debit, jl.credit,
                j.date::text AS date, j.reference, j.description AS journal_description
         FROM journal_lines jl INNER JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = $1 AND j.status = 'posted' AND j.reversal_of_journal_id IS NULL AND jl.account_id = $2${periodDateClauses}${glSourceClause}`,
        periodParams
      ),
    ]);

    let openingBalance = 0;
    for (const l of obResult.rows) openingBalance += parseFloat(l.debit || 0) - parseFloat(l.credit || 0);

    const mapped = periodResult.rows.map(l => ({
      date: l.date, reference: l.reference, journal_description: l.journal_description,
      line_description: l.line_description, debit: parseFloat(l.debit || 0), credit: parseFloat(l.credit || 0),
    }));
    mapped.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    let running = openingBalance;
    const transactions = mapped.map(line => { running += line.debit - line.credit; return { ...line, balance: running }; });

    const company = await fetchCompanyForPdf(req.user.companyId);
    const pdfBuffer = await generateGeneralLedgerPdf({ company, account, fromDate, toDate, openingBalance, transactions });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="general-ledger-${account.code}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating general ledger PDF:', error);
    res.status(500).json({ error: 'Failed to generate general ledger PDF' });
  }
});

/**
 * GET /api/reports/bank-reconciliation
 */
router.get('/bank-reconciliation', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { bankAccountId, date } = req.query;
    if (!bankAccountId || !date) {
      return res.status(400).json({ error: 'bankAccountId and date are required' });
    }

    const { data: ba, error: baErr } = await supabase
      .from('bank_accounts')
      .select('*, accounts!ledger_account_id(code, name)')
      .eq('id', bankAccountId).eq('company_id', req.user.companyId).single();
    if (baErr || !ba) return res.status(404).json({ error: 'Bank account not found' });

    const bankAccount = { ...ba, ledger_code: ba.accounts?.code, ledger_name: ba.accounts?.name };

    // Statement balance: most recent balance field on or before date
    const { data: lastTxn } = await supabase
      .from('bank_transactions').select('balance')
      .eq('company_id', req.user.companyId)
      .eq('bank_account_id', bankAccountId).lte('date', date)
      .order('date', { ascending: false }).order('id', { ascending: false }).limit(1);
    const statementBalance = lastTxn && lastTxn.length > 0 && lastTxn[0].balance != null
      ? parseFloat(lastTxn[0].balance)
      : parseFloat(bankAccount.opening_balance || 0);

    // Ledger balance from posted journals via SQL JOIN — no .in() batching
    let ledgerBalance = parseFloat(bankAccount.opening_balance || 0);
    if (bankAccount.ledger_account_id) {
      const { rows: lns } = await db.query(
        `SELECT jl.debit, jl.credit
         FROM journal_lines jl
         INNER JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = $1
           AND j.status IN ('posted', 'reversed')
           AND j.date <= $2
           AND jl.account_id = $3`,
        [req.user.companyId, date, bankAccount.ledger_account_id]
      );
      for (const l of lns) {
        ledgerBalance += parseFloat(l.debit || 0) - parseFloat(l.credit || 0);
      }
    }

    // Unreconciled transactions — EVERY row (audit R11a, 2026-12-01): a plain Supabase read
    // stops silently at 1000 rows, so a busy account got a wrong unreconciled total and a
    // reconciliation that looked out of balance. Errors are no longer ignored either.
    const { data: unrecon, error: unreconErr } = await fetchAllRows(
      () => supabase.from('bank_transactions').select('*')
        .eq('company_id', req.user.companyId)
        .eq('bank_account_id', bankAccountId).lte('date', date)
        .in('status', ['unmatched', 'matched'])
        .order('date', { ascending: true }),
      { orderBy: 'id' }
    );
    if (unreconErr) throw new Error(unreconErr.message);

    const unreconciledTransactions = (unrecon || []).map(t => ({ ...t, amount: parseFloat(t.amount) }));
    const unreconciledTotal   = unreconciledTransactions.reduce((s, t) => s + t.amount, 0);
    const reconciledBalance   = statementBalance - unreconciledTotal;
    const difference          = ledgerBalance - reconciledBalance;

    res.json({ bankAccount, date, statementBalance, ledgerBalance,
               unreconciledTransactions, unreconciledTotal, reconciledBalance,
               difference, isReconciled: Math.abs(difference) < 0.01,
               reportTruth: getBadge('diagnostic_reconciliation') });

  } catch (error) {
    console.error('Error generating bank reconciliation:', error);
    res.status(500).json({ error: 'Failed to generate bank reconciliation' });
  }
});

/**
 * GET /api/reports/balance-sheet
 */
router.get('/balance-sheet', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { asOfDate, fromDate } = req.query;
    if (!asOfDate) return res.status(400).json({ error: 'asOfDate is required' });

    const companyId = req.user.companyId;

    // Balance sheet accounts
    // Post-closing view (includeYearEndClose): closed years' profit sits in Retained
    // Earnings, current year earnings only covers what is not closed yet.
    const { accounts: bsAccounts, lines: bsLines } = await fetchAccountBalances(companyId, {
      asOfDate, types: ['asset', 'liability', 'equity'], includeYearEndClose: true
    });
    const bsAgg = aggregateLines(bsLines);

    // P&L accounts for current year earnings
    const { accounts: plAccounts, lines: plLines } = await fetchAccountBalances(companyId, {
      asOfDate, fromDate, types: ['income', 'expense'], includeYearEndClose: true
    });
    const plAgg = aggregateLines(plLines);

    let totalIncome = 0, totalExpense = 0;
    for (const a of plAccounts) {
      const d = parseFloat(plAgg[a.id]?.debit  || 0);
      const c = parseFloat(plAgg[a.id]?.credit || 0);
      if (a.type === 'income')  totalIncome  += c - d;
      if (a.type === 'expense') totalExpense += d - c;
    }
    const netIncome = totalIncome - totalExpense;

    const assets = [], liabilities = [], equity = [];
    for (const a of bsAccounts) {
      const d = parseFloat(bsAgg[a.id]?.debit  || 0);
      const c = parseFloat(bsAgg[a.id]?.credit || 0);
      const entry = { id: a.id, code: a.code, name: a.name, type: a.type, parent_id: a.parent_id,
                      total_debit: d, total_credit: c,
                      balance: a.type === 'asset' ? (d - c) : (c - d) };
      if (a.type === 'asset')          assets.push(entry);
      else if (a.type === 'liability') liabilities.push(entry);
      else                             equity.push(entry);
    }

    const totalAssets      = assets.reduce((s, a) => s + a.balance, 0);
    const totalLiabilities = liabilities.reduce((s, a) => s + a.balance, 0);
    const totalEquity      = equity.reduce((s, a) => s + a.balance, 0) + netIncome;

    res.json({
      asOfDate, fromDate: fromDate || null,
      assets, liabilities, equity,
      currentYearEarnings: netIncome,
      totals: { assets: totalAssets, liabilities: totalLiabilities, equity: totalEquity,
                liabilitiesAndEquity: totalLiabilities + totalEquity },
      isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
      reportTruth: getBadge('posted_gl_only'),
    });

  } catch (error) {
    console.error('Error generating balance sheet:', error);
    res.status(500).json({ error: 'Failed to generate balance sheet' });
  }
});

/**
 * GET /api/reports/balance-sheet/pdf
 * Same data/logic as /balance-sheet above, rendered as a downloadable PDF.
 */
router.get('/balance-sheet/pdf', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { asOfDate, fromDate } = req.query;
    if (!asOfDate) return res.status(400).json({ error: 'asOfDate is required' });
    const companyId = req.user.companyId;

    const { accounts: bsAccounts, lines: bsLines } = await fetchAccountBalances(companyId, { asOfDate, types: ['asset', 'liability', 'equity'], includeYearEndClose: true });
    const bsAgg = aggregateLines(bsLines);
    const { accounts: plAccounts, lines: plLines } = await fetchAccountBalances(companyId, { asOfDate, fromDate, types: ['income', 'expense'], includeYearEndClose: true });
    const plAgg = aggregateLines(plLines);

    let totalIncome = 0, totalExpense = 0;
    for (const a of plAccounts) {
      const d = parseFloat(plAgg[a.id]?.debit  || 0);
      const c = parseFloat(plAgg[a.id]?.credit || 0);
      if (a.type === 'income')  totalIncome  += c - d;
      if (a.type === 'expense') totalExpense += d - c;
    }
    const netIncome = totalIncome - totalExpense;

    const assets = [], liabilities = [], equity = [];
    for (const a of bsAccounts) {
      const d = parseFloat(bsAgg[a.id]?.debit  || 0);
      const c = parseFloat(bsAgg[a.id]?.credit || 0);
      const entry = { code: a.code, name: a.name, balance: a.type === 'asset' ? (d - c) : (c - d) };
      if (a.type === 'asset') assets.push(entry);
      else if (a.type === 'liability') liabilities.push(entry);
      else equity.push(entry);
    }
    const totalAssets      = assets.reduce((s, a) => s + a.balance, 0);
    const totalLiabilities = liabilities.reduce((s, a) => s + a.balance, 0);
    const totalEquity      = equity.reduce((s, a) => s + a.balance, 0) + netIncome;

    const company = await fetchCompanyForPdf(companyId);
    const pdfBuffer = await generateBalanceSheetPdf({
      company, asOfDate, assets, liabilities, equity, currentYearEarnings: netIncome,
      totals: { assets: totalAssets, liabilities: totalLiabilities, equity: totalEquity, liabilitiesAndEquity: totalLiabilities + totalEquity },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="balance-sheet-${asOfDate}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating balance sheet PDF:', error);
    res.status(500).json({ error: 'Failed to generate balance sheet PDF' });
  }
});

/**
 * GET /api/reports/profit-loss
 */
/**
 * GET /api/accounting/reports/period-context  (2026-12-09)
 * What the report period pickers need: the month (1-12) this company's financial
 * year starts in, parsed by the same helper the trend/matrix use. Read-only.
 */
router.get('/period-context', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    res.json({ fyStartMonth: await fetchFyStartMonth(req.user.companyId) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to read the financial year' });
  }
});

router.get('/profit-loss', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, segmentValueId, journalSourceMode: rawMode } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';

    const companyId = req.user.companyId;
    const { accounts, lines } = await fetchAccountBalances(companyId, {
      fromDate, toDate, types: ['income', 'expense'],
      segmentValueId: segmentValueId || null, journalSourceMode
    });
    const agg = aggregateLines(lines);

    // 2026-09-17: classification/sign-convention/section-summing extracted
    // into services/profitLossService.js (classifyAccountBalance +
    // buildProfitLossTotals) so the new /profit-loss/trend endpoint below
    // shares this exact logic instead of a second, potentially-drifting
    // copy — same output shape as before this refactor, verified against a
    // captured baseline response before shipping.
    const classified = accounts.map(a => classifyAccountBalance(a, agg[a.id]));
    const { sections, totals } = buildProfitLossTotals(classified);

    res.json({
      fromDate, toDate, segmentValueId: segmentValueId || null,
      operatingIncome: sections.operating_income, costOfSales: sections.cost_of_sales,
      otherIncome: sections.other_income, operatingExpenses: sections.operating_expense,
      depreciation: sections.depreciation_amort, financeCosts: sections.finance_cost,
      totals,
      isProfitable: totals.netProfit >= 0,
      income:  [...sections.operating_income, ...sections.other_income],
      expense: [...sections.cost_of_sales, ...sections.operating_expense,
                ...sections.depreciation_amort, ...sections.finance_cost],
      reportTruth: getBadge('posted_gl_only', { journalSourceMode }),
    });

  } catch (error) {
    console.error('Error generating profit & loss:', error);
    res.status(500).json({ error: 'Failed to generate profit & loss report' });
  }
});

/**
 * GET /api/reports/profit-loss/trend
 * Revenue / Gross Profit / Net Profit series for the P&L chart
 * (frontend-accounting/reports.html) — Chart.js-ready {labels, datasets}
 * shape, same convention as historical-comparatives.js's /dashboard/trends
 * (a completely separate, imported-batch data source — this endpoint is
 * the live-GL equivalent, built on the exact same fetchAccountBalances/
 * classifyAccountBalance/buildProfitLossTotals path as /profit-loss above).
 *
 * Always classifies on a monthly basis internally (that's the grain the
 * underlying journal_lines naturally support), then rolls the result up to
 * quarterly/yearly buckets when requested via `granularity` — supports
 * pulling a multi-year (1-7+ year) trend at whatever grain reads best,
 * e.g. yearly buckets for a 5-year view instead of 60 crowded months.
 */
router.get('/profit-loss/trend', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, segmentValueId, journalSourceMode: rawMode, granularity: rawGranularity } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    const granularity = P_AND_L_GRANULARITIES.includes(rawGranularity) ? rawGranularity : 'monthly';

    const companyId = req.user.companyId;
    const [{ accounts, lines }, fyStartMonth] = await Promise.all([
      fetchAccountBalances(companyId, {
        fromDate, toDate, types: ['income', 'expense'],
        segmentValueId: segmentValueId || null, journalSourceMode
      }),
      fetchFyStartMonth(companyId),
    ]);

    const linesByMonth = aggregateLinesByMonth(lines);
    const monthLabels = monthRangeLabels(fromDate, toDate);
    const monthlySeries = buildMonthlySeries(accounts, linesByMonth, monthLabels);
    const series = rollupMonthlySeries(monthlySeries, monthLabels, granularity, fyStartMonth);

    res.json({
      ...series,
      metadata: { fromDate, toDate, segmentValueId: segmentValueId || null, granularity, fyStartMonth },
    });
  } catch (error) {
    console.error('Error generating profit & loss trend:', error);
    res.status(500).json({ error: 'Failed to generate profit & loss trend' });
  }
});

/**
 * GET /api/reports/profit-loss/matrix
 * Line-item P&L with one column per period: every income/expense account
 * as a row, grouped into the same sections + subtotals (Gross Profit,
 * Net Profit, …) as GET /profit-loss. Same data source, filters and
 * classification as /profit-loss and /profit-loss/trend — see
 * buildProfitLossMatrix in services/profitLossService.js.
 * Query: fromDate, toDate, granularity (monthly|quarterly|yearly|financial_year),
 *        segmentValueId, journalSourceMode
 */
router.get('/profit-loss/matrix', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, segmentValueId, journalSourceMode: rawMode, granularity: rawGranularity } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    const granularity = P_AND_L_GRANULARITIES.includes(rawGranularity) ? rawGranularity : 'monthly';

    const companyId = req.user.companyId;
    const [{ accounts, lines }, fyStartMonth] = await Promise.all([
      fetchAccountBalances(companyId, {
        fromDate, toDate, types: ['income', 'expense'],
        segmentValueId: segmentValueId || null, journalSourceMode
      }),
      fetchFyStartMonth(companyId),
    ]);

    const matrix = buildProfitLossMatrix(
      accounts, aggregateLinesByMonth(lines), monthRangeLabels(fromDate, toDate), granularity, fyStartMonth);

    res.json({
      ...matrix,
      metadata: { fromDate, toDate, segmentValueId: segmentValueId || null, granularity, fyStartMonth },
    });
  } catch (error) {
    console.error('Error generating profit & loss matrix:', error);
    res.status(500).json({ error: 'Failed to generate profit & loss matrix' });
  }
});

/**
 * GET /api/reports/profit-loss/pdf
 * Same data/logic as /profit-loss above, rendered as a downloadable PDF.
 */
router.get('/profit-loss/pdf', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate, segmentValueId, journalSourceMode: rawMode } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const journalSourceMode = ['all', 'manual', 'system'].includes(rawMode) ? rawMode : 'all';
    const companyId = req.user.companyId;

    const { accounts, lines } = await fetchAccountBalances(companyId, {
      fromDate, toDate, types: ['income', 'expense'], segmentValueId: segmentValueId || null, journalSourceMode
    });
    const agg = aggregateLines(lines);

    const sections = { operating_income: [], other_income: [], cost_of_sales: [], operating_expense: [], depreciation_amort: [], finance_cost: [] };
    for (const a of accounts) {
      const d = parseFloat(agg[a.id]?.debit  || 0);
      const c = parseFloat(agg[a.id]?.credit || 0);
      const effectiveSubType = a.sub_type || (a.type === 'income' ? 'operating_income' : 'operating_expense');
      const entry = { code: a.code, name: a.name, balance: a.type === 'income' ? (c - d) : (d - c) };
      if (sections[effectiveSubType]) sections[effectiveSubType].push(entry);
      else if (a.type === 'income') sections.operating_income.push(entry);
      else sections.operating_expense.push(entry);
    }

    const sum = arr => arr.reduce((s, a) => s + a.balance, 0);
    const totalOperatingIncome   = sum(sections.operating_income);
    const totalOtherIncome       = sum(sections.other_income);
    const totalCostOfSales       = sum(sections.cost_of_sales);
    const totalOperatingExpenses = sum(sections.operating_expense);
    const totalDepreciation      = sum(sections.depreciation_amort);
    const totalFinanceCosts      = sum(sections.finance_cost);
    const grossProfit     = totalOperatingIncome - totalCostOfSales;
    const operatingProfit = grossProfit + totalOtherIncome - totalOperatingExpenses - totalDepreciation;
    const netProfit       = operatingProfit - totalFinanceCosts;

    const company = await fetchCompanyForPdf(companyId);
    const pdfBuffer = await generateProfitLossPdf({
      company, fromDate, toDate,
      operatingIncome: sections.operating_income, costOfSales: sections.cost_of_sales,
      otherIncome: sections.other_income, operatingExpenses: sections.operating_expense,
      depreciation: sections.depreciation_amort, financeCosts: sections.finance_cost,
      totals: { grossProfit, operatingProfit, netProfit },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="profit-loss-${fromDate}-to-${toDate}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating profit & loss PDF:', error);
    res.status(500).json({ error: 'Failed to generate profit & loss PDF' });
  }
});

/**
 * GET /api/accounting/reports/cash-flow?fromDate=&toDate=
 *
 * Indirect method. Built from the same classification the chart of accounts
 * already carries (accounts.sub_type / accounts.reporting_group), not a
 * separate parallel bookkeeping of cash receipts/payments:
 *   - Net income for the period, from the same posted-GL aggregation as /profit-loss.
 *   - Add back non-cash depreciation/amortization expense for the period.
 *   - Operating: working-capital movement (closing balance − opening balance) in
 *     current_asset (excl. bank_cash/vat_asset) and current_liability (excl.
 *     bank_cash/short_term_loans) accounts. Asset increases are cash outflows;
 *     liability increases are cash inflows.
 *   - Investing: movement in non_current_asset accounts (excl. accumulated_depreciation,
 *     already handled via the add-back above).
 *   - Financing: movement in non_current_liability, short_term_loans, and equity
 *     accounts tagged share_capital/drawings (retained_earnings excluded — already
 *     captured via net income).
 *   - Cross-check: the three sections must sum to the actual bank_cash movement
 *     over the period. isBalanced=false means an account exists that this
 *     classification didn't account for (e.g. missing sub_type/reporting_group) —
 *     surfaced honestly rather than silently shown as reconciled.
 */
async function computeCashFlow(companyId, fromDate, toDate) {
    // Net income + depreciation add-back, from the period's posted P&L activity.
    const { accounts: plAccounts, lines: plLines } = await fetchAccountBalances(companyId, {
      fromDate, toDate, types: ['income', 'expense'],
    });
    const plAgg = aggregateLines(plLines);

    let totalIncome = 0, totalExpense = 0, depreciationAddBack = 0;
    for (const a of plAccounts) {
      const d = parseFloat(plAgg[a.id]?.debit  || 0);
      const c = parseFloat(plAgg[a.id]?.credit || 0);
      if (a.type === 'income')  totalIncome  += c - d;
      if (a.type === 'expense') {
        totalExpense += d - c;
        if (a.sub_type === 'depreciation_amort') depreciationAddBack += d - c;
      }
    }
    const netIncome = totalIncome - totalExpense;

    // Opening (day before fromDate) and closing (toDate) balance-sheet snapshots,
    // to derive each account's movement during the period.
    const openingDate = dayBefore(fromDate);
    const [openSnap, closeSnap] = await Promise.all([
      fetchAccountBalances(companyId, { asOfDate: openingDate, types: ['asset', 'liability', 'equity'] }),
      fetchAccountBalances(companyId, { asOfDate: toDate,       types: ['asset', 'liability', 'equity'] }),
    ]);
    const openAgg  = aggregateLines(openSnap.lines);
    const closeAgg = aggregateLines(closeSnap.lines);
    const bsAccounts = closeSnap.accounts; // same active-account set as opening (both scoped to company+is_active)

    const operatingWorkingCapital = [];
    const investing = [];
    const financing = [];
    let bankCashMovement = 0, openingCash = 0, closingCash = 0;

    for (const a of bsAccounts) {
      const opening  = balanceOf(openAgg, a);
      const closing  = balanceOf(closeAgg, a);
      const movement = Math.round((closing - opening) * 100) / 100;

      if (a.reporting_group === 'bank_cash') {
        bankCashMovement += movement;
        openingCash += opening;
        closingCash += closing;
        continue; // cash itself is the reconciling total, not a line item
      }
      if (movement === 0) continue;

      const entry = { id: a.id, code: a.code, name: a.name, subType: a.sub_type, reportingGroup: a.reporting_group };

      if (a.sub_type === 'current_asset' && a.reporting_group !== 'vat_asset') {
        operatingWorkingCapital.push({ ...entry, movement: -movement });
      } else if (a.sub_type === 'current_liability' && a.reporting_group !== 'short_term_loans') {
        operatingWorkingCapital.push({ ...entry, movement });
      } else if (a.sub_type === 'non_current_asset' && a.reporting_group !== 'accumulated_depreciation') {
        investing.push({ ...entry, movement: -movement });
      } else if (a.sub_type === 'non_current_liability' || a.reporting_group === 'short_term_loans') {
        financing.push({ ...entry, movement });
      } else if (a.sub_type === 'equity' && ['share_capital', 'drawings'].includes(a.reporting_group)) {
        financing.push({ ...entry, movement });
      }
      // Anything else (retained_earnings, accumulated_depreciation, vat_asset, or an
      // account with no sub_type/reporting_group set) is deliberately excluded here —
      // retained_earnings and accumulated_depreciation are already captured above via
      // net income and the depreciation add-back; an uncategorized account instead
      // shows up as a gap in isBalanced below rather than being silently guessed at.
    }

    const totalOperatingWC = Math.round(operatingWorkingCapital.reduce((s, x) => s + x.movement, 0) * 100) / 100;
    const netOperating = Math.round((netIncome + depreciationAddBack + totalOperatingWC) * 100) / 100;
    const netInvesting = Math.round(investing.reduce((s, x) => s + x.movement, 0) * 100) / 100;
    const netFinancing = Math.round(financing.reduce((s, x) => s + x.movement, 0) * 100) / 100;
    const netChangeInCash = Math.round((netOperating + netInvesting + netFinancing) * 100) / 100;
    bankCashMovement = Math.round(bankCashMovement * 100) / 100;
    openingCash = Math.round(openingCash * 100) / 100;
    closingCash = Math.round(closingCash * 100) / 100;

    return {
      fromDate, toDate,
      netIncome: Math.round(netIncome * 100) / 100,
      depreciationAddBack: Math.round(depreciationAddBack * 100) / 100,
      operatingWorkingCapital, investing, financing,
      totals: {
        operating: netOperating,
        investing: netInvesting,
        financing: netFinancing,
        netChangeInCash,
      },
      openingCash, closingCash,
      bankCashMovement,
      isBalanced: Math.abs(netChangeInCash - bankCashMovement) < 0.01,
    };
}

router.get('/cash-flow', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const result = await computeCashFlow(req.user.companyId, fromDate, toDate);
    res.json({ ...result, reportTruth: getBadge('posted_gl_only') });
  } catch (error) {
    console.error('Error generating cash flow statement:', error);
    res.status(500).json({ error: 'Failed to generate cash flow statement' });
  }
});

/**
 * GET /api/reports/cash-flow/pdf
 * Same computeCashFlow() as /cash-flow above, rendered as a downloadable PDF.
 */
router.get('/cash-flow/pdf', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });
    const result = await computeCashFlow(req.user.companyId, fromDate, toDate);
    const company = await fetchCompanyForPdf(req.user.companyId);
    const pdfBuffer = await generateCashFlowPdf({ company, ...result });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="cash-flow-${fromDate}-to-${toDate}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generating cash flow PDF:', error);
    res.status(500).json({ error: 'Failed to generate cash flow PDF' });
  }
});

/**
 * GET /api/reports/division-profit-loss?fromDate=&toDate=
 *
 * Returns a complete side-by-side P&L for every division (segment value) in the company,
 * plus an "Untagged" column for journal lines with no segment_value_id, plus a Company Total.
 *
 * Response shape:
 * {
 *   fromDate, toDate,
 *   columns: [{ id, name, code, color }],   // one per division + { id:'untagged', name:'Untagged' } + { id:'total', name:'Total' }
 *   sections: { operating_income, cost_of_sales, other_income, operating_expense, depreciation_amort, finance_cost },
 *   // each section is an array of { id, code, name, sub_type, values: { [columnId]: balance } }
 *   totals: { [columnId]: { grossProfit, operatingProfit, netProfit, ... } }
 * }
 */
router.get('/division-profit-loss', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    if (!fromDate || !toDate) return res.status(400).json({ error: 'fromDate and toDate are required' });

    const companyId = req.user.companyId;

    // 1 — fetch all active segments + values for this company
    const { data: segments, error: segErr } = await supabase
      .from('coa_segments')
      .select('id, name, code')
      .eq('company_id', companyId)
      .eq('is_active', true);
    if (segErr) throw new Error(segErr.message);

    let divisionValues = [];
    if (segments && segments.length > 0) {
      const { data: vals, error: vErr } = await supabase
        .from('coa_segment_values')
        .select('id, segment_id, code, name, color, sort_order')
        .in('segment_id', segments.map(s => s.id))
        .eq('is_active', true)
        .order('sort_order').order('name');
      if (vErr) throw new Error(vErr.message);
      divisionValues = vals || [];
    }

    // 2 — build column list: one per division value + untagged + total
    const columns = [
      ...divisionValues.map(v => ({ id: String(v.id), name: v.name, code: v.code, color: v.color || null })),
      { id: 'untagged', name: 'Untagged', code: 'UNTAGGED', color: '#9ca3af' },
      { id: 'total',    name: 'Total',    code: 'TOTAL',    color: null }
    ];

    // 3 — fetch P&L data for each column (division, untagged, total)
    // Re-use fetchAccountBalances; accounts list is the same for all — fetch once then reuse
    const { accounts, lines: totalLines, journalCount } = await fetchAccountBalances(companyId, {
      fromDate, toDate, types: ['income', 'expense']
    });

    // aggregations keyed by column id
    const aggByColumn = {};

    // total
    aggByColumn['total'] = aggregateLines(totalLines);

    // untagged
    const { lines: untaggedLines } = await fetchAccountBalances(companyId, {
      fromDate, toDate, types: ['income', 'expense'], segmentValueId: 'untagged'
    });
    aggByColumn['untagged'] = aggregateLines(untaggedLines);

    // per division
    for (const dv of divisionValues) {
      const { lines: dvLines } = await fetchAccountBalances(companyId, {
        fromDate, toDate, types: ['income', 'expense'], segmentValueId: String(dv.id)
      });
      aggByColumn[String(dv.id)] = aggregateLines(dvLines);
    }

    // 4 — build sections
    const sectionKeys = ['operating_income', 'cost_of_sales', 'other_income', 'operating_expense', 'depreciation_amort', 'finance_cost'];
    const sections = {};
    sectionKeys.forEach(k => { sections[k] = []; });

    for (const a of accounts) {
      const effectiveSubType = a.sub_type ||
        (a.type === 'income' ? 'operating_income' : 'operating_expense');
      const targetSection = sections[effectiveSubType]
        ? effectiveSubType
        : (a.type === 'income' ? 'operating_income' : 'operating_expense');

      const values = {};
      for (const col of columns) {
        const agg = aggByColumn[col.id] || {};
        const d = parseFloat(agg[a.id]?.debit  || 0);
        const c = parseFloat(agg[a.id]?.credit || 0);
        values[col.id] = a.type === 'income' ? (c - d) : (d - c);
      }

      // only include row if at least one column has a non-zero balance
      const hasActivity = Object.values(values).some(v => Math.abs(v) > 0.001);
      if (!hasActivity) continue;

      sections[targetSection].push({
        id: a.id, code: a.code, name: a.name, type: a.type,
        sub_type: effectiveSubType, reporting_group: a.reporting_group,
        values
      });
    }

    // 5 — compute subtotals per column
    const sum = (section, colId) => sections[section].reduce((s, r) => s + (r.values[colId] || 0), 0);
    const totals = {};
    for (const col of columns) {
      const cid = col.id;
      const totalOperatingIncome   = sum('operating_income',   cid);
      const totalOtherIncome       = sum('other_income',       cid);
      const totalCostOfSales       = sum('cost_of_sales',      cid);
      const totalOperatingExpenses = sum('operating_expense',  cid);
      const totalDepreciation      = sum('depreciation_amort', cid);
      const totalFinanceCosts      = sum('finance_cost',       cid);
      const grossProfit     = totalOperatingIncome - totalCostOfSales;
      const operatingProfit = grossProfit + totalOtherIncome - totalOperatingExpenses - totalDepreciation;
      const netProfit       = operatingProfit - totalFinanceCosts;
      totals[cid] = {
        operatingIncome: totalOperatingIncome, otherIncome: totalOtherIncome,
        costOfSales: totalCostOfSales, grossProfit,
        operatingExpenses: totalOperatingExpenses, depreciation: totalDepreciation,
        operatingProfit, financeCosts: totalFinanceCosts, netProfit
      };
    }

    res.json({
      fromDate, toDate,
      columns,
      sections: {
        operatingIncome:   sections.operating_income,
        costOfSales:       sections.cost_of_sales,
        otherIncome:       sections.other_income,
        operatingExpenses: sections.operating_expense,
        depreciation:      sections.depreciation_amort,
        financeCosts:      sections.finance_cost,
      },
      totals,
      journalCount
    });

  } catch (error) {
    console.error('Error generating division P&L:', error);
    res.status(500).json({ error: 'Failed to generate division profit & loss report' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/reports/unallocated-bank-transactions
// Lists bank_transactions with status = 'unmatched' (confirmed but not yet
// allocated/journalised). This is the "silent gap" list that does NOT appear in
// the TB — the TB is correct in excluding these; this report surfaces them for
// management review so the accountant can track what still needs to be allocated.
//
// Query params:
//   bankAccountId  — optional, filter to one bank account
//   dateFrom       — optional YYYY-MM-DD
//   dateTo         — optional YYYY-MM-DD
//   limit, offset  — optional: which rows to return (count + totalAmount always
//                    cover ALL matching rows, so a page never understates the gap)
//
// 2026-12-08: reads every matching row via the shared fetchAllRows helper
// (PostgREST caps one request at 1000 rows, which silently cut count + total),
// and rejects invalid filters with 400 instead of quietly ignoring them.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/unallocated-bank-transactions', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { bankAccountId, dateFrom, dateTo } = req.query;
    const companyId = req.user.companyId;
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    if (dateFrom && !isoDate.test(dateFrom)) return res.status(400).json({ error: 'dateFrom must be YYYY-MM-DD' });
    if (dateTo && !isoDate.test(dateTo))     return res.status(400).json({ error: 'dateTo must be YYYY-MM-DD' });
    if (dateFrom && dateTo && dateFrom > dateTo) return res.status(400).json({ error: 'dateFrom is after dateTo' });
    const bankId = bankAccountId ? parseInt(bankAccountId, 10) : null;
    if (bankAccountId && !(bankId > 0)) return res.status(400).json({ error: 'bankAccountId must be a positive whole number' });
    const limit  = req.query.limit  !== undefined ? parseInt(req.query.limit, 10)  : null;
    const offset = req.query.offset !== undefined ? parseInt(req.query.offset, 10) : 0;
    if (limit !== null && !(limit > 0))   return res.status(400).json({ error: 'limit must be a positive whole number' });
    if (!(offset >= 0))                    return res.status(400).json({ error: 'offset must be 0 or more' });

    const { data: allRows, error } = await fetchAllRows(() => {
      let q = supabase
        .from('bank_transactions')
        .select(`
          id,
          date,
          description,
          amount,
          reference,
          bank_account_id,
          bank_accounts!bank_transactions_bank_account_id_fkey(
            id,
            name,
            account_number
          )
        `)
        .eq('company_id', companyId)
        .eq('status', 'unmatched');
      if (bankId)   q = q.eq('bank_account_id', bankId);
      if (dateFrom) q = q.gte('date', dateFrom);
      if (dateTo)   q = q.lte('date', dateTo);
      return q;
    });
    if (error) throw new Error(error.message);
    // fetchAllRows pages in id order; the report lists newest first
    const rows = (allRows || []).sort((a, b) =>
      (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || (b.id - a.id));

    const totalAmount = rows.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
    const shown = limit !== null ? rows.slice(offset, offset + limit) : rows.slice(offset);

    res.json({
      transactions: shown,
      count:       rows.length,
      returned:    shown.length,
      offset,
      hasMore:     offset + shown.length < rows.length,
      totalAmount: Number(totalAmount.toFixed(2)),
      filters: { bankAccountId: bankId, dateFrom: dateFrom || null, dateTo: dateTo || null },
      reportTruth: getBadge('mixed_gl_operational'),
    });

  } catch (error) {
    console.error('Error generating unallocated bank transactions report:', error);
    res.status(500).json({ error: 'Failed to generate unallocated bank transactions report' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/reports/bank-recon-history
// Lists all formal bank_recon_sessions for the company (from migration 047).
// Each row represents one completed bank reconciliation event with the
// statement date, closing balance, difference, and who performed it.
//
// Query params:
//   bankAccountId  — optional, filter to one bank account
//
// GET /api/reports/bank-recon-history/:sessionId
// Returns one session with its linked transactions.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/bank-recon-history', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { bankAccountId } = req.query;
    const companyId = req.user.companyId;

    let q = supabase
      .from('bank_recon_sessions')
      .select(`
        id,
        bank_account_id,
        statement_date,
        statement_closing_balance,
        cleared_balance,
        difference,
        transaction_count,
        created_at,
        created_by,
        bank_accounts!bank_recon_sessions_bank_account_id_fkey(
          id,
          name,
          account_number
        ),
        users!bank_recon_sessions_created_by_fkey(
          id,
          name:full_name,
          email
        )
      `)
      .eq('company_id', companyId)
      .order('statement_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (bankAccountId) q = q.eq('bank_account_id', Number(bankAccountId));

    const { data: sessions, error } = await q;
    if (error) throw new Error(error.message);

    res.json({ sessions: sessions || [], reportTruth: getBadge('diagnostic_reconciliation') });

  } catch (error) {
    console.error('Error generating bank recon history:', error);
    res.status(500).json({ error: 'Failed to generate bank reconciliation history' });
  }
});

router.get('/bank-recon-history/:sessionId', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const companyId = req.user.companyId;

    if (!sessionId || isNaN(sessionId)) {
      return res.status(400).json({ error: 'Invalid session ID' });
    }

    const { data: session, error: sessErr } = await supabase
      .from('bank_recon_sessions')
      .select(`
        id,
        bank_account_id,
        statement_date,
        statement_closing_balance,
        cleared_balance,
        difference,
        transaction_count,
        created_at,
        created_by,
        bank_accounts!bank_recon_sessions_bank_account_id_fkey(
          id,
          name,
          account_number
        ),
        users!bank_recon_sessions_created_by_fkey(
          id,
          name:full_name,
          email
        )
      `)
      .eq('id', sessionId)
      .eq('company_id', companyId)
      .single();

    if (sessErr || !session) {
      return res.status(404).json({ error: 'Reconciliation session not found' });
    }

    const { data: txns, error: txnErr } = await supabase
      .from('bank_transactions')
      .select('id, date, description, amount, reference, allocated_account_name, allocation_type, reconciled_at')
      .eq('recon_session_id', sessionId)
      .eq('company_id', companyId)
      .order('date', { ascending: true });

    if (txnErr) throw new Error(txnErr.message);

    res.json({ session, transactions: txns || [], reportTruth: getBadge('diagnostic_reconciliation') });

  } catch (error) {
    console.error('Error fetching bank recon session:', error);
    res.status(500).json({ error: 'Failed to fetch reconciliation session' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/accounting/reports/control-account-reconciliation
//
// Forensic reconciliation proof: compares GL control account balances against
// the corresponding sub-ledger outstanding balances.
//
//   AR: GL account 1100  vs  outstanding customer_invoices
//   AP: GL account 2000  vs  outstanding supplier_invoices
//
// Sign convention (consistent with rest of reports.js):
//   AR GL balance  = SUM(debit) − SUM(credit) → positive = receivable  (asset)
//   AP GL balance  = SUM(credit) − SUM(debit) → positive = payable    (liability)
//
// Query params:
//   asAt  — ISO date (YYYY-MM-DD), defaults to today
//   type  — 'ar' | 'ap' | 'both'  (default 'both')
// ─────────────────────────────────────────────────────────────────────────────
router.get('/control-account-reconciliation', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const asAt = req.query.asAt || new Date().toISOString().slice(0, 10);
    const type = req.query.type || 'both';

    const includeAR = type === 'ar' || type === 'both';
    const includeAP = type === 'ap' || type === 'both';

    const result = { asAt };
    if (includeAR) result.ar = await buildARReconciliation(companyId, asAt);
    if (includeAP) result.ap = await buildAPReconciliation(companyId, asAt);

    res.json({ ...result, reportTruth: getBadge('diagnostic_reconciliation') });
  } catch (error) {
    console.error('[reports.control-account-recon] Error:', error.message);
    res.status(500).json({ error: 'Failed to generate control account reconciliation' });
  }
});

// ─── Historical sub-ledger (migration 209) ───────────────────────────────────
// Adds each party's historical open balance as at asAt (FIFO, incl. the unallocated
// part of later live receipts — services/historicalPartyDocs.js) to the detail rows
// and returns the total. No history → 0 and the rows are untouched.
async function addHistoricalToRecon(companyId, partyType, asAt, details, { idKey, nameKey, table, unknown }) {
  const hist = await historicalOpenItemsByParty(companyId, partyType, asAt);
  let total = 0;
  for (const [pid, oi] of hist) {
    if (Math.abs(oi.balance) < 0.005) continue;
    let d = details.find(x => x[idKey] === pid);
    if (!d) {
      const { rows } = await db.query(`SELECT name FROM ${table} WHERE id = $1 AND company_id = $2`, [pid, companyId]);
      d = { [nameKey]: (rows[0] && rows[0].name) || unknown, [idKey]: pid, invoiceCount: 0, outstanding: 0 };
      details.push(d);
    }
    d.historical = oi.balance;
    d.invoiceCount += oi.open.length;
    d.outstanding = Math.round((d.outstanding + oi.balance) * 100) / 100;
    total += oi.balance;
  }
  return Math.round(total * 100) / 100;
}

// ─── AR helper: GL 1100 vs customer_invoices sub-ledger ──────────────────────
async function buildARReconciliation(companyId, asAt) {
  const warnings = [];

  // 1. AR control account — the company's account role (audit R9), not a fixed code
  const acct = await getRoleAccount(companyId, 'ar_control');
  if (!acct) {
    warnings.push('AR control account is not set (no account role and no asset account 1100). Choose it under Chart of Accounts → Account roles. GL balance cannot be calculated.');
  }

  // 2. GL balance: debit − credit (positive = receivable, asset normal balance)
  let glBalance = 0;
  if (acct) {
    const glRes = await db.query(
      `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.date <= $2
         AND jl.account_id = $3`,
      [companyId, asAt, acct.id]
    );
    const d = parseFloat(glRes.rows[0].d);
    const c = parseFloat(glRes.rows[0].c);
    glBalance = Math.round((d - c) * 100) / 100;

    // Warning: manual journals posting directly to 1100 (bypass sub-ledger)
    const manualRes = await db.query(
      `SELECT COUNT(DISTINCT j.id) AS cnt
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.date <= $2
         AND jl.account_id = $3
         AND (j.source_type = 'manual' OR j.source_type IS NULL)`,
      [companyId, asAt, acct.id]
    );
    const manualCount = parseInt(manualRes.rows[0].cnt || 0);
    if (manualCount > 0) {
      warnings.push(
        `${manualCount} manual journal(s) post directly to AR control account ${acct.code} and are not linked to customer invoices or payments. ` +
        `These may cause a GL vs sub-ledger difference.`
      );
    }
  }

  // 3. Sub-ledger: outstanding customer invoices as at asAt
  const slRes = await db.query(
    `SELECT COALESCE(SUM(total_amount - amount_paid), 0) AS subledger_balance, COUNT(*) AS invoice_count
     FROM customer_invoices
     WHERE company_id = $1
       AND date <= $2
       AND status NOT IN ('draft', 'void', 'cancelled')
       AND (total_amount - amount_paid) > 0.005`,
    [companyId, asAt]
  );
  // Audit R8 (2026-11-30): posted credit notes reduce the sub-ledger, exactly as
  // they reduce the AR control account in the GL (DR revenue/VAT, CR AR).
  const cnRes = await db.query(
    `SELECT customer_id, COALESCE(SUM(total_inc_vat), 0) AS credit
       FROM customer_credit_notes
      WHERE company_id = $1 AND status = 'posted' AND credit_note_date <= $2
      GROUP BY customer_id`,
    [companyId, asAt]
  );
  const creditByCustomer = new Map(cnRes.rows.map(r => [r.customer_id == null ? null : parseInt(r.customer_id), parseFloat(r.credit || 0)]));
  const creditTotal = [...creditByCustomer.values()].reduce((a, b) => a + b, 0);
  let subledgerBalance = Math.round((parseFloat(slRes.rows[0].subledger_balance || 0) - creditTotal) * 100) / 100;
  const invoiceCount     = parseInt(slRes.rows[0].invoice_count || 0);

  // 4. Warning: invoices posted (sent/part_paid) but journal_id missing
  const orphanInvRes = await db.query(
    `SELECT COUNT(*) AS cnt FROM customer_invoices
     WHERE company_id = $1 AND status IN ('sent', 'part_paid') AND journal_id IS NULL`,
    [companyId]
  );
  const orphanInvCount = parseInt(orphanInvRes.rows[0].cnt || 0);
  if (orphanInvCount > 0) {
    warnings.push(
      `${orphanInvCount} customer invoice(s) with status 'sent' or 'part_paid' have no linked GL journal. ` +
      `These appear in the sub-ledger but NOT in the GL.`
    );
  }

  // 5. Warning: customer payments with no GL journal
  const orphanPayRes = await db.query(
    `SELECT COUNT(*) AS cnt FROM customer_payments WHERE company_id = $1 AND journal_id IS NULL`,
    [companyId]
  );
  const orphanPayCount = parseInt(orphanPayRes.rows[0].cnt || 0);
  if (orphanPayCount > 0) {
    warnings.push(
      `${orphanPayCount} customer payment(s) have no linked GL journal. ` +
      `These reduce the sub-ledger but NOT the GL.`
    );
  }

  // 6. Detail breakdown by customer
  const detailRes = await db.query(
    `SELECT
       ci.customer_id,
       MAX(COALESCE(c.name, 'Unknown Customer')) AS customer_name,
       COUNT(*)            AS invoice_count,
       COALESCE(SUM(ci.total_amount - ci.amount_paid), 0) AS outstanding
     FROM customer_invoices ci
     LEFT JOIN customers c ON c.id = ci.customer_id AND c.company_id = ci.company_id
     WHERE ci.company_id = $1
       AND ci.date <= $2
       AND ci.status NOT IN ('draft', 'void', 'cancelled')
       AND (ci.total_amount - ci.amount_paid) > 0.005
     GROUP BY ci.customer_id
     ORDER BY outstanding DESC`,
    [companyId, asAt]
  );
  const details = detailRes.rows.map(r => {
    const customerId = r.customer_id ? parseInt(r.customer_id) : null;
    const credit = creditByCustomer.get(customerId) || 0;
    creditByCustomer.delete(customerId);
    return {
      customerName: r.customer_name,
      customerId,
      invoiceCount: parseInt(r.invoice_count),
      creditNotes:  Math.round(credit * 100) / 100,
      outstanding:  Math.round((parseFloat(r.outstanding || 0) - credit) * 100) / 100,
    };
  });
  // Customers with credit notes but no open invoice show a credit balance.
  for (const [customerId, credit] of creditByCustomer) {
    details.push({ customerName: customerId ? `Customer #${customerId}` : 'Credit notes without a customer',
      customerId, invoiceCount: 0, creditNotes: Math.round(credit * 100) / 100, outstanding: Math.round(-credit * 100) / 100 });
  }

  // Migration 209: imported historical customer documents (no GL of their own — the
  // TB opening carries them in the control account).
  const historicalTotal = await addHistoricalToRecon(companyId, 'customer', asAt, details,
    { idKey: 'customerId', nameKey: 'customerName', table: 'customers', unknown: 'Unknown Customer' });
  subledgerBalance = Math.round((subledgerBalance + historicalTotal) * 100) / 100;

  const difference   = Math.round((glBalance - subledgerBalance) * 100) / 100;
  const isReconciled = Math.abs(difference) < 0.01;

  return {
    controlAccountCode: acct ? acct.code : null,
    controlAccountName: acct ? acct.name : 'Accounts Receivable (account role not set)',
    glBalance,
    subledgerBalance,
    difference,
    isReconciled,
    customerCount: details.length,
    invoiceCount,
    warnings,
    details,
  };
}

// ─── AP helper: GL 2000 vs supplier_invoices sub-ledger ──────────────────────
async function buildAPReconciliation(companyId, asAt) {
  const warnings = [];

  // 1. AP control account — the company's account role (audit R9), not a fixed code
  const acct = await getRoleAccount(companyId, 'ap_control');
  if (!acct) {
    warnings.push('AP control account is not set (no account role and no liability account 2000). Choose it under Chart of Accounts → Account roles. GL balance cannot be calculated.');
  }

  // 2. GL balance: credit − debit (positive = payable, liability normal balance)
  let glBalance = 0;
  if (acct) {
    const glRes = await db.query(
      `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.date <= $2
         AND jl.account_id = $3`,
      [companyId, asAt, acct.id]
    );
    const d = parseFloat(glRes.rows[0].d);
    const c = parseFloat(glRes.rows[0].c);
    glBalance = Math.round((c - d) * 100) / 100; // SIGN FLIP for liability account

    // Warning: manual journals posting directly to 2000 (bypass sub-ledger)
    const manualRes = await db.query(
      `SELECT COUNT(DISTINCT j.id) AS cnt
       FROM journal_lines jl
       INNER JOIN journals j ON j.id = jl.journal_id
       WHERE j.company_id = $1
         AND j.status IN ('posted', 'reversed')
         AND j.date <= $2
         AND jl.account_id = $3
         AND (j.source_type = 'manual' OR j.source_type IS NULL)`,
      [companyId, asAt, acct.id]
    );
    const manualCount = parseInt(manualRes.rows[0].cnt || 0);
    if (manualCount > 0) {
      warnings.push(
        `${manualCount} manual journal(s) post directly to AP control account ${acct.code} and are not linked to supplier invoices or payments. ` +
        `These may cause a GL vs sub-ledger difference.`
      );
    }
  }

  // 3. Sub-ledger: outstanding supplier invoices as at asAt
  const slRes = await db.query(
    `SELECT COALESCE(SUM(total_amount - amount_paid), 0) AS subledger_balance, COUNT(*) AS invoice_count
     FROM supplier_invoices
     WHERE company_id = $1
       AND date <= $2
       AND status NOT IN ('draft', 'cancelled', 'void')
       AND (total_amount - amount_paid) > 0.005`,
    [companyId, asAt]
  );
  // Supplier credit notes (migration 203): credit applied to an invoice is already in
  // its amount_paid; unapplied credit (posted, dated on/before asAt) reduces the sub-ledger.
  const unappliedCredit = await unappliedCreditBySupplier(companyId, { asAt });
  const unappliedTotal = [...unappliedCredit.values()].reduce((s, v) => s + v, 0);
  let subledgerBalance = Math.round((parseFloat(slRes.rows[0].subledger_balance || 0) - unappliedTotal) * 100) / 100;
  const invoiceCount     = parseInt(slRes.rows[0].invoice_count || 0);

  // 4. Warning: invoices posted (unpaid/part_paid) but journal_id missing
  const orphanInvRes = await db.query(
    `SELECT COUNT(*) AS cnt FROM supplier_invoices
     WHERE company_id = $1 AND status IN ('unpaid', 'part_paid') AND journal_id IS NULL`,
    [companyId]
  );
  const orphanInvCount = parseInt(orphanInvRes.rows[0].cnt || 0);
  if (orphanInvCount > 0) {
    warnings.push(
      `${orphanInvCount} supplier invoice(s) with status 'unpaid' or 'part_paid' have no linked GL journal. ` +
      `These appear in the sub-ledger but NOT in the GL.`
    );
  }

  // 5. Warning: supplier payments with no GL journal
  const orphanPayRes = await db.query(
    `SELECT COUNT(*) AS cnt FROM supplier_payments WHERE company_id = $1 AND journal_id IS NULL`,
    [companyId]
  );
  const orphanPayCount = parseInt(orphanPayRes.rows[0].cnt || 0);
  if (orphanPayCount > 0) {
    warnings.push(
      `${orphanPayCount} supplier payment(s) have no linked GL journal. ` +
      `These reduce the sub-ledger but NOT the GL.`
    );
  }

  // 6. Detail breakdown by supplier
  const detailRes = await db.query(
    `SELECT
       si.supplier_id,
       MAX(s.name)  AS supplier_name,
       COUNT(*)     AS invoice_count,
       COALESCE(SUM(si.total_amount - si.amount_paid), 0) AS outstanding
     FROM supplier_invoices si
     LEFT JOIN suppliers s ON s.id = si.supplier_id AND s.company_id = si.company_id
     WHERE si.company_id = $1
       AND si.date <= $2
       AND si.status NOT IN ('draft', 'cancelled', 'void')
       AND (si.total_amount - si.amount_paid) > 0.005
     GROUP BY si.supplier_id
     ORDER BY outstanding DESC`,
    [companyId, asAt]
  );
  const details = detailRes.rows.map(r => ({
    supplierName: r.supplier_name || 'Unknown Supplier',
    supplierId:   r.supplier_id ? parseInt(r.supplier_id) : null,
    invoiceCount: parseInt(r.invoice_count),
    outstanding:  Math.round(parseFloat(r.outstanding || 0) * 100) / 100,
  }));
  for (const [sid, credit] of unappliedCredit) {
    let d = details.find(x => x.supplierId === sid);
    if (!d) {
      const { rows } = await db.query('SELECT name FROM suppliers WHERE id = $1 AND company_id = $2', [sid, companyId]);
      d = { supplierName: (rows[0] && rows[0].name) || 'Unknown Supplier', supplierId: sid, invoiceCount: 0, outstanding: 0 };
      details.push(d);
    }
    d.unappliedCredit = credit;
    d.outstanding = Math.round((d.outstanding - credit) * 100) / 100;
  }

  // Migration 209: imported historical supplier documents (no GL of their own — the
  // TB opening carries them in the control account).
  const historicalTotal = await addHistoricalToRecon(companyId, 'supplier', asAt, details,
    { idKey: 'supplierId', nameKey: 'supplierName', table: 'suppliers', unknown: 'Unknown Supplier' });
  subledgerBalance = Math.round((subledgerBalance + historicalTotal) * 100) / 100;

  const difference   = Math.round((glBalance - subledgerBalance) * 100) / 100;
  const isReconciled = Math.abs(difference) < 0.01;

  return {
    controlAccountCode: acct ? acct.code : null,
    controlAccountName: acct ? acct.name : 'Accounts Payable (account role not set)',
    glBalance,
    subledgerBalance,
    difference,
    isReconciled,
    supplierCount: details.length,
    invoiceCount,
    warnings,
    details,
  };
}

module.exports = router;
