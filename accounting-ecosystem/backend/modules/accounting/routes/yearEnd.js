/**
 * ============================================================================
 * Year-End Close & Opening Balances — Route Handler
 * ============================================================================
 * Prefix: /api/accounting/year-end  (mounted in index.js)
 *
 * Routes:
 *   GET  /records            — list all year-end close records for the company
 *   GET  /years              — financial years (from the company's year end) + closed/open status
 *   GET  /preview            — read-only: checks + closing journal + lock plan (Year-End screen)
 *   POST /close              — execute year-end close (creates closing journal)
 *   POST /opening-balances   — create and post an opening balance journal
 *
 * Year-End Close logic:
 *   1. Guard: no duplicate close for same (company, fromDate, toDate) — 409
 *   2. Retained earnings account = account role 'retained_earnings' (accountRoles.js; standard 3100) — 422 if missing
 *   (the checks and the closing journal live in buildClosePlan(), shared with GET /preview)
 *   3. Fetch all posted P&L (income/expense) journal lines in the year range
 *   4. Build closing journal:
 *        income accounts  → DEBIT  each by its net credit balance (zeros income)
 *        expense accounts → CREDIT each by its net debit balance  (zeros expenses)
 *        net to retained earnings: CREDIT if profit, DEBIT if loss
 *   5. Validate journal balances (safety check — math guarantees balance)
 *   6. Atomic pg transaction: INSERT journal header (posted) + lines + close record
 *   7. Same transaction: lock the WHOLE financial year (default; see planYearLock)
 *
 * Opening Balances logic:
 *   - Validate debits = credits via JournalService
 *   - Guard period lock
 *   - createDraftJournal + postJournal (standard flow, source_type='opening_balance')
 *
 * Atomicity guarantee:
 *   The year-end close uses a direct pg client transaction — journal header,
 *   all lines, and year_end_close_records row are committed together or not at all.
 *   If the transaction fails nothing is written. No orphaned journals possible.
 *
 * The closing journal is posted directly (status='posted', posted_at=NOW())
 * without going through JournalService.postJournal — this is intentional.
 * Closing entries are internal accounting movements, not VAT-generating events.
 * Running them through postJournal would attempt (and fail) VAT assignment.
 * ============================================================================
 */

const express = require('express');
const { supabase } = require('../../../config/database');
const db = require('../config/database'); // direct pg Pool — for atomic write
const { authenticate, hasPermission } = require('../middleware/auth');
const JournalService = require('../services/journalService');
const AuditLogger = require('../services/auditLogger');
const AccountLookups = require('../services/accountLookups');
const { fyStartMonthFromYearEnd } = require('../services/profitLossService');

const router = express.Router();

// ─── Permission helpers ───────────────────────────────────────────────────────

function requireAccountant(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  const allowed = ['admin', 'accountant', 'business_owner', 'super_admin'];
  if (req.user.isSuperAdmin || allowed.includes(req.user.role)) return next();
  return res.status(403).json({ error: 'Year-end close requires accountant or admin access' });
}

// ─── Year lock planning (audit R7, 2026-12-01) ───────────────────────────────
// A closed year must be fully locked: every day from fromDate to toDate. Periods never
// overlap (enforced by POST /periods), so the plan is:
//   - periods fully inside the year → lock them
//   - days of the year no period covers → create locked periods for those gaps
//   - a period that runs past either end of the year → STOP: locking it would also lock
//     days outside the year (e.g. a 6-year period would lock future months). The user
//     must split it first, or deliberately close with lockPeriod=false.

function addDaysYmd(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

/**
 * @param {(text: string, params: any[]) => Promise<{rows: any[]}>} query  pg query fn (pool or tx client)
 * @returns {Promise<{inside: object[], straddling: object[], gaps: {from: string, to: string}[]}>}
 */
async function planYearLock(query, companyId, fromDate, toDate, { forUpdate = false } = {}) {
  const { rows } = await query(
    `SELECT id, to_char(from_date, 'YYYY-MM-DD') AS from_date,
            to_char(to_date, 'YYYY-MM-DD') AS to_date, is_locked
       FROM accounting_periods
      WHERE company_id = $1 AND from_date <= $3 AND to_date >= $2
      ORDER BY from_date${forUpdate ? ' FOR UPDATE' : ''}`,
    [companyId, fromDate, toDate]
  );
  const straddling = rows.filter(r => r.from_date < fromDate || r.to_date > toDate);
  const inside     = rows.filter(r => r.from_date >= fromDate && r.to_date <= toDate);
  const gaps = [];
  let cursor = fromDate;
  for (const r of inside) {
    if (r.from_date > cursor) gaps.push({ from: cursor, to: addDaysYmd(r.from_date, -1) });
    const next = addDaysYmd(r.to_date, 1);
    if (next > cursor) cursor = next;
  }
  if (cursor <= toDate) gaps.push({ from: cursor, to: toDate });
  return { inside, straddling, gaps };
}

function straddleError(straddling, fromDate, toDate) {
  const list = straddling.map(p => `${p.from_date} to ${p.to_date}`).join(', ');
  return `Accounting period ${list} runs past the financial year ${fromDate} to ${toDate}. ` +
         'Locking it would also lock dates outside this year. Split that period on Accounting Periods first, ' +
         'or close the year with lockPeriod=false to leave it open on purpose.';
}

// ─── Close plan — shared by GET /preview and POST /close (2026-12-01) ─────────
// One function computes the checks and the closing journal, so what the Year-End
// screen previews is exactly what the close writes. Read-only.

const r2 = n => Math.round(n * 100) / 100;
const todayYmd = () => new Date().toISOString().slice(0, 10);

function lastDayOfMonth(y, m) { // m = 1..12
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** Pure: the financial year that ENDS in endYear for a start month (SA naming: FY2026 = Mar 2025 – Feb 2026). */
function financialYearRange(endYear, fyStartMonth) {
  if (fyStartMonth === 1) return { fromDate: `${endYear}-01-01`, toDate: `${endYear}-12-31`, label: `FY${endYear}` };
  const startYear = endYear - 1;
  return {
    fromDate: `${startYear}-${String(fyStartMonth).padStart(2, '0')}-01`,
    toDate: lastDayOfMonth(endYear, fyStartMonth - 1),
    label: `FY${endYear}`,
  };
}

/**
 * Pure: closing journal lines from P&L balances (income → debit, expense → credit,
 * net to retained earnings). Same rules the close always used.
 */
function buildClosingLines(plRows, reAccount) {
  const lines = [];
  let totalIncome = 0;
  let totalExpense = 0;
  for (const r of plRows) {
    const debit = parseFloat(r.debit);
    const credit = parseFloat(r.credit);
    const base = { accountId: r.id, code: r.code, name: r.name, type: r.type, description: `Year-end close: ${r.name}` };
    if (r.type === 'income') {
      const netCredit = credit - debit;
      if (Math.abs(netCredit) <= 0.004) continue;
      lines.push({ ...base, debit: netCredit > 0 ? r2(netCredit) : 0, credit: netCredit < 0 ? r2(-netCredit) : 0 });
      totalIncome += netCredit;
    } else if (r.type === 'expense') {
      const netDebit = debit - credit;
      if (Math.abs(netDebit) <= 0.004) continue;
      lines.push({ ...base, debit: netDebit < 0 ? r2(-netDebit) : 0, credit: netDebit > 0 ? r2(netDebit) : 0 });
      totalExpense += netDebit;
    }
  }
  const netIncome = r2(totalIncome - totalExpense);
  if (lines.length && reAccount && Math.abs(netIncome) > 0.004) {
    lines.push({
      accountId: reAccount.id, code: reAccount.code, name: reAccount.name, type: 'equity',
      description: netIncome > 0
        ? 'Year-end close: net profit transferred to retained earnings'
        : 'Year-end close: net loss deducted from retained earnings',
      debit: netIncome < 0 ? r2(-netIncome) : 0,
      credit: netIncome > 0 ? r2(netIncome) : 0,
    });
  }
  const totalDebit = r2(lines.reduce((s, l) => s + (l.debit || 0), 0));
  const totalCredit = r2(lines.reduce((s, l) => s + (l.credit || 0), 0));
  return { lines, totalIncome: r2(totalIncome), totalExpense: r2(totalExpense), netIncome, totalDebit, totalCredit };
}

async function buildClosePlan(companyId, fromDate, toDate, { lockPeriod = true, today = todayYmd() } = {}) {
  const checks = [];
  const block = (code, message, httpStatus = 422, extra) => checks.push({ code, severity: 'block', message, httpStatus, extra });
  const warn = (code, message, count) => checks.push({ code, severity: 'warn', message, count });

  if (toDate > today) {
    block('year_not_ended', `This financial year ends on ${toDate} — it has not ended yet. Close it after its last day.`);
  }

  const { rows: closed } = await db.query(
    `SELECT id, financial_year_label, to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date
       FROM year_end_close_records
      WHERE company_id = $1 AND status = 'closed' AND from_date <= $3 AND to_date >= $2`,
    [companyId, fromDate, toDate]
  );
  const exact = closed.find(r => r.from_date === fromDate && r.to_date === toDate);
  if (exact) block('already_closed', `${exact.financial_year_label} (${fromDate} to ${toDate}) is already closed.`, 409, { existingRecord: exact });
  const overlapping = closed.filter(r => r !== exact);
  if (overlapping.length) {
    block('overlaps_closed_year', 'These dates overlap a year that is already closed: ' +
      overlapping.map(r => `${r.financial_year_label} (${r.from_date} to ${r.to_date})`).join(', ') + '.');
  }

  const reAccount = await AccountLookups.getRetainedEarningsAccount(companyId);
  if (!reAccount) {
    block('retained_earnings_missing', 'No Retained Earnings account is set. Choose it under Chart of Accounts → Account roles ' +
      '(standard code 3100, an active equity account).');
  }

  if (await JournalService.isPeriodLocked(companyId, toDate)) {
    block('closing_date_locked', `The closing date ${toDate} falls within a locked accounting period. ` +
      'Unlock the period before running year-end close.');
  }

  let lockPlan = null;
  if (lockPeriod) {
    lockPlan = await planYearLock((t, p) => db.query(t, p), companyId, fromDate, toDate);
    if (lockPlan.straddling.length) {
      block('period_straddles_year', straddleError(lockPlan.straddling, fromDate, toDate), 422, { straddlingPeriods: lockPlan.straddling });
    }
  } else {
    warn('left_open', 'The year will be closed but NOT locked — entries can still be posted into it afterwards.');
  }

  // P&L balances for the year, summed in SQL (audit R1: posted + reversed net to
  // zero; no row cap; inactive accounts included so they close too).
  const { rows: plRows } = await db.query(
    `SELECT a.id, a.code, a.name, a.type,
            COALESCE(SUM(jl.debit), 0)::numeric  AS debit,
            COALESCE(SUM(jl.credit), 0)::numeric AS credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE j.company_id = $1
        AND a.company_id = $1
        AND j.status IN ('posted', 'reversed')
        AND j.date >= $2 AND j.date <= $3
        AND a.type IN ('income', 'expense')
      GROUP BY a.id, a.code, a.name, a.type
      ORDER BY a.code`,
    [companyId, fromDate, toDate]
  );
  const journal = buildClosingLines(plRows, reAccount);
  if (plRows.length === 0) {
    block('no_activity', 'No posted income or expense entries found in the specified date range. Nothing to close.');
  } else if (journal.lines.length === 0) {
    block('nothing_to_close', 'All income and expense accounts have zero balance — nothing to close.');
  } else if (Math.abs(journal.totalDebit - journal.totalCredit) > 0.01) {
    block('out_of_balance', 'Internal error: computed closing journal is out of balance. Please contact support.', 500,
      { debug: { totalDebit: journal.totalDebit, totalCredit: journal.totalCredit } });
  }

  // Warnings: things an accountant wants to know before closing (they do not block).
  const [drafts, bank, earlier] = await Promise.all([
    db.query(`SELECT COUNT(*)::int AS n FROM journals WHERE company_id = $1 AND status = 'draft' AND date >= $2 AND date <= $3`,
      [companyId, fromDate, toDate]),
    db.query(`SELECT COUNT(*)::int AS n FROM bank_transactions WHERE company_id = $1 AND status = 'unmatched' AND date >= $2 AND date <= $3`,
      [companyId, fromDate, toDate]),
    db.query(
      `SELECT COUNT(*)::int AS n, to_char(MIN(j.date), 'YYYY-MM-DD') AS first_date
         FROM journal_lines jl
         JOIN journals j ON j.id = jl.journal_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE j.company_id = $1 AND a.company_id = $1
          AND j.status IN ('posted', 'reversed')
          AND j.date < $2
          AND a.type IN ('income', 'expense')
          AND j.source_type IS DISTINCT FROM 'year_end_close'
          AND NOT EXISTS (SELECT 1 FROM year_end_close_records r
                           WHERE r.company_id = $1 AND r.status = 'closed' AND j.date BETWEEN r.from_date AND r.to_date)`,
      [companyId, fromDate]),
  ]);
  const nDrafts = drafts.rows[0].n;
  if (nDrafts) warn('draft_journals', `${nDrafts} draft journal(s) are dated in this year. Drafts are not included in the close — post or delete them first.`, nDrafts);
  const nBank = bank.rows[0].n;
  if (nBank) warn('unallocated_bank', `${nBank} bank transaction(s) in this year are not allocated yet, so the profit may still change.`, nBank);
  const nEarlier = earlier.rows[0].n;
  if (nEarlier) {
    warn('earlier_year_open', `There are income/expense entries before ${fromDate} (from ${earlier.rows[0].first_date}) in a year that was never closed. ` +
      'Close earlier years first, oldest first.', nEarlier);
  }

  return {
    fromDate, toDate,
    canClose: !checks.some(c => c.severity === 'block'),
    checks,
    reAccount,
    closingLines: journal.lines,
    totals: { income: journal.totalIncome, expense: journal.totalExpense, debit: journal.totalDebit, credit: journal.totalCredit },
    netIncome: journal.netIncome,
    lockPeriod,
    lockPlan: lockPlan && {
      lock: lockPlan.inside.filter(p => !p.is_locked),
      alreadyLocked: lockPlan.inside.filter(p => p.is_locked),
      create: lockPlan.gaps,
      straddling: lockPlan.straddling,
    },
  };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/**
 * GET /api/accounting/year-end/records
 * List all year-end close records for the authenticated company.
 */
router.get('/records', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('year_end_close_records')
      .select('*')
      .eq('company_id', req.user.companyId)
      .order('from_date', { ascending: false });

    if (error) throw new Error(error.message);

    res.json({ records: data || [] });
  } catch (err) {
    console.error('[year-end] GET /records error:', err.message);
    res.status(500).json({ error: 'Failed to fetch year-end close records' });
  }
});

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /api/accounting/year-end/years
 * Financial years from the company's year end (companies.financial_year_end):
 * the current one + up to 5 earlier ones, back to the year of the first journal.
 * Each with its close record (if any). Read-only.
 */
router.get('/years', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const [{ data: company, error: cErr }, { rows: first }, { rows: records }] = await Promise.all([
      supabase.from('companies').select('financial_year_end').eq('id', companyId).maybeSingle(),
      db.query(`SELECT to_char(MIN(date), 'YYYY-MM-DD') AS d FROM journals
                 WHERE company_id = $1 AND status IN ('posted', 'reversed') AND source_type IS DISTINCT FROM 'year_end_close'`, [companyId]),
      db.query(`SELECT r.id, r.financial_year_label, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date,
                       r.closing_journal_id, r.closed_at, r.net_amount, r.status, u.full_name AS closed_by,
                       r.reopened_at, r.reopen_reason, ru.full_name AS reopened_by
                  FROM year_end_close_records r LEFT JOIN users u ON u.id = r.closed_by_user_id
                  LEFT JOIN users ru ON ru.id = r.reopened_by_user_id
                 WHERE r.company_id = $1 ORDER BY r.from_date DESC`, [companyId]),
    ]);
    if (cErr) throw new Error(cErr.message);

    const yearEndSet = !!(company && company.financial_year_end && String(company.financial_year_end).trim());
    const startMonth = fyStartMonthFromYearEnd(company && company.financial_year_end);
    const today = todayYmd();
    let endYear = parseInt(today.slice(0, 4), 10) + 1;
    while (financialYearRange(endYear, startMonth).fromDate > today) endYear--; // the FY containing today
    const firstDate = first[0] && first[0].d;

    const years = [];
    for (let y = endYear; y > endYear - 6; y--) {
      const fy = financialYearRange(y, startMonth);
      if (firstDate && fy.toDate < firstDate && years.length >= 1) break;
      const same = r => r.from_date === fy.fromDate && r.to_date === fy.toDate;
      const record = records.find(r => same(r) && r.status === 'closed') || null;
      const reopened = records.filter(r => same(r) && r.status === 'reopened');
      years.push({ ...fy, ended: fy.toDate < today, record, reopened });
    }
    res.json({ yearEndSet, financialYearEnd: (company && company.financial_year_end) || null, firstJournalDate: firstDate || null, years, records });
  } catch (err) {
    console.error('[year-end] GET /years error:', err.message);
    res.status(500).json({ error: 'Failed to load financial years' });
  }
});

/**
 * GET /api/accounting/year-end/preview?fromDate=&toDate=&lockPeriod=
 * Everything POST /close would do, without writing: blocking checks, warnings,
 * the closing journal lines, net profit/loss and which periods get locked/created.
 */
router.get('/preview', authenticate, hasPermission('report.view'), async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    if (!YMD.test(String(fromDate || '')) || !YMD.test(String(toDate || ''))) {
      return res.status(400).json({ error: 'fromDate and toDate (YYYY-MM-DD) are required' });
    }
    if (fromDate > toDate) return res.status(400).json({ error: 'fromDate must be before or equal to toDate' });
    const lockPeriod = req.query.lockPeriod !== 'false';
    const plan = await buildClosePlan(req.user.companyId, fromDate, toDate, { lockPeriod });
    // eslint-disable-next-line no-unused-vars
    res.json({ ...plan, checks: plan.checks.map(({ httpStatus, extra, ...c }) => c) });
  } catch (err) {
    console.error('[year-end] GET /preview error:', err.message);
    res.status(500).json({ error: 'Could not prepare the year-end preview: ' + err.message });
  }
});

/**
 * POST /api/accounting/year-end/close
 * Execute year-end close for a financial year period.
 *
 * Request body:
 *   fromDate           {string}  YYYY-MM-DD — start of financial year
 *   toDate             {string}  YYYY-MM-DD — end of financial year (closing journal date)
 *   financialYearLabel {string}  e.g. "2025" or "FY2025"
 *   lockPeriod         {boolean} DEFAULT TRUE (audit R7, 2026-12-01): lock the whole financial
 *                      year in the same transaction as the closing journal. Send false only to
 *                      deliberately leave the year open (audited). Re-opening later = admin unlock
 *                      on Accounting Periods, which is audited too.
 */
router.post('/close', authenticate, requireAccountant, async (req, res) => {
  try {
    const { fromDate, toDate, financialYearLabel } = req.body;
    const lockPeriod = !(req.body.lockPeriod === false || req.body.lockPeriod === 'false');
    const companyId = req.user.companyId;
    const userId    = req.user.id;

    // ── 1. Input validation ──────────────────────────────────────────────────
    if (!fromDate || !toDate || !financialYearLabel) {
      return res.status(400).json({ error: 'fromDate, toDate, and financialYearLabel are required' });
    }
    if (fromDate > toDate) {
      return res.status(400).json({ error: 'fromDate must be before or equal to toDate' });
    }
    if (typeof financialYearLabel !== 'string' || financialYearLabel.trim().length === 0) {
      return res.status(400).json({ error: 'financialYearLabel must be a non-empty string' });
    }

    // ── 2. Idempotency — block duplicate close for same period ───────────────
    const { data: existingClose, error: existErr } = await supabase
      .from('year_end_close_records')
      .select('id, closing_journal_id, closed_at')
      .eq('company_id', companyId)
      .eq('from_date', fromDate)
      .eq('to_date', toDate)
      .eq('status', 'closed')   // a re-opened year (migration 204) may be closed again
      .maybeSingle();

    if (existErr) throw new Error(existErr.message);
    if (existingClose) {
      await AuditLogger.logUserAction(
        req,
        'YEAR_END_CLOSE_BLOCKED',
        'YEAR_END_CLOSE_RECORD',
        existingClose.id,
        null,
        {
          reason: 'duplicate',
          existingRecordId: existingClose.id,
          fromDate,
          toDate,
          financialYearLabel,
          existingClosingJournalId: existingClose.closing_journal_id,
          existingClosedAt: existingClose.closed_at,
        },
        `Year-end close blocked: period ${financialYearLabel} (${fromDate}–${toDate}) already closed`
      );
      return res.status(409).json({
        error: 'Year-end close has already been completed for this period',
        existingRecord: existingClose
      });
    }

    // ── 3–7. Shared plan (same code as GET /preview): checks + closing journal ─
    // Blocks keep the original order and status codes: retained earnings missing,
    // closing date locked, period running past the year, nothing to close, imbalance.
    const plan = await buildClosePlan(companyId, fromDate, toDate, { lockPeriod });
    const blocking = plan.checks.find(c => c.severity === 'block');
    if (blocking) {
      if (blocking.httpStatus === 500) console.error('[year-end] plan blocked:', blocking.message, blocking.extra);
      return res.status(blocking.httpStatus).json({ error: blocking.message, code: blocking.code, ...(blocking.extra || {}) });
    }
    const { reAccount, netIncome } = plan;
    const closingLines = plan.closingLines;

    // ── 8. Atomic write ───────────────────────────────────────────────────────
    // Journal header (posted directly) + all lines + close record — one transaction.
    // The closing journal bypasses JournalService.postJournal intentionally:
    // year-end closing entries are not VAT-generating transactions.
    const client = await db.getClient();
    let closingJournalId;
    let periodLockResult = null;
    try {
      await client.query('BEGIN');

      // Insert journal header with status='posted' directly
      const jRes = await client.query(
        `INSERT INTO journals
           (company_id, date, reference, description, status, source_type,
            created_by_user_id, posted_at, posted_by_user_id, metadata)
         VALUES ($1, $2, $3, $4, 'posted', 'year_end_close', $5, NOW(), $5, $6::jsonb)
         RETURNING id`,
        [
          companyId,
          toDate,
          `YEC-${financialYearLabel}`,
          `Year-end closing entry — ${financialYearLabel} (${fromDate} to ${toDate})`,
          userId,
          JSON.stringify({
            financial_year_label: financialYearLabel,
            from_date:  fromDate,
            to_date:    toDate,
            net_income: netIncome
          })
        ]
      );
      closingJournalId = jRes.rows[0].id;

      // Insert all closing journal lines
      for (let i = 0; i < closingLines.length; i++) {
        const line = closingLines[i];
        await client.query(
          `INSERT INTO journal_lines
             (journal_id, account_id, line_number, description, debit, credit)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            closingJournalId,
            line.accountId,
            i + 1,
            line.description,
            line.debit  || 0,
            line.credit || 0,
          ]
        );
      }

      // Insert the year_end_close_records row (unique constraint guards idempotency)
      await client.query(
        `INSERT INTO year_end_close_records
           (company_id, financial_year_label, from_date, to_date,
            closing_journal_id, closed_by_user_id, net_amount)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [companyId, financialYearLabel, fromDate, toDate, closingJournalId, userId, netIncome]
      );

      // Lock the whole year in the SAME transaction: closed and locked together, or neither.
      if (lockPeriod) {
        const plan = await planYearLock((t, p) => client.query(t, p), companyId, fromDate, toDate, { forUpdate: true });
        if (plan.straddling.length) throw new Error(straddleError(plan.straddling, fromDate, toDate));

        const toLock = plan.inside.filter(p => !p.is_locked).map(p => p.id);
        if (toLock.length) {
          await client.query(
            `UPDATE accounting_periods SET is_locked = true, locked_by_user_id = $2
              WHERE company_id = $1 AND id = ANY($3::int[])`,
            [companyId, userId, toLock]
          );
        }
        const created = [];
        for (const g of plan.gaps) {
          const { rows } = await client.query(
            `INSERT INTO accounting_periods (company_id, from_date, to_date, is_locked, locked_by_user_id)
             VALUES ($1, $2, $3, true, $4) RETURNING id`,
            [companyId, g.from, g.to, userId]
          );
          created.push({ id: rows[0].id, from_date: g.from, to_date: g.to });
        }
        periodLockResult = {
          success: true,
          message: 'Financial year locked',
          lockedPeriodIds: toLock,
          alreadyLockedPeriodIds: plan.inside.filter(p => p.is_locked).map(p => p.id),
          createdPeriods: created,
        };
      }

      await client.query('COMMIT');

    } catch (txErr) {
      await client.query('ROLLBACK');
      throw new Error(`Year-end close transaction rolled back: ${txErr.message}`);
    } finally {
      client.release();
    }

    // ── 9. Audit log (the year lock now happens inside the transaction above) ─
    await AuditLogger.logUserAction(
      req,
      'YEAR_END_CLOSE',
      'JOURNAL',
      closingJournalId,
      null,
      {
        financialYearLabel,
        fromDate,
        toDate,
        netIncome,
        closingJournalId,
        lineCount:    closingLines.length,
        periodLocked: lockPeriod && periodLockResult?.success === true,
        // Leaving a closed year open is a deliberate choice — make it visible in the audit trail
        leftOpenOnPurpose: !lockPeriod,
        periodLock: periodLockResult,
      },
      `Year-end close completed for ${financialYearLabel}`
    );

    res.status(201).json({
      message:              'Year-end close completed successfully',
      financialYearLabel,
      fromDate,
      toDate,
      closingJournalId,
      netIncome,
      lineCount:            closingLines.length,
      retainedEarningsAccount: { id: reAccount.id, code: reAccount.code, name: reAccount.name },
      periodLock:           lockPeriod ? periodLockResult : undefined,
    });

  } catch (error) {
    console.error('[year-end] POST /close error:', error.message);
    res.status(500).json({ error: 'Year-end close failed: ' + error.message });
  }
});

/**
 * POST /api/accounting/year-end/opening-balances
 * Create and post an opening balance journal.
 *
 * This uses the standard JournalService flow (createDraftJournal + postJournal)
 * with source_type='opening_balance'. The journal must balance (sum debit = sum credit).
 *
 * Request body:
 *   date        {string} YYYY-MM-DD — date for the opening balance entry
 *   reference   {string} optional   — e.g. "OB-2026"
 *   description {string}            — description for the journal
 *   lines       {array}             — [{ accountId, description, debit, credit }, ...]
 *                                     accountId is required on each line
 */
router.post('/opening-balances', authenticate, requireAccountant, async (req, res) => {
  try {
    const { date, reference, description, lines } = req.body;
    const companyId = req.user.companyId;
    const userId    = req.user.id;

    // ── 1. Input validation ──────────────────────────────────────────────────
    if (!date || !description || !lines) {
      return res.status(400).json({ error: 'date, description, and lines are required' });
    }
    if (!Array.isArray(lines) || lines.length < 2) {
      return res.status(400).json({ error: 'At least two journal lines are required (double-entry)' });
    }

    // Line-level validation (checks accountId, non-negative, not both debit+credit)
    const lineValidation = JournalService.validateLines(lines);
    if (!lineValidation.valid) {
      return res.status(400).json({ error: lineValidation.message });
    }

    // Balance validation (sum debit must equal sum credit within 0.01)
    const balanceValidation = JournalService.validateBalance(lines);
    if (!balanceValidation.valid) {
      return res.status(400).json({ error: balanceValidation.message });
    }

    // ── 2. Period lock guard ─────────────────────────────────────────────────
    const isLocked = await JournalService.isPeriodLocked(companyId, date);
    if (isLocked) {
      return res.status(422).json({
        error: `The date ${date} falls within a locked accounting period. Unlock the period first.`
      });
    }

    // ── 3. Create draft journal then post it (standard VAT-safe flow) ────────
    const journal = await JournalService.createDraftJournal({
      companyId,
      date,
      reference:        reference || `OB-${date}`,
      description,
      sourceType:       'opening_balance',
      createdByUserId:  userId,
      lines,
      metadata: { source: 'opening_balance_entry' }
    });

    await JournalService.postJournal(journal.id, companyId, userId);

    // ── 4. Audit log ─────────────────────────────────────────────────────────
    const totalDebits  = lines.reduce((s, l) => s + (parseFloat(l.debit)  || 0), 0);
    const totalCredits = lines.reduce((s, l) => s + (parseFloat(l.credit) || 0), 0);
    await AuditLogger.logUserAction(
      req,
      'OPENING_BALANCE_POSTED',
      'JOURNAL',
      journal.id,
      null,
      {
        journalId:    journal.id,
        openingDate:  date,
        reference:    reference || `OB-${date}`,
        description,
        sourceType:   'opening_balance',
        lineCount:    lines.length,
        totalDebits:  Math.round(totalDebits  * 100) / 100,
        totalCredits: Math.round(totalCredits * 100) / 100,
        accountIds:   lines.map(l => l.accountId).filter(Boolean),
      },
      `Opening balance journal posted for ${date}`
    );

    res.status(201).json({
      message:   'Opening balance journal created and posted successfully',
      journalId: journal.id,
      date,
      reference: reference || `OB-${date}`,
      lineCount: lines.length,
    });

  } catch (error) {
    console.error('[year-end] POST /opening-balances error:', error.message);
    res.status(500).json({ error: 'Failed to create opening balance journal: ' + error.message });
  }
});

// ─── Re-open a closed year (migration 204, 2026-12-02) ───────────────────────
// Admin only, reason required. One transaction:
//   1. a counter-journal dated on the year-end, source_type 'year_end_close',
//      lines swapped — so every report stays right in both views (pre-closing
//      reports leave both out; the balance sheet nets them to zero). Written here,
//      not via JournalService.reverseJournal, which would date it today (it treats
//      the closing journal itself as "year closed") and refuses locked periods;
//   2. the closing journal is marked reversed (same columns reverseJournal sets);
//   3. every locked period inside the year is unlocked;
//   4. the close record is kept as history: status 'reopened', who/when/why.
// A later closed year must be re-opened first (newest first), so retained
// earnings never skip a year.

function requireYearEndAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (req.user.isSuperAdmin || req.user.isGlobalAdmin || req.user.role === 'admin') return next();
  return res.status(403).json({ error: 'Re-opening a closed year requires admin access' });
}

router.post('/records/:id/reopen', authenticate, requireYearEndAdmin, async (req, res) => {
  const companyId = req.user.companyId;
  const userId = req.user.id;
  const recordId = parseInt(req.params.id, 10);
  const reason = String((req.body && req.body.reason) || '').trim();
  if (!Number.isInteger(recordId)) return res.status(400).json({ error: 'Invalid record id' });
  if (reason.length < 5) return res.status(400).json({ error: 'A reason (at least 5 characters) is required to re-open a year' });

  const client = await db.getClient();
  let result;
  try {
    await client.query('BEGIN');
    const { rows: rec } = await client.query(
      `SELECT id, financial_year_label, status, closing_journal_id,
              to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date
         FROM year_end_close_records WHERE id = $1 AND company_id = $2 FOR UPDATE`, [recordId, companyId]);
    if (!rec.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Year-end close record not found' }); }
    const r = rec[0];
    if (r.status !== 'closed') { await client.query('ROLLBACK'); return res.status(409).json({ error: `${r.financial_year_label} is not closed (status ${r.status})` }); }

    const { rows: later } = await client.query(
      `SELECT financial_year_label FROM year_end_close_records
        WHERE company_id = $1 AND status = 'closed' AND from_date > $2 ORDER BY from_date`, [companyId, r.to_date]);
    if (later.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Re-open the later closed year(s) first: ${later.map(x => x.financial_year_label).join(', ')}.`, code: 'LATER_YEAR_CLOSED' });
    }

    const { rows: j } = await client.query(
      `SELECT id, reference, description, status, reversed_by_journal_id, source_type
         FROM journals WHERE id = $1 AND company_id = $2 FOR UPDATE`, [r.closing_journal_id, companyId]);
    if (!j.length || j[0].source_type !== 'year_end_close' || j[0].status !== 'posted' || j[0].reversed_by_journal_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The closing journal is missing, not posted or already reversed — contact support.', code: 'CLOSING_JOURNAL_STATE' });
    }
    const { rows: lines } = await client.query(
      `SELECT account_id, description, debit, credit FROM journal_lines WHERE journal_id = $1 ORDER BY line_number, id`, [j[0].id]);

    const { rows: rev } = await client.query(
      `INSERT INTO journals
         (company_id, date, reference, description, status, source_type,
          created_by_user_id, posted_by_user_id, posted_at, reversal_of_journal_id, metadata)
       VALUES ($1, $2, $3, $4, 'posted', 'year_end_close', $5, $5, NOW(), $6, $7::jsonb)
       RETURNING id`,
      [companyId, r.to_date, `REV-${j[0].reference || j[0].id}`,
        `Year re-opened: ${r.financial_year_label} (${r.from_date} to ${r.to_date}). Reason: ${reason}`,
        userId, j[0].id, JSON.stringify({ year_end_reopen: true, record_id: r.id, reason })]);
    const reopenJournalId = rev[0].id;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      await client.query(
        `INSERT INTO journal_lines (journal_id, account_id, line_number, description, debit, credit)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [reopenJournalId, l.account_id, i + 1, `Year re-opened: ${l.description || ''}`, l.credit || 0, l.debit || 0]);
    }
    const mark = await client.query(
      `UPDATE journals SET status = 'reversed', reversed_by_journal_id = $1
        WHERE id = $2 AND company_id = $3 AND status = 'posted' AND reversed_by_journal_id IS NULL`,
      [reopenJournalId, j[0].id, companyId]);
    if (mark.rowCount !== 1) throw new Error('closing journal changed at the same time');

    const { rows: unlocked } = await client.query(
      `UPDATE accounting_periods SET is_locked = false, locked_by_user_id = NULL
        WHERE company_id = $1 AND is_locked = true AND from_date >= $2 AND to_date <= $3
        RETURNING id, to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date`,
      [companyId, r.from_date, r.to_date]);

    await client.query(
      `UPDATE year_end_close_records
          SET status = 'reopened', reopened_at = NOW(), reopened_by_user_id = $3, reopen_reason = $4, reopen_journal_id = $5
        WHERE id = $1 AND company_id = $2`, [r.id, companyId, userId, reason, reopenJournalId]);

    await client.query('COMMIT');
    result = { record: r, reopenJournalId, unlocked };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[year-end] POST /records/:id/reopen error:', err.message);
    return res.status(500).json({ error: 'Re-opening the year failed — nothing was changed: ' + err.message });
  } finally {
    client.release();
  }

  await AuditLogger.logUserAction(
    req, 'YEAR_END_REOPENED', 'YEAR_END_CLOSE_RECORD', result.record.id,
    { status: 'closed', closingJournalId: result.record.closing_journal_id },
    { status: 'reopened', reopenJournalId: result.reopenJournalId, unlockedPeriods: result.unlocked, reason },
    `Year ${result.record.financial_year_label} re-opened: ${reason}`
  );
  res.json({
    message: `${result.record.financial_year_label} re-opened`,
    financialYearLabel: result.record.financial_year_label,
    reopenJournalId: result.reopenJournalId,
    unlockedPeriods: result.unlocked,
  });
});

module.exports = router;
module.exports.planYearLock = planYearLock; // exported for unit tests
module.exports.buildClosingLines = buildClosingLines;
module.exports.financialYearRange = financialYearRange;
module.exports.buildClosePlan = buildClosePlan;
