'use strict';

/**
 * ============================================================================
 * Insights Phase 3 — budgets and budget vs actual (2026-12-01)
 * ============================================================================
 * Decisions (Ruan): accountant/practice + the client's own business owner
 * capture; one amount per Leo income/expense account per month; a budget is
 * one financial year (12 months), whole company or one segment value; grid
 * capture with "start from last year + %".
 *
 * Rules:
 *   * Actuals ALWAYS come from Leo's own report code (glReportData +
 *     profitLossService), the same as the Insights dashboard and Leo's P&L.
 *     Budget totals go through the SAME buildProfitLossTotals(), so "budget
 *     net profit" groups accounts exactly like "actual net profit".
 *   * Sign convention = classifyAccountBalance(): income and expense amounts
 *     are both positive in their normal direction.
 *   * Every cell change is written to insights_budget_changes in the same
 *     transaction (migration 197; append-only, guarded by a trigger).
 *   * Nothing here is stored in the browser (CLAUDE.md Part D).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');
const { fetchAccountBalances, fetchFyStartMonth } = require('../../accounting/services/glReportData');
const {
  classifyAccountBalance,
  buildProfitLossTotals,
  aggregateLinesByMonth,
  financialYearKeyFromMonth,
  monthRangeLabels,
} = require('../../accounting/services/profitLossService');

class BudgetError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const MAX_CELLS_PER_SAVE = 24000; // 2000 accounts × 12 months
const MAX_AMOUNT = 1e13;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ─── Pure helpers (exported for unit tests) ──────────────────────────────────

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function daysInMonth(y, m0) { return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate(); }

/** 'YYYY-MM-01' + i → 'YYYY-MM' of the budget's i-th month. */
function monthKeyAt(fyStart, i) {
  const [y, m] = String(fyStart).slice(0, 10).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + i, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function budgetMonths(fyStart) {
  return Array.from({ length: 12 }, (_, i) => monthKeyAt(fyStart, i));
}

/** Last calendar day of the budget year. */
function budgetEnd(fyStart) {
  const [y, m] = monthKeyAt(fyStart, 11).split('-').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth(y, m - 1)).padStart(2, '0')}`;
}

/**
 * Share (0..1) of month 'YYYY-MM' that falls inside [from, to]. A budget for a
 * part-month is pro-rated by calendar days (1–15 Nov = 15/30 of November).
 */
function monthShare(monthKey, from, to) {
  const [y, m] = monthKey.split('-').map(Number);
  const dim = daysInMonth(y, m - 1);
  const mStart = `${monthKey}-01`;
  const mEnd = `${monthKey}-${String(dim).padStart(2, '0')}`;
  const s = from > mStart ? from : mStart;
  const e = to < mEnd ? to : mEnd;
  if (s > e) return 0;
  const days = (Date.parse(e + 'T00:00:00Z') - Date.parse(s + 'T00:00:00Z')) / 86400000 + 1;
  return days / dim;
}

/** FY label by END year (Ruan: FY2027 = Mar 2026 – Feb 2027). */
function fyLabel(fyStart) {
  const startMonth = Number(String(fyStart).slice(5, 7));
  return financialYearKeyFromMonth(monthKeyAt(fyStart, 0), startMonth);
}

/**
 * P&L totals for a set of accounts with one amount each, through Leo's own
 * grouping. amounts: { accountId: number } in the P&L sign convention.
 */
function totalsFromAmounts(accounts, amounts) {
  const entries = accounts.map(a => {
    const c = classifyAccountBalance(a, { debit: 0, credit: 0 });
    c.balance = Number(amounts[a.id]) || 0;
    return c;
  });
  const { totals } = buildProfitLossTotals(entries);
  const out = {};
  for (const k of Object.keys(totals)) out[k] = round2(totals[k]);
  return out;
}

/** Actual P&L amount per account from aggregated debit/credit (Leo's sign convention). */
function actualAmounts(accounts, agg) {
  const out = {};
  for (const a of accounts) {
    const b = classifyAccountBalance(a, agg && agg[a.id]).balance;
    if (b) out[a.id] = round2(b);
  }
  return out;
}

function variance(budget, actual, favourableWhenHigher) {
  const v = round2(actual - budget);
  const pct = budget ? Math.round((v / Math.abs(budget)) * 1000) / 10 : null;
  return { budget: round2(budget), actual: round2(actual), variance: v, variancePct: pct,
           favourable: v === 0 ? null : (favourableWhenHigher ? v > 0 : v < 0) };
}

/**
 * Validates the cells of one save. Returns [{accountId, monthIndex, amount|null}].
 * amount null (or '') = clear the cell.
 */
function validateCells(cells, allowedAccountIds) {
  if (!Array.isArray(cells)) throw new BudgetError(400, 'cells must be a list');
  if (cells.length > MAX_CELLS_PER_SAVE) throw new BudgetError(400, `At most ${MAX_CELLS_PER_SAVE} cells per save`);
  const seen = new Set();
  return cells.map(c => {
    const accountId = Number(c && c.accountId);
    const monthIndex = Number(c && c.monthIndex);
    if (!Number.isInteger(accountId) || !allowedAccountIds.has(accountId)) {
      throw new BudgetError(400, `Account ${c && c.accountId} is not an income or expense account of this company`);
    }
    if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) throw new BudgetError(400, 'monthIndex must be 0–11');
    const key = accountId + ':' + monthIndex;
    if (seen.has(key)) throw new BudgetError(400, 'The same cell appears twice in one save');
    seen.add(key);
    let amount = c.amount;
    if (amount === null || amount === undefined || amount === '') amount = null;
    else {
      amount = Number(amount);
      if (!Number.isFinite(amount) || Math.abs(amount) >= MAX_AMOUNT) throw new BudgetError(400, 'Budget amounts must be numbers below 10 trillion');
      amount = round2(amount);
    }
    return { accountId, monthIndex, amount };
  });
}

function userName(user) {
  return (user && (user.fullName || user.username || user.email)) || 'Unknown user';
}

// ─── Reference data ──────────────────────────────────────────────────────────

/** Income/expense accounts a budget can use: active and postable, plus any account already on the budget. */
async function budgetAccounts(companyId, extraIds = []) {
  const { data, error } = await supabase.from('accounts')
    .select('id, code, name, type, sub_type, reporting_group, parent_id, sort_order, is_postable, is_active')
    .eq('company_id', companyId).in('type', ['income', 'expense']);
  if (error) throw error;
  const extra = new Set(extraIds.map(Number));
  return (data || [])
    .filter(a => (a.is_active && a.is_postable !== false) || extra.has(a.id))
    .sort((a, b) => String(a.code).localeCompare(String(b.code), 'en', { numeric: true }));
}

async function listSegments(companyId) {
  const { data: segs, error } = await supabase.from('coa_segments')
    .select('id, name, code').eq('company_id', companyId).eq('is_active', true).order('name');
  if (error) throw error;
  if (!segs || !segs.length) return [];
  const { data: vals, error: vErr } = await supabase.from('coa_segment_values')
    .select('id, segment_id, code, name, sort_order').in('segment_id', segs.map(s => s.id)).eq('is_active', true).order('sort_order');
  if (vErr) throw vErr;
  return segs.map(s => ({ ...s, values: (vals || []).filter(v => v.segment_id === s.id).map(v => ({ id: v.id, code: v.code, name: v.name })) }));
}

/** { id → "Segment: Value" } for segment values of this company (validates ownership too). */
async function segmentValueNames(companyId) {
  const segs = await listSegments(companyId);
  const map = new Map();
  for (const s of segs) for (const v of s.values) map.set(v.id, `${s.name}: ${v.name}`);
  return map;
}

// ─── Budgets ─────────────────────────────────────────────────────────────────

async function listBudgets(companyId) {
  const { rows } = await db.query(
    `SELECT b.id, b.name, to_char(b.fy_start, 'YYYY-MM-DD') AS fy_start, b.segment_value_id, b.notes,
            b.updated_at, b.created_at, COUNT(l.id)::int AS line_count
       FROM insights_budgets b
       LEFT JOIN insights_budget_lines l ON l.budget_id = b.id
      WHERE b.company_id = $1
      GROUP BY b.id
      ORDER BY b.fy_start DESC, b.segment_value_id NULLS FIRST, b.id`, [companyId]);
  const names = await segmentValueNames(companyId);
  return rows.map(r => ({ ...r, fy_label: fyLabel(r.fy_start), segment_name: r.segment_value_id ? (names.get(r.segment_value_id) || 'Inactive segment') : null }));
}

async function loadBudget(companyId, id) {
  const { rows } = await db.query(
    `SELECT id, company_id, name, to_char(fy_start, 'YYYY-MM-DD') AS fy_start, segment_value_id, notes, updated_at
       FROM insights_budgets WHERE company_id = $1 AND id = $2`, [companyId, id]);
  if (!rows[0]) throw new BudgetError(404, 'Budget not found');
  return rows[0];
}

async function budgetLines(budgetId) {
  const { rows } = await db.query(
    `SELECT account_id, month_index, amount FROM insights_budget_lines WHERE budget_id = $1`, [budgetId]);
  return rows.map(r => ({ accountId: r.account_id, monthIndex: r.month_index, amount: Number(r.amount) }));
}

async function getBudget(companyId, id) {
  const budget = await loadBudget(companyId, id);
  const lines = await budgetLines(id);
  const accounts = await budgetAccounts(companyId, lines.map(l => l.accountId));
  const names = await segmentValueNames(companyId);
  return {
    budget: { ...budget, fy_label: fyLabel(budget.fy_start), months: budgetMonths(budget.fy_start), fy_end: budgetEnd(budget.fy_start),
              segment_name: budget.segment_value_id ? (names.get(budget.segment_value_id) || 'Inactive segment') : null },
    lines,
    accounts: accounts.map(a => ({ id: a.id, code: a.code, name: a.name, type: a.type,
      section: classifyAccountBalance(a, null).sub_type, active: !!a.is_active && a.is_postable !== false })),
  };
}

async function createBudget(companyId, user, body = {}) {
  const fyStart = String(body.fyStart || '');
  if (!DATE_RE.test(fyStart) || fyStart.slice(8) !== '01') throw new BudgetError(400, 'fyStart must be the first day of a month (YYYY-MM-01)');
  const year = Number(fyStart.slice(0, 4));
  if (year < 2000 || year > 2100) throw new BudgetError(400, 'Choose a financial year between 2000 and 2100');
  const startMonth = await fetchFyStartMonth(companyId);
  if (Number(fyStart.slice(5, 7)) !== startMonth) {
    throw new BudgetError(400, `This company's financial year starts in month ${startMonth}; a budget must start on the first day of that month.`);
  }
  let segmentValueId = body.segmentValueId == null || body.segmentValueId === '' ? null : Number(body.segmentValueId);
  if (segmentValueId !== null) {
    const names = await segmentValueNames(companyId);
    if (!Number.isInteger(segmentValueId) || !names.has(segmentValueId)) throw new BudgetError(400, 'That segment does not belong to this company');
  }
  const name = String(body.name || '').trim() || `Budget ${fyLabel(fyStart)}`;
  if (name.length > 120) throw new BudgetError(400, 'Name may be at most 120 characters');
  const notes = body.notes == null ? null : String(body.notes).slice(0, 2000) || null;

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO insights_budgets (company_id, name, fy_start, segment_value_id, notes, created_by_user_id, updated_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [companyId, name, fyStart, segmentValueId, notes, user?.userId || null]);
    const id = rows[0].id;
    await client.query(
      `INSERT INTO insights_budget_changes (company_id, budget_id, budget_name, event, detail, user_id, user_name)
       VALUES ($1, $2, $3, 'created', $4, $5, $6)`,
      [companyId, id, name, `${fyLabel(fyStart)}${segmentValueId ? ' · segment ' + segmentValueId : ' · whole company'}`, user?.userId || null, userName(user)]);
    await client.query('COMMIT');
    return getBudget(companyId, id);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') throw new BudgetError(409, 'There is already a budget for this financial year' + (segmentValueId ? ' and segment.' : ' for the whole company.'));
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Saves changed cells (and optionally a new name) in ONE transaction, logging
 * every changed cell. body: { cells: [{accountId, monthIndex, amount|null}], name? }
 */
async function saveBudget(companyId, user, id, body = {}) {
  const budget = await loadBudget(companyId, id);
  const accounts = await budgetAccounts(companyId, (await budgetLines(id)).map(l => l.accountId));
  const cells = validateCells(body.cells || [], new Set(accounts.map(a => a.id)));
  let newName = body.name === undefined ? null : String(body.name || '').trim();
  if (newName !== null && (!newName || newName.length > 120)) throw new BudgetError(400, 'Name must be 1–120 characters');
  if (newName === budget.name) newName = null;

  const uid = user?.userId || null, uname = userName(user);
  const client = await db.getClient();
  let changed = 0;
  try {
    await client.query('BEGIN');
    // lock the budget row so two people saving at once are serialised
    const lock = await client.query('SELECT id FROM insights_budgets WHERE company_id = $1 AND id = $2 FOR UPDATE', [companyId, id]);
    if (!lock.rows[0]) throw new BudgetError(404, 'Budget not found');
    const { rows: existing } = await client.query(
      'SELECT account_id, month_index, amount FROM insights_budget_lines WHERE budget_id = $1', [id]);
    const current = new Map(existing.map(r => [r.account_id + ':' + r.month_index, Number(r.amount)]));
    const name = newName || budget.name;

    for (const c of cells) {
      const key = c.accountId + ':' + c.monthIndex;
      const old = current.has(key) ? current.get(key) : null;
      if (old === c.amount) continue;
      if (c.amount === null) {
        await client.query('DELETE FROM insights_budget_lines WHERE budget_id = $1 AND account_id = $2 AND month_index = $3', [id, c.accountId, c.monthIndex]);
      } else {
        await client.query(
          `INSERT INTO insights_budget_lines (budget_id, company_id, account_id, month_index, amount, updated_by_user_id, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (budget_id, account_id, month_index)
           DO UPDATE SET amount = EXCLUDED.amount, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
          [id, companyId, c.accountId, c.monthIndex, c.amount, uid]);
      }
      await client.query(
        `INSERT INTO insights_budget_changes (company_id, budget_id, budget_name, event, account_id, month_index, old_amount, new_amount, user_id, user_name)
         VALUES ($1, $2, $3, 'line', $4, $5, $6, $7, $8, $9)`,
        [companyId, id, name, c.accountId, c.monthIndex, old, c.amount, uid, uname]);
      changed++;
    }
    if (newName) {
      await client.query(
        `INSERT INTO insights_budget_changes (company_id, budget_id, budget_name, event, detail, user_id, user_name)
         VALUES ($1, $2, $3, 'renamed', $4, $5, $6)`,
        [companyId, id, newName, `from "${budget.name.slice(0, 200)}"`, uid, uname]);
    }
    if (changed || newName) {
      await client.query(
        'UPDATE insights_budgets SET name = $3, updated_by_user_id = $4, updated_at = NOW() WHERE company_id = $1 AND id = $2',
        [companyId, id, name, uid]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { changed, renamed: !!newName, ...(await getBudget(companyId, id)) };
}

async function deleteBudget(companyId, user, id) {
  const budget = await loadBudget(companyId, id);
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM insights_budget_lines WHERE budget_id = $1', [id]);
    await client.query(
      `INSERT INTO insights_budget_changes (company_id, budget_id, budget_name, event, detail, user_id, user_name)
       VALUES ($1, $2, $3, 'deleted', $4, $5, $6)`,
      [companyId, id, budget.name, `${fyLabel(budget.fy_start)}, ${rows[0].n} cells`, user?.userId || null, userName(user)]);
    await client.query('DELETE FROM insights_budgets WHERE company_id = $1 AND id = $2', [companyId, id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { deleted: true };
}

async function listChanges(companyId, id, limit = 200) {
  await loadBudget(companyId, id);
  const { rows } = await db.query(
    `SELECT c.id, c.event, c.account_id, a.code AS account_code, a.name AS account_name, c.month_index,
            c.old_amount, c.new_amount, c.detail, c.user_name, c.created_at
       FROM insights_budget_changes c
       LEFT JOIN accounts a ON a.id = c.account_id AND a.company_id = c.company_id
      WHERE c.company_id = $1 AND c.budget_id = $2
      ORDER BY c.id DESC LIMIT $3`, [companyId, id, Math.min(Math.max(Number(limit) || 200, 1), 1000)]);
  return rows.map(r => ({ ...r, old_amount: r.old_amount == null ? null : Number(r.old_amount), new_amount: r.new_amount == null ? null : Number(r.new_amount) }));
}

// ─── Actuals (always Leo's report code) ──────────────────────────────────────

/**
 * Actual P&L per account per budget month for [fromKey..toKey] months of the
 * budget's own segment. Returns { accountId: [12 numbers] } (months outside → 0).
 */
async function actualsByMonth(companyId, months, accounts, segmentValueId, fromDate, toDate) {
  const { lines } = await fetchAccountBalances(companyId, {
    fromDate, toDate, types: ['income', 'expense'], segmentValueId: segmentValueId || undefined,
  });
  const byMonth = aggregateLinesByMonth(lines);
  const out = {};
  months.forEach((m, i) => {
    const amounts = actualAmounts(accounts, byMonth[m]);
    for (const [acc, v] of Object.entries(amounts)) {
      if (!out[acc]) out[acc] = Array(12).fill(0);
      out[acc][i] = v;
    }
  });
  return out;
}

/** Last financial year's actuals per account per month — the start for "last year + %". */
async function lastYearActuals(companyId, id) {
  const { budget, accounts } = await getBudget(companyId, id);
  const prevStart = monthKeyAt(budget.fy_start, -12) + '-01';
  const prevMonths = budgetMonths(prevStart);
  const accRows = await budgetAccounts(companyId, accounts.map(a => a.id));
  const actuals = await actualsByMonth(companyId, prevMonths, accRows, budget.segment_value_id, prevStart, budgetEnd(prevStart));
  return { fyLabel: fyLabel(prevStart), months: prevMonths, actuals };
}

/**
 * Budget vs actual for one budget, month by month up to `throughMonth` (index
 * 0–11; default = the last month that has started). Per-account rows plus P&L
 * summary lines, both through Leo's grouping.
 */
async function budgetVsActual(companyId, id, { throughMonth, today } = {}) {
  const { budget, lines, accounts } = await getBudget(companyId, id);
  const accRows = await budgetAccounts(companyId, accounts.map(a => a.id));
  const months = budget.months;
  const now = today || new Date().toISOString().slice(0, 10);
  let through = Number.isInteger(throughMonth) ? throughMonth : months.filter(m => `${m}-01` <= now).length - 1;
  through = Math.max(-1, Math.min(11, through));

  const budgetBy = {};
  for (const l of lines) {
    if (!budgetBy[l.accountId]) budgetBy[l.accountId] = Array(12).fill(0);
    budgetBy[l.accountId][l.monthIndex] = l.amount;
  }
  const actualBy = through < 0 ? {} : await actualsByMonth(companyId, months, accRows, budget.segment_value_id,
    budget.fy_start, (() => { const [y, m] = months[through].split('-').map(Number); return `${months[through]}-${String(daysInMonth(y, m - 1)).padStart(2, '0')}`; })());

  const sum = (arr, upto) => round2((arr || []).slice(0, upto + 1).reduce((s, v) => s + (Number(v) || 0), 0));
  const rows = accounts
    .filter(a => budgetBy[a.id] || actualBy[a.id])
    .map(a => ({
      accountId: a.id, code: a.code, name: a.name, section: a.section,
      budget: budgetBy[a.id] || Array(12).fill(0),
      actual: (actualBy[a.id] || Array(12).fill(0)).map((v, i) => (i <= through ? v : null)),
      ytd: variance(sum(budgetBy[a.id], through), sum(actualBy[a.id], through), a.type === 'income'),
      fullYearBudget: sum(budgetBy[a.id], 11),
    }));

  // P&L summary per month + YTD, through Leo's buildProfitLossTotals
  const perMonth = months.map((_, i) => {
    const b = {}, act = {};
    for (const r of rows) { b[r.accountId] = r.budget[i]; act[r.accountId] = r.actual[i] || 0; }
    return { budget: totalsFromAmounts(accRows, b), actual: i <= through ? totalsFromAmounts(accRows, act) : null };
  });
  const ytdB = {}, ytdA = {}, fyB = {};
  for (const r of rows) { ytdB[r.accountId] = sum(r.budget, through); ytdA[r.accountId] = sum(r.actual.map(v => v || 0), through); fyB[r.accountId] = r.fullYearBudget; }
  const tB = totalsFromAmounts(accRows, ytdB), tA = totalsFromAmounts(accRows, ytdA), tFy = totalsFromAmounts(accRows, fyB);
  const SUMMARY = [
    ['operatingIncome', 'Revenue', true], ['costOfSales', 'Cost of sales', false], ['grossProfit', 'Gross profit', true],
    ['otherIncome', 'Other income', true], ['operatingExpenses', 'Operating expenses', false],
    ['depreciation', 'Depreciation', false], ['financeCosts', 'Finance costs', false], ['netProfit', 'Net profit', true],
  ];
  const summary = SUMMARY.map(([key, label, higherIsGood]) => ({
    key, label,
    budget: perMonth.map(p => p.budget[key]),
    actual: perMonth.map(p => (p.actual ? p.actual[key] : null)),
    ytd: variance(tB[key], tA[key], higherIsGood),
    fullYearBudget: tFy[key],
  }));

  return { budget, throughMonth: through, months, rows, summary };
}

// ─── Dashboard / pack integration ────────────────────────────────────────────

/**
 * Whole-company budget figures for a dashboard period, or null when no
 * whole-company budget touches it. Part-months are pro-rated by days.
 * Also returns full-month budget series for the trend months.
 */
/**
 * Whole-company budget amounts per month in a window (shared by the dashboard's
 * budget vs actual and the Phase 5 3-way forecast). null when no budget with
 * lines touches the window. byMonth: { 'YYYY-MM': { accountId: amount } }.
 */
async function budgetByMonth(companyId, windowFrom, windowTo) {
  const { rows: found } = await db.query(
    `SELECT id, name, to_char(fy_start, 'YYYY-MM-DD') AS fy_start FROM insights_budgets
      WHERE company_id = $1 AND segment_value_id IS NULL
        AND fy_start <= $3::date AND (fy_start + INTERVAL '12 months') > $2::date`,
    [companyId, windowFrom, windowTo]);
  const all = new Map(found.map(b => [b.id, b]));
  if (!all.size) return null;
  const { rows: lineRows } = await db.query(
    `SELECT budget_id, account_id, month_index, amount FROM insights_budget_lines WHERE company_id = $1 AND budget_id = ANY($2::int[])`,
    [companyId, [...all.keys()]]);
  if (!lineRows.length) return null;
  const accounts = await budgetAccounts(companyId, lineRows.map(r => r.account_id));
  const byMonth = {};
  for (const r of lineRows) {
    const m = monthKeyAt(all.get(r.budget_id).fy_start, r.month_index);
    if (!byMonth[m]) byMonth[m] = {};
    byMonth[m][r.account_id] = (byMonth[m][r.account_id] || 0) + Number(r.amount);
  }
  // months inside a budget year (a month without lines in a budget year counts as budgeted at 0)
  const covered = new Set();
  for (const b of found) for (const m of budgetMonths(b.fy_start)) covered.add(m);
  return { found, accounts, byMonth, covered };
}

async function budgetForPeriod(companyId, from, to, trendMonths = []) {
  // One query for every whole-company budget touching the trend window or the period
  const windowFrom = trendMonths.length && trendMonths[0] + '-01' < from ? trendMonths[0] + '-01' : from;
  const data = await budgetByMonth(companyId, windowFrom, to);
  if (!data) return null;
  const { found, accounts, byMonth } = data;
  // budgets that touch the period itself (the trend may reach further back)
  const budgets = found.filter(b => b.fy_start <= to && budgetEnd(b.fy_start) >= from);

  // period: pro-rated
  const periodAmounts = {};
  let coveredDays = 0;
  const periodDays = (Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000 + 1;
  const covered = new Set();
  for (const b of budgets) for (const m of budgetMonths(b.fy_start)) covered.add(m);
  for (const m of monthRangeLabels(from, to)) {
    const share = monthShare(m, from, to);
    if (covered.has(m)) {
      const [y, mm] = m.split('-').map(Number);
      coveredDays += share * daysInMonth(y, mm - 1);
    }
    for (const [acc, v] of Object.entries(byMonth[m] || {})) periodAmounts[acc] = (periodAmounts[acc] || 0) + v * share;
  }
  const totals = totalsFromAmounts(accounts, periodAmounts);
  const prorated = monthRangeLabels(from, to).some(m => { const s = monthShare(m, from, to); return s > 0 && s < 1; });

  const trend = trendMonths.map(m => {
    if (!byMonth[m]) return null;
    return totalsFromAmounts(accounts, byMonth[m]);
  });

  return {
    budgets: budgets.map(b => ({ id: b.id, name: b.name, fyLabel: fyLabel(b.fy_start) })),
    totals,
    coverage: round2(Math.min(1, coveredDays / periodDays)),
    prorated,
    trend: {
      months: trendMonths,
      revenue: trend.map(t => (t ? t.operatingIncome : null)),
      netProfit: trend.map(t => (t ? t.netProfit : null)),
    },
  };
}

/** Budget vs actual block for the finance section (actual totals from the dashboard). */
function compareWithActual(budget, actualTotals) {
  if (!budget || !budget.budgets.length) return null;
  const t = budget.totals;
  return {
    budgets: budget.budgets,
    coverage: budget.coverage,
    prorated: budget.prorated,
    revenue: variance(t.operatingIncome, actualTotals.operatingIncome, true),
    grossProfit: variance(t.grossProfit, actualTotals.grossProfit, true),
    operatingExpenses: variance(t.operatingExpenses, actualTotals.operatingExpenses, false),
    netProfit: variance(t.netProfit, actualTotals.netProfit, true),
    trend: budget.trend,
  };
}

module.exports = {
  BudgetError,
  listBudgets,
  listSegments,
  getBudget,
  createBudget,
  saveBudget,
  deleteBudget,
  listChanges,
  lastYearActuals,
  budgetVsActual,
  budgetForPeriod,
  budgetByMonth,
  compareWithActual,
  _internal: { monthKeyAt, budgetMonths, budgetEnd, monthShare, fyLabel, totalsFromAmounts, actualAmounts, variance, validateCells },
};
