'use strict';

/**
 * ============================================================================
 * Insights Phase 5 — forecasting engine (13-week cash flow + 12-month 3-way)
 * ============================================================================
 * Ruan 2026-12-01: both forecasts (13-week first), adjusted by the accountant /
 * practice and the business owner with their own lines and best/base/worst
 * scenarios; frozen in packs; opt-in low-cash e-mail; group forecast.
 *
 * Nothing here is a second set of books. Every starting figure comes from
 * Ledger Leo's own code:
 *   * opening cash, debtors, creditors — overviewService.balancesAt (the same
 *     net bank position as the dashboard card);
 *   * the 3-way opening balance sheet — consolidationService.balanceSheetOf
 *     (Leo's /balance-sheet way: accounts + all P&L to date, so it balances);
 *   * P&L per account — glReportData + profitLossService (Leo's sign rules);
 *   * budgets — budgetService.budgetByMonth.
 *
 * 13-WEEK CASH FLOW (7-day blocks starting the day after `asOf`):
 *   + open customer invoices (posted, not paid/void) on their due date;
 *     overdue ≤ 90 days spread over weeks 1–4; overdue > 90 days NOT counted
 *     ("doubtful", listed); worst case: collect a lower % and later;
 *   − open supplier invoices on their due date (overdue → week 1);
 *   ± everything else that went through the bank in the last 6 complete
 *     months, per GL account, repeated on its own rhythm (weekly / monthly on
 *     its usual day / every second month). Lines on the debtors / creditors
 *     control accounts are left out — those are the invoices above. Accounts
 *     seen in ≤ 2 of the 6 months are "once-off" (listed, not repeated);
 *   ± the people's own lines (loan, new vehicle, …) in the chosen scenario.
 *
 * 3-WAY (12 months from the current month; opening = end of last month):
 *   P&L per account from the budget → same month last year → 3-month average
 *   (or the basis chosen in settings); scenario %s on revenue / costs; own
 *   lines on top. Debtors and creditors follow today's debtor / creditor days
 *   (from Leo); PPE moves with purchases, sales and depreciation; loans and
 *   equity with own lines; cash is what the cash-flow statement leaves — so
 *   the balance sheet balances every month (checked, flagged if not).
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { classifyAccountBalance, monthRangeLabels } = require('../../accounting/services/profitLossService');
const { todaySA } = require('../../../shared/utils/expiry');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const pad = n => String(n).padStart(2, '0');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const WEEKS = 13;
const MONTHS_3WAY = 12;
const LOOKBACK_MONTHS = 6;
const OVERDUE_SPREAD_WEEKS = 4;
const DOUBTFUL_DAYS = 90;
const MAX_LINES = 200;
const MAX_AMOUNT = 1e13;

const SCENARIOS = ['base', 'best', 'worst'];
const SCENARIO_LABELS = { base: 'Base', best: 'Best case', worst: 'Worst case' };
// receiptsPct: other receipts (13w) / revenue (3-way); paymentsPct: other payments (13w) / costs (3-way);
// collectionPct: share of open customer invoices collected; delayWeeks: customers pay this much later.
const DEFAULT_SCENARIOS = {
  base:  { receiptsPct: 100, paymentsPct: 100, collectionPct: 100, delayWeeks: 0 },
  best:  { receiptsPct: 105, paymentsPct: 100, collectionPct: 100, delayWeeks: 0 },
  worst: { receiptsPct: 90,  paymentsPct: 100, collectionPct: 85,  delayWeeks: 2 },
};
const PARAM_LIMITS = {
  receiptsPct: [0, 200, false], paymentsPct: [0, 200, false], collectionPct: [0, 100, false], delayWeeks: [0, 12, true],
};

const KINDS = {
  income:         { sign: 1,  label: 'Income' },
  expense:        { sign: -1, label: 'Expense' },
  asset_purchase: { sign: -1, label: 'Asset purchase' },
  asset_sale:     { sign: 1,  label: 'Asset sale' },
  loan_in:        { sign: 1,  label: 'Loan received' },
  loan_out:       { sign: -1, label: 'Loan repayment' },
  capital_in:     { sign: 1,  label: 'Capital introduced' },
  drawings:       { sign: -1, label: 'Drawings / dividends' },
};
const RECURRENCES = ['once', 'weekly', 'monthly'];
const BASES = ['auto', 'budget', 'last_year', 'trend'];
const BASIS_LABELS = { budget: 'Budget', last_year: 'Same month last year', trend: '3-month average' };

class ForecastError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ─── Dates (UTC, 'YYYY-MM-DD') ───────────────────────────────────────────────

function toDate(s) { return new Date(String(s).slice(0, 10) + 'T00:00:00Z'); }
function ymd(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function addDays(s, n) { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); }
function daysBetween(a, b) { return Math.round((toDate(b) - toDate(a)) / 86400000); }
function daysInMonth(y, m1) { return new Date(Date.UTC(y, m1, 0)).getUTCDate(); }
function monthKeyOf(s) { return String(s).slice(0, 7); }
function addMonths(key, n) {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
function monthIndex(key) { const [y, m] = key.split('-').map(Number); return y * 12 + (m - 1); }
function monthEnd(key) { const [y, m] = key.split('-').map(Number); return `${key}-${pad(daysInMonth(y, m))}`; }
function dayIn(key, day) { const [y, m] = key.split('-').map(Number); return `${key}-${pad(Math.min(day, daysInMonth(y, m)))}`; }
function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-ZA', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}
/** Monday on or before a date. */
function mondayOf(s) { const d = toDate(s); const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow); return ymd(d); }

// ─── Pure: scenarios ─────────────────────────────────────────────────────────

/** Validates { best: {...}, worst: {...} } overrides. Base is fixed (Leo's figures as they are). */
function validateScenarios(input) {
  const out = {};
  if (input == null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) throw new ForecastError(400, 'scenarios must be an object');
  for (const name of Object.keys(input)) {
    if (name === 'base') throw new ForecastError(400, 'The base scenario uses the figures as they are and cannot be changed');
    if (!SCENARIOS.includes(name)) throw new ForecastError(400, `Unknown scenario "${name}"`);
    const src = input[name];
    if (!src || typeof src !== 'object') throw new ForecastError(400, `Scenario "${name}" must be an object`);
    out[name] = {};
    for (const k of Object.keys(src)) {
      if (!PARAM_LIMITS[k]) throw new ForecastError(400, `Unknown scenario setting "${k}"`);
      const [min, max, int] = PARAM_LIMITS[k];
      const v = Number(src[k]);
      if (!Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
        throw new ForecastError(400, `${SCENARIO_LABELS[name]}: ${k} must be ${int ? 'a whole number ' : ''}between ${min} and ${max}`);
      }
      out[name][k] = int ? v : Math.round(v * 10) / 10;
    }
  }
  return out;
}

function scenarioParams(settings, scenario) {
  const name = SCENARIOS.includes(scenario) ? scenario : 'base';
  const over = (name !== 'base' && settings && settings.scenarios && settings.scenarios[name]) || {};
  return { name, label: SCENARIO_LABELS[name], ...DEFAULT_SCENARIOS[name], ...over };
}

// ─── Pure: 13-week blocks ────────────────────────────────────────────────────

function weekBlocks(asOf, n = WEEKS) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const start = addDays(asOf, 1 + 7 * i);
    out.push({ index: i, start, end: addDays(start, 6) });
  }
  return out;
}

/** Index of the block containing `date`; -1 before the first block, n after the last. */
function blockOf(blocks, date) {
  if (date < blocks[0].start) return -1;
  if (date > blocks[blocks.length - 1].end) return blocks.length;
  return Math.floor(daysBetween(blocks[0].start, date) / 7);
}

// ─── Pure: rhythm of past bank movements ─────────────────────────────────────

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * flows: [{ accountId, code, name, date, amount }] — cash effect (+ in, − out)
 * of every non-bank line of a bank journal in the look-back window.
 * Returns one pattern per account:
 *   weekly    — seen in ≥ 2.5 different weeks per active month: total / weeks in window, every week
 *   monthly   — seen in ≥ 5 of 6 months: average per active month, on its median day;
 *               or seen in 3–4 months without a 2-month rhythm: total / 6, monthly
 *   bimonthly — seen in 3–4 months exactly 2 months apart (e.g. VAT): average, every 2nd month
 *   irregular — seen in ≤ 2 months: not repeated (listed as once-off)
 */
function detectPatterns(flows, lookFrom, lookTo) {
  const months = monthRangeLabels(lookFrom, lookTo);
  const M = months.length || 1;
  const weeksInWindow = Math.max(1, (daysBetween(lookFrom, lookTo) + 1) / 7);
  const byAcc = new Map();
  for (const f of flows) {
    if (!byAcc.has(f.accountId)) byAcc.set(f.accountId, { accountId: f.accountId, code: f.code, name: f.name, flows: [] });
    byAcc.get(f.accountId).flows.push(f);
  }
  const out = [];
  for (const acc of byAcc.values()) {
    const total = acc.flows.reduce((t, f) => t + f.amount, 0);
    if (Math.abs(total) < 0.01) continue;
    const perMonth = {};
    const weeks = new Set();
    for (const f of acc.flows) {
      const k = monthKeyOf(f.date);
      perMonth[k] = (perMonth[k] || 0) + f.amount;
      weeks.add(Math.floor(daysBetween(lookFrom, f.date) / 7));
    }
    const active = Object.keys(perMonth).filter(k => Math.abs(perMonth[k]) >= 0.01).sort();
    const day = median(acc.flows.map(f => Number(String(f.date).slice(8, 10))));
    const base = { accountId: acc.accountId, code: acc.code, name: acc.name, total: r2(total), activeMonths: active.length, day };
    if (active.length <= 2) { out.push({ ...base, pattern: 'irregular', amount: r2(total) }); continue; }
    if (weeks.size / active.length >= 2.5) { out.push({ ...base, pattern: 'weekly', amount: r2(total / weeksInWindow) }); continue; }
    if (active.length >= M - 1) { out.push({ ...base, pattern: 'monthly', amount: r2(total / active.length) }); continue; }
    const idx = active.map(monthIndex);
    const everyOther = idx.every((v, i) => i === 0 || v - idx[i - 1] === 2);
    if (everyOther) {
      out.push({ ...base, pattern: 'bimonthly', amount: r2(total / active.length), lastMonth: active[active.length - 1] });
      continue;
    }
    out.push({ ...base, pattern: 'monthly', amount: r2(total / M) });
  }
  return out.sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
}

/** Amount per block for one repeating pattern. */
function patternInBlocks(p, blocks) {
  const amounts = blocks.map(() => 0);
  if (p.pattern === 'irregular') return amounts;
  if (p.pattern === 'weekly') return amounts.map(() => p.amount);
  const first = monthKeyOf(blocks[0].start), last = monthKeyOf(blocks[blocks.length - 1].end);
  for (let k = first; k <= last; k = addMonths(k, 1)) {
    if (p.pattern === 'bimonthly' && p.lastMonth && (monthIndex(k) - monthIndex(p.lastMonth)) % 2 !== 0) continue;
    const i = blockOf(blocks, dayIn(k, p.day));
    if (i >= 0 && i < blocks.length) amounts[i] += p.amount;
  }
  return amounts.map(r2);
}

// ─── Pure: invoices ──────────────────────────────────────────────────────────

/**
 * Open customer invoices → receipts per block.
 * invoices: [{ id, due_date, date, balance_due }]
 */
function customerReceipts(invoices, blocks, asOf, params) {
  const n = blocks.length;
  const amounts = blocks.map(() => 0);
  let after = 0, doubtful = 0, doubtfulCount = 0, uncollected = 0, total = 0;
  const pct = (params.collectionPct ?? 100) / 100;
  const delay = params.delayWeeks || 0;
  for (const inv of invoices) {
    const bal = Number(inv.balance_due) || 0;
    if (bal <= 0) continue;
    total += bal;
    const due = inv.due_date || inv.date || asOf;
    const overdueDays = daysBetween(due, asOf);
    if (overdueDays > DOUBTFUL_DAYS) { doubtful += bal; doubtfulCount++; continue; }
    const amount = bal * pct;
    uncollected += bal - amount;
    if (due > asOf) {
      const i = blockOf(blocks, addDays(due, 7 * delay));
      if (i >= n) after += amount; else amounts[Math.max(0, i)] += amount;
    } else {
      const share = amount / OVERDUE_SPREAD_WEEKS;
      for (let k = 0; k < OVERDUE_SPREAD_WEEKS; k++) {
        const i = k + delay;
        if (i >= n) after += share; else amounts[i] += share;
      }
    }
  }
  return { amounts: amounts.map(r2), after: r2(after), doubtful: r2(doubtful), doubtfulCount, uncollected: r2(uncollected), total: r2(total) };
}

/** Open supplier invoices → payments per block (positive amounts). Overdue → week 1. */
function supplierPayments(invoices, blocks, asOf) {
  const n = blocks.length;
  const amounts = blocks.map(() => 0);
  let after = 0, overdue = 0, total = 0;
  for (const inv of invoices) {
    const bal = Number(inv.balance_due) || 0;
    if (bal <= 0) continue;
    total += bal;
    const due = inv.due_date || inv.date || asOf;
    if (due <= asOf) { amounts[0] += bal; overdue += bal; continue; }
    const i = blockOf(blocks, due);
    if (i >= n) after += bal; else amounts[Math.max(0, i)] += bal;
  }
  return { amounts: amounts.map(r2), after: r2(after), overdue: r2(overdue), total: r2(total) };
}

// ─── Pure: people's own lines ────────────────────────────────────────────────

/** Dates of a line inside [from, to]. */
function occurrences(line, from, to) {
  const out = [];
  const start = String(line.start_date).slice(0, 10);
  const end = line.end_date ? String(line.end_date).slice(0, 10) : to;
  const last = end < to ? end : to;
  if (line.recurrence === 'once') { if (start >= from && start <= to) out.push(start); return out; }
  if (line.recurrence === 'weekly') {
    let d = start;
    if (d < from) d = addDays(d, Math.ceil(daysBetween(d, from) / 7) * 7);
    for (; d <= last && out.length < 600; d = addDays(d, 7)) out.push(d);
    return out;
  }
  // monthly: same day of the month as the start date (clamped to short months)
  const day = Number(start.slice(8, 10));
  for (let k = monthKeyOf(start); out.length < 400; k = addMonths(k, 1)) {
    const d = dayIn(k, day);
    if (d > last) break;
    if (d >= from) out.push(d);
  }
  return out;
}

function lineApplies(line, scenario) {
  return !line.deleted_at && (line.scenarios || SCENARIOS).includes(scenario);
}

function linesInBlocks(lines, blocks, scenario) {
  const from = blocks[0].start, to = blocks[blocks.length - 1].end;
  const rows = [];
  for (const l of lines) {
    if (!lineApplies(l, scenario) || !KINDS[l.kind]) continue;
    const amounts = blocks.map(() => 0);
    for (const d of occurrences(l, from, to)) amounts[blockOf(blocks, d)] += KINDS[l.kind].sign * Number(l.amount);
    if (amounts.some(a => a)) rows.push({ lineId: l.id, label: l.label, kind: l.kind, companyName: l.companyName || null, amounts: amounts.map(r2) });
  }
  return rows;
}

// ─── Pure: the 13-week forecast ──────────────────────────────────────────────

/**
 * @param {object} a
 *   asOf, openingCash, params (scenarioParams), customers / suppliers (open invoices),
 *   patterns (detectPatterns), lines (own lines), minCash (or null), glDebtors / glCreditors (reconciliation)
 */
function build13Week(a) {
  const blocks = weekBlocks(a.asOf);
  const p = a.params;
  const cust = customerReceipts(a.customers || [], blocks, a.asOf, p);
  const supp = supplierPayments(a.suppliers || [], blocks, a.asOf);
  const otherReceipts = [], otherPayments = [], irregular = [];
  for (const pat of a.patterns || []) {
    if (pat.pattern === 'irregular') { irregular.push({ name: pat.name, code: pat.code, total: pat.total, companyName: pat.companyName || null }); continue; }
    const raw = patternInBlocks(pat, blocks);
    const factor = pat.amount >= 0 ? p.receiptsPct / 100 : p.paymentsPct / 100;
    const row = { accountId: pat.accountId, code: pat.code, name: pat.name, pattern: pat.pattern, companyName: pat.companyName || null, amounts: raw.map(v => r2(v * factor)) };
    if (!row.amounts.some(v => v)) continue;
    (pat.amount >= 0 ? otherReceipts : otherPayments).push(row);
  }
  const manual = linesInBlocks(a.lines || [], blocks, p.name);
  const sumAt = (rows, i) => rows.reduce((t, r) => t + r.amounts[i], 0);

  let running = r2(a.openingCash);
  const weeks = blocks.map((b, i) => {
    const manualIn = manual.reduce((t, r) => t + Math.max(0, r.amounts[i]), 0);
    const manualOut = manual.reduce((t, r) => t + Math.max(0, -r.amounts[i]), 0);
    const receipts = { customers: cust.amounts[i], other: r2(sumAt(otherReceipts, i)), manual: r2(manualIn) };
    const payments = { suppliers: supp.amounts[i], other: r2(-sumAt(otherPayments, i)), manual: r2(manualOut) };
    const totalIn = r2(receipts.customers + receipts.other + receipts.manual);
    const totalOut = r2(payments.suppliers + payments.other + payments.manual);
    const opening = running;
    running = r2(opening + totalIn - totalOut);
    return { index: i, start: b.start, end: b.end, opening, receipts, payments, totalIn, totalOut, net: r2(totalIn - totalOut), closing: running };
  });

  const lowest = weeks.reduce((lo, w) => (w.closing < lo.closing ? w : lo), weeks[0]);
  const minCash = a.minCash == null ? null : Number(a.minCash);
  const belowMin = minCash == null ? [] : weeks.filter(w => w.closing < minCash).map(w => w.index);
  const notes = [];
  if (a.glDebtors != null && Math.abs(r2(a.glDebtors) - cust.total) >= 1) {
    notes.push(`Debtors in Ledger Leo are ${fmt(a.glDebtors)}, open customer invoices ${fmt(cust.total)}. The difference (opening balances, journals or unallocated receipts/credit notes) is not forecast.`);
  }
  if (a.glCreditors != null && Math.abs(r2(a.glCreditors) - supp.total) >= 1) {
    notes.push(`Creditors in Ledger Leo are ${fmt(a.glCreditors)}, open supplier invoices ${fmt(supp.total)}. The difference is not forecast.`);
  }
  if (cust.doubtful) notes.push(`${cust.doubtfulCount} customer invoice${cust.doubtfulCount === 1 ? '' : 's'} more than ${DOUBTFUL_DAYS} days overdue (${fmt(cust.doubtful)}) ${cust.doubtfulCount === 1 ? 'is' : 'are'} not counted as cash coming in.`);
  if (cust.uncollected) notes.push(`${p.label}: ${fmt(cust.uncollected)} of open customer invoices is assumed not to be collected.`);

  return {
    asOf: a.asOf,
    scenario: { name: p.name, label: p.label, params: { receiptsPct: p.receiptsPct, paymentsPct: p.paymentsPct, collectionPct: p.collectionPct, delayWeeks: p.delayWeeks } },
    openingCash: r2(a.openingCash),
    weeks,
    rows: { otherReceipts, otherPayments, manual },
    totals: {
      in: r2(weeks.reduce((t, w) => t + w.totalIn, 0)),
      out: r2(weeks.reduce((t, w) => t + w.totalOut, 0)),
      closing: weeks[weeks.length - 1].closing,
    },
    lowest: { index: lowest.index, start: lowest.start, closing: lowest.closing },
    minCash: minCash == null ? null : r2(minCash),
    belowMin,
    afterForecast: { customers: cust.after, suppliers: supp.after },
    doubtful: { amount: cust.doubtful, count: cust.doubtfulCount },
    irregular: irregular.sort((x, y) => Math.abs(y.total) - Math.abs(x.total)).slice(0, 8),
    notes,
  };
}

function fmt(v) {
  const n = r2(v);
  return (n < 0 ? '-R' : 'R') + Math.abs(n).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Pure: adds several 13-week forecasts together (group). Rows keep their company name. */
function sum13Week(parts, { asOf, params, groupLines = [], tag = true }) {
  const blocks = weekBlocks(asOf);
  const add = (a, b) => a.map((v, i) => r2(v + b[i]));
  const rows = { otherReceipts: [], otherPayments: [], manual: [] };
  for (const { name, f } of parts) {
    for (const k of Object.keys(rows)) for (const r of f.rows[k]) rows[k].push({ ...r, companyName: tag ? name : r.companyName });
  }
  rows.manual.push(...linesInBlocks(groupLines, blocks, params.name).map(r => ({ ...r, companyName: 'Group' })));
  const zero = blocks.map(() => 0);
  const field = (fn) => parts.reduce((acc, { f }) => add(acc, f.weeks.map(fn)), zero);
  const custIn = field(w => w.receipts.customers), suppOut = field(w => w.payments.suppliers);
  const otherIn = field(w => w.receipts.other), otherOut = field(w => w.payments.other);
  const groupManual = rows.manual.filter(r => r.companyName === 'Group');
  const manualIn = add(field(w => w.receipts.manual), groupManual.reduce((acc, r) => add(acc, r.amounts.map(v => Math.max(0, v))), zero));
  const manualOut = add(field(w => w.payments.manual), groupManual.reduce((acc, r) => add(acc, r.amounts.map(v => Math.max(0, -v))), zero));
  let running = r2(parts.reduce((t, { f }) => t + f.openingCash, 0));
  const openingCash = running;
  const weeks = blocks.map((b, i) => {
    const receipts = { customers: custIn[i], other: otherIn[i], manual: r2(manualIn[i]) };
    const payments = { suppliers: suppOut[i], other: otherOut[i], manual: r2(manualOut[i]) };
    const totalIn = r2(receipts.customers + receipts.other + receipts.manual);
    const totalOut = r2(payments.suppliers + payments.other + payments.manual);
    const opening = running;
    running = r2(opening + totalIn - totalOut);
    return { index: i, start: b.start, end: b.end, opening, receipts, payments, totalIn, totalOut, net: r2(totalIn - totalOut), closing: running };
  });
  const lowest = weeks.reduce((lo, w) => (w.closing < lo.closing ? w : lo), weeks[0]);
  return {
    asOf,
    scenario: parts[0] ? parts[0].f.scenario : { name: params.name, label: params.label },
    openingCash,
    weeks,
    rows,
    totals: { in: r2(weeks.reduce((t, w) => t + w.totalIn, 0)), out: r2(weeks.reduce((t, w) => t + w.totalOut, 0)), closing: weeks[weeks.length - 1].closing },
    lowest: { index: lowest.index, start: lowest.start, closing: lowest.closing },
    minCash: null,
    belowMin: [],
    afterForecast: {
      customers: r2(parts.reduce((t, { f }) => t + f.afterForecast.customers, 0)),
      suppliers: r2(parts.reduce((t, { f }) => t + f.afterForecast.suppliers, 0)),
    },
    doubtful: {
      amount: r2(parts.reduce((t, { f }) => t + f.doubtful.amount, 0)),
      count: parts.reduce((t, { f }) => t + f.doubtful.count, 0),
    },
    irregular: parts.flatMap(({ name, f }) => f.irregular.map(x => ({ ...x, companyName: name })))
      .sort((x, y) => Math.abs(y.total) - Math.abs(x.total)).slice(0, 8),
    notes: parts.flatMap(({ name, f }) => f.notes.map(t => `${name}: ${t}`)),
    companies: parts.map(({ companyId, name, f }) => ({ companyId, name, openingCash: f.openingCash, closing: f.totals.closing, lowest: f.lowest })),
  };
}

// ─── Pure: the 3-way forecast ────────────────────────────────────────────────

const PL_KEYS = ['operatingIncome', 'costOfSales', 'grossProfit', 'otherIncome', 'operatingExpenses', 'depreciation', 'operatingProfit', 'financeCosts', 'netProfit'];

/** P&L totals from { accountId: amount } through Leo's grouping (budgetService.totalsFromAmounts). */
function plFromAmounts(accounts, amounts, totalsFromAmounts) {
  const t = totalsFromAmounts(accounts, amounts);
  const out = {};
  for (const k of PL_KEYS) out[k] = r2(t[k]);
  return out;
}

/** Apply the scenario's %s per account: income × receiptsPct, cost of sales + operating expenses × paymentsPct. */
function scaleAmounts(accounts, amounts, params) {
  const out = {};
  for (const a of accounts) {
    const v = Number(amounts[a.id]) || 0;
    if (!v) continue;
    const sub = classifyAccountBalance(a, null).sub_type;
    const f = a.type === 'income' ? params.receiptsPct / 100
      : (sub === 'cost_of_sales' || sub === 'operating_expense') ? params.paymentsPct / 100 : 1;
    out[a.id] = v * f;
  }
  return out;
}

/** Sum of own lines of the given kinds in a month. */
function linesInMonth(lines, monthKey, kinds, scenario) {
  let t = 0;
  for (const l of lines) {
    if (!lineApplies(l, scenario) || !kinds.includes(l.kind)) continue;
    t += occurrences(l, `${monthKey}-01`, monthEnd(monthKey)).length * Number(l.amount);
  }
  return r2(t);
}

/**
 * @param {object} a
 *   months ['YYYY-MM'×12], opening { date, bs (balanceSheetOf lines) }, plByMonth [{ month, basis, pl }]
 *   (scenario already applied), history { revenue3, costs3 } (monthly averages of the last 3 months),
 *   lines, params, bsTotals (consolidationService)
 */
function buildThreeWay(a) {
  const p = a.params;
  const open = a.opening.bs;
  const debtorRatio0 = a.history.revenue3 > 0 ? open.debtors / a.history.revenue3 : null;
  const creditorRatio = a.history.costs3 > 0 ? open.creditors / a.history.costs3 : null;
  // worst case: customers pay later → debtor days + 7 per week of delay
  const debtorRatio = debtorRatio0 == null ? null : debtorRatio0 + (p.delayWeeks || 0) * 7 / 30;
  let prev = { ...open };
  let netCash = r2(open.cash - open.overdraft);
  const months = [];
  for (const m of a.plByMonth) {
    const pl = { ...m.pl };
    const manualIncome = linesInMonth(a.lines, m.month, ['income'], p.name);
    const manualExpense = linesInMonth(a.lines, m.month, ['expense'], p.name);
    const revenueBase = pl.operatingIncome;
    const costsBase = pl.costOfSales + pl.operatingExpenses;
    if (manualIncome || manualExpense) {
      pl.operatingIncome = r2(pl.operatingIncome + manualIncome);
      pl.grossProfit = r2(pl.grossProfit + manualIncome);
      pl.operatingExpenses = r2(pl.operatingExpenses + manualExpense);
      pl.operatingProfit = r2(pl.operatingProfit + manualIncome - manualExpense);
      pl.netProfit = r2(pl.netProfit + manualIncome - manualExpense);
    }
    const capex = linesInMonth(a.lines, m.month, ['asset_purchase'], p.name);
    const sale = linesInMonth(a.lines, m.month, ['asset_sale'], p.name);
    const loanIn = linesInMonth(a.lines, m.month, ['loan_in'], p.name);
    const loanOut = linesInMonth(a.lines, m.month, ['loan_out'], p.name);
    const capital = linesInMonth(a.lines, m.month, ['capital_in'], p.name);
    const drawings = linesInMonth(a.lines, m.month, ['drawings'], p.name);

    const bs = { ...prev };
    bs.debtors = debtorRatio == null ? prev.debtors : r2(debtorRatio * revenueBase);
    bs.creditors = creditorRatio == null ? prev.creditors : r2(creditorRatio * costsBase);
    bs.ppe = r2(prev.ppe + capex - sale - pl.depreciation);
    bs.long_term_loans = r2(prev.long_term_loans + loanIn - loanOut);
    bs.share_capital = r2(prev.share_capital + capital);
    bs.reserves = r2(prev.reserves - drawings);
    bs.profit_to_date = r2(prev.profit_to_date + pl.netProfit);

    const operating = r2(pl.netProfit + pl.depreciation - (bs.debtors - prev.debtors) + (bs.creditors - prev.creditors));
    const investing = r2(sale - capex);
    const financing = r2(loanIn - loanOut + capital - drawings);
    const net = r2(operating + investing + financing);
    const openingCash = netCash;
    netCash = r2(netCash + net);
    bs.cash = netCash >= 0 ? netCash : 0;
    bs.overdraft = netCash < 0 ? -netCash : 0;
    const totals = a.bsTotals(bs);
    months.push({
      month: m.month, label: monthLabel(m.month), basis: m.basis, basisLabel: BASIS_LABELS[m.basis] || m.basis,
      pl,
      cashFlow: {
        netProfit: pl.netProfit, depreciation: pl.depreciation,
        debtorsChange: r2(-(bs.debtors - prev.debtors)), creditorsChange: r2(bs.creditors - prev.creditors),
        operating, capex: r2(-capex), assetSales: sale, investing,
        loans: r2(loanIn - loanOut), capital, drawings: r2(-drawings), financing,
        net, openingCash, closingCash: netCash,
      },
      bs, totals,
    });
    prev = bs;
  }
  const notes = [];
  if (debtorRatio0 == null) notes.push('No revenue in the last 3 months, so debtors are kept at today\'s level.');
  if (creditorRatio == null) notes.push('No costs in the last 3 months, so creditors are kept at today\'s level.');
  notes.push('Inventory, VAT, PAYE, accruals and other balances stay at their level at the start; income tax is not forecast.');
  if (months.some(x => !x.totals.balanced)) notes.push('A forecast month does not balance — please report this (it means the opening balance sheet in Leo does not balance).');
  const totalOf = k => r2(months.reduce((t, x) => t + x.pl[k], 0));
  return {
    opening: { date: a.opening.date, bs: open, totals: a.bsTotals(open) },
    months,
    year: { revenue: totalOf('operatingIncome'), grossProfit: totalOf('grossProfit'), netProfit: totalOf('netProfit'), closingCash: months.length ? months[months.length - 1].cashFlow.closingCash : netCash },
    ratios: {
      debtorDays: debtorRatio == null ? null : Math.round(debtorRatio * 30),
      creditorDays: creditorRatio == null ? null : Math.round(creditorRatio * 30),
    },
    lowestCash: months.reduce((lo, x) => (lo == null || x.cashFlow.closingCash < lo.closingCash ? { month: x.month, label: x.label, closingCash: x.cashFlow.closingCash } : lo), null),
    scenario: { name: p.name, label: p.label },
    notes,
  };
}

// ─── Pure: validation of a line ──────────────────────────────────────────────

function validateLine(body, { today }) {
  const b = body || {};
  const label = String(b.label == null ? '' : b.label).trim();
  if (!label || label.length > 120) throw new ForecastError(400, 'Give the line a description (at most 120 characters)');
  if (!KINDS[b.kind]) throw new ForecastError(400, 'Choose what kind of line this is');
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) throw new ForecastError(400, 'The amount must be more than 0');
  const start = String(b.start_date || '');
  if (!DATE_RE.test(start) || Number.isNaN(toDate(start).getTime())) throw new ForecastError(400, 'Choose a date');
  if (start < addDays(today, -366) || start > addDays(today, 5 * 366)) throw new ForecastError(400, 'The date must be within a year back and five years ahead');
  const recurrence = b.recurrence || 'once';
  if (!RECURRENCES.includes(recurrence)) throw new ForecastError(400, 'Repeat must be once, weekly or monthly');
  let end = b.end_date ? String(b.end_date) : null;
  if (recurrence === 'once') end = null;
  if (end && (!DATE_RE.test(end) || end < start)) throw new ForecastError(400, 'The end date must be on or after the start date');
  const scen = Array.isArray(b.scenarios) && b.scenarios.length ? [...new Set(b.scenarios.map(String))] : SCENARIOS.slice();
  if (scen.some(s => !SCENARIOS.includes(s))) throw new ForecastError(400, 'Unknown scenario');
  const notes = b.notes == null || b.notes === '' ? null : String(b.notes).trim().slice(0, 1000);
  return { label, kind: b.kind, amount: r2(amount), start_date: start, recurrence, end_date: end, scenarios: SCENARIOS.filter(s => scen.includes(s)), notes };
}

// Phase 7 (Ruan 2026-12-02): a group has the low-cash e-mail too (default recipients = the parent's people).
// The second argument is kept for callers; groups and companies validate the same way now.
// eslint-disable-next-line no-unused-vars
function validateSettings(body, { isGroup } = {}) {
  const b = body || {};
  const out = {};
  if (b.scenarios !== undefined) out.scenarios = validateScenarios(b.scenarios);
  if (b.basis !== undefined) {
    if (!BASES.includes(b.basis)) throw new ForecastError(400, 'Unknown forecast basis');
    out.basis = b.basis;
  }
  {
    if (b.min_cash !== undefined) {
      if (b.min_cash === null || b.min_cash === '') out.min_cash = null;
      else {
        const v = Number(b.min_cash);
        if (!Number.isFinite(v) || Math.abs(v) > MAX_AMOUNT) throw new ForecastError(400, 'Minimum cash must be a number');
        out.min_cash = r2(v);
      }
    }
    if (b.alerts_enabled !== undefined) out.alerts_enabled = b.alerts_enabled === true;
    if (b.alert_recipients !== undefined) {
      const list = (Array.isArray(b.alert_recipients) ? b.alert_recipients : String(b.alert_recipients || '').split(/[,;\s]+/))
        .map(s => String(s).trim()).filter(Boolean);
      if (list.length > 10) throw new ForecastError(400, 'At most 10 e-mail addresses');
      const bad = list.filter(s => !EMAIL_RE.test(s));
      if (bad.length) throw new ForecastError(400, `Not a valid e-mail address: ${bad[0]}`);
      out.alert_recipients = [...new Set(list)];
    }
  }
  return out;
}

// ─── Data access ─────────────────────────────────────────────────────────────

function scopeWhere(scope, alias = '') {
  const a = alias ? alias + '.' : '';
  return scope.groupId ? { sql: `${a}group_id = $1`, val: scope.groupId } : { sql: `${a}company_id = $1`, val: scope.companyId };
}

async function loadSettings(scope) {
  const w = scopeWhere(scope);
  const { rows } = await db.query(
    `SELECT min_cash, alerts_enabled, alert_recipients, scenarios, basis, updated_at FROM insights_forecast_settings WHERE ${w.sql}`, [w.val]);
  const r = rows[0] || {};
  return {
    min_cash: r.min_cash == null ? null : Number(r.min_cash),
    alerts_enabled: !!r.alerts_enabled,
    alert_recipients: r.alert_recipients || [],
    scenarios: r.scenarios || {},
    basis: r.basis || 'auto',
    updated_at: r.updated_at || null,
  };
}

async function loadLines(scope, { includeRemoved = false } = {}) {
  const w = scopeWhere(scope);
  const { rows } = await db.query(
    `SELECT id, label, kind, amount, to_char(start_date, 'YYYY-MM-DD') AS start_date, recurrence,
            to_char(end_date, 'YYYY-MM-DD') AS end_date, scenarios, notes, deleted_at, updated_at
       FROM insights_forecast_lines WHERE ${w.sql}${includeRemoved ? '' : ' AND deleted_at IS NULL'} ORDER BY start_date, id`, [w.val]);
  return rows.map(r => ({ ...r, amount: Number(r.amount) }));
}

/** Open (posted, unpaid) invoices; links to other companies come along for group eliminations. */
async function openInvoices(companyId) {
  const [cust, supp] = await Promise.all([
    db.query(
      `SELECT ci.id, to_char(ci.due_date, 'YYYY-MM-DD') AS due_date, to_char(ci.date, 'YYYY-MM-DD') AS date, ci.balance_due, c.linked_company_id
         FROM customer_invoices ci LEFT JOIN customers c ON c.id = ci.customer_id
        WHERE ci.company_id = $1 AND ci.journal_id IS NOT NULL AND ci.balance_due > 0
          AND ci.status NOT IN ('draft', 'void', 'cancelled', 'paid')`, [companyId]),
    db.query(
      `SELECT si.id, to_char(si.due_date, 'YYYY-MM-DD') AS due_date, to_char(si.date, 'YYYY-MM-DD') AS date, si.balance_due, s.linked_company_id
         FROM supplier_invoices si LEFT JOIN suppliers s ON s.id = si.supplier_id
        WHERE si.company_id = $1 AND si.journal_id IS NOT NULL AND si.balance_due > 0
          AND si.status NOT IN ('draft', 'void', 'cancelled', 'paid')`, [companyId]),
  ]);
  const map = r => ({ id: r.id, due_date: r.due_date, date: r.date, balance_due: Number(r.balance_due), linked_company_id: r.linked_company_id });
  return { customers: cust.rows.map(map), suppliers: supp.rows.map(map) };
}

/**
 * Cash effect of every non-bank line of journals that touch a bank account,
 * excluding the debtors / creditors control accounts (those are the invoices).
 * Same journal statuses as Leo's reports (posted + reversed, so a reversal nets out).
 */
async function bankFlows(companyId, from, to) {
  const { rows } = await db.query(
    `SELECT to_char(j.date, 'YYYY-MM-DD') AS date, a.id AS account_id, a.code, a.name, jl.debit, jl.credit
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id
       JOIN accounts a ON a.id = jl.account_id
      WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date BETWEEN $2 AND $3
        AND COALESCE(a.reporting_group, '') NOT IN ('bank_cash', 'debtors', 'creditors')
        AND EXISTS (SELECT 1 FROM journal_lines b JOIN accounts ba ON ba.id = b.account_id
                     WHERE b.journal_id = j.id AND ba.reporting_group = 'bank_cash')`, [companyId, from, to]);
  return rows.map(r => ({ accountId: r.account_id, code: r.code, name: r.name, date: r.date,
    amount: (Number(r.credit) || 0) - (Number(r.debit) || 0) }));
}


function checkAsOf(asOf) {
  const today = todaySA();
  if (asOf == null || asOf === '') return today;
  if (!DATE_RE.test(asOf) || Number.isNaN(toDate(asOf).getTime())) throw new ForecastError(400, 'asOf must be a YYYY-MM-DD date');
  if (asOf > today || asOf < addDays(today, -366)) throw new ForecastError(400, 'asOf must be today or within the last year');
  return asOf;
}

/** Look-back window: the LOOKBACK_MONTHS complete months before asOf's month. */
function lookback(asOf) {
  const thisMonth = monthKeyOf(asOf);
  return { from: `${addMonths(thisMonth, -LOOKBACK_MONTHS)}-01`, to: monthEnd(addMonths(thisMonth, -1)) };
}

async function hasLedger(companyId) {
  const { rows } = await db.query(`SELECT 1 FROM journals WHERE company_id = $1 AND status IN ('posted','reversed') LIMIT 1`, [companyId]);
  return rows.length > 0;
}

/**
 * 13-week forecast of one company.
 * opts: { asOf, scenario, params (override, group), excludeLinked (Set of company ids: drop invoices with those), withLines }
 */
async function companyCash13(companyId, opts = {}) {
  const asOf = checkAsOf(opts.asOf);
  if (!(await hasLedger(companyId))) return { available: false, reason: 'no_data' };
  const { balancesAt } = require('./overviewService');
  const settings = opts.settings || await loadSettings({ companyId });
  const params = opts.params || scenarioParams(settings, opts.scenario);
  const lb = lookback(asOf);
  const [bal, inv, flows, lines] = await Promise.all([
    balancesAt(companyId, asOf),
    openInvoices(companyId),
    bankFlows(companyId, lb.from, lb.to),
    opts.withLines === false ? [] : loadLines({ companyId }),
  ]);
  const ex = opts.excludeLinked;
  const keep = i => !(ex && i.linked_company_id && ex.has(i.linked_company_id) && i.linked_company_id !== companyId);
  const customers = inv.customers.filter(keep), suppliers = inv.suppliers.filter(keep);
  const f = build13Week({
    asOf, openingCash: bal.cash, params, customers, suppliers,
    patterns: detectPatterns(flows, lb.from, lb.to), lines,
    minCash: opts.params ? null : settings.min_cash,
    glDebtors: ex ? null : bal.debtors, glCreditors: ex ? null : bal.creditors,
  });
  if (ex) {
    const dropped = inv.customers.length - customers.length + inv.suppliers.length - suppliers.length;
    if (dropped) f.notes.push(`${dropped} open invoice${dropped === 1 ? '' : 's'} between group companies left out (they cancel out in the group).`);
  }
  return { available: true, source: 'Ledger Leo — posted bank balance, open invoices and the last 6 months of bank movements', lookback: lb, ...f };
}

/** Consolidated 13-week forecast of a saved group (loadGroup result). All members at 100% (cash is not split by ownership). */
async function groupCash13(group, opts = {}) {
  const asOf = checkAsOf(opts.asOf);
  const settings = opts.settings || await loadSettings({ groupId: group.id });
  const params = scenarioParams(settings, opts.scenario);
  const memberIds = new Set(group.members.map(m => m.companyId));
  const parts = [];
  const skipped = [];
  for (const m of group.members) {   // one after the other: each member runs 4 queries in parallel
    const f = await companyCash13(m.companyId, { asOf, params, excludeLinked: memberIds });
    if (f.available) parts.push({ companyId: m.companyId, name: m.name, f }); else skipped.push(m.name);
  }
  if (!parts.length) return { available: false, reason: 'no_data' };
  const groupLines = await loadLines({ groupId: group.id });
  const out = sum13Week(parts, { asOf, params, groupLines });
  if (skipped.length) out.notes.push(`No Ledger Leo figures yet for: ${skipped.join(', ')}.`);
  out.notes.push('Group cash is the sum of every company\'s bank balance at 100% (cash is not split by ownership %). Payments between group companies that are not invoices in Leo are not recognised as intercompany.');
  return { available: true, source: 'Ledger Leo — every group company, open invoices between group companies left out', ...out };
}

/** 12-month 3-way forecast of one company. */
async function companyThreeWay(companyId, opts = {}) {
  const asOf = checkAsOf(opts.asOf);
  if (!(await hasLedger(companyId))) return { available: false, reason: 'no_data' };
  const budgets = require('./budgetService');
  const { _internal: cons } = require('./consolidationService');
  const settings = opts.settings || await loadSettings({ companyId });
  // Phase 7: a group forecast passes its own scenario (params) and basis
  const params = opts.params || scenarioParams(settings, opts.scenario);
  const basisSetting = opts.basis || settings.basis;
  const startMonth = monthKeyOf(asOf);
  const months = Array.from({ length: MONTHS_3WAY }, (_, i) => addMonths(startMonth, i));
  const openDate = monthEnd(addMonths(startMonth, -1));
  const histFrom = `${addMonths(startMonth, -12)}-01`;

  // Phase 7 (speed): one summed query (financeData.accountSums, same journal rules as
  // fetchAccountBalances) instead of three fetches of every line.
  const { accountSums } = require('./financeData');
  const [sums, budget, lines] = await Promise.all([
    accountSums(companyId, { upto: { to: openDate } }, { from: histFrom, to: openDate }),
    budgets.budgetByMonth(companyId, `${months[0]}-01`, monthEnd(months[months.length - 1])),
    opts.withLines === false ? [] : loadLines({ companyId }),
  ]);
  const plAcc = sums.accounts.filter(a => a.type === 'income' || a.type === 'expense');
  const bsAcc = sums.accounts.filter(a => a.type === 'asset' || a.type === 'liability' || a.type === 'equity');
  const { _internal: bi } = budgets;
  const accounts = budget ? mergeAccounts(plAcc, budget.accounts) : plAcc;
  const profitToDate = plTotalsNet(plAcc, sums.sums.upto);
  const openingBs = cons.balanceSheetOf(bsAcc, sums.sums.upto, profitToDate);

  const histByMonth = sums.months;
  const actualOf = key => bi.actualAmounts(accounts, histByMonth[key] || {});
  const last3 = [1, 2, 3].map(i => addMonths(startMonth, -i));
  const trendAmounts = {};
  for (const k of last3) for (const [id, v] of Object.entries(actualOf(k))) trendAmounts[id] = (trendAmounts[id] || 0) + v / 3;
  const last3Totals = last3.map(k => plFromAmounts(accounts, actualOf(k), bi.totalsFromAmounts));
  const revenue3 = last3Totals.reduce((t, x) => t + x.operatingIncome, 0) / 3;
  const costs3 = last3Totals.reduce((t, x) => t + x.costOfSales + x.operatingExpenses, 0) / 3;

  const plByMonth = months.map(m => {
    const ly = addMonths(m, -12);
    const hasLy = !!histByMonth[ly] && Object.keys(histByMonth[ly]).length > 0;
    let basis = basisSetting;
    if (basis === 'auto') basis = budget && budget.covered.has(m) ? 'budget' : hasLy ? 'last_year' : 'trend';
    if (basis === 'budget' && !(budget && budget.covered.has(m))) basis = hasLy ? 'last_year' : 'trend';
    if (basis === 'last_year' && !hasLy) basis = 'trend';
    const raw = basis === 'budget' ? (budget.byMonth[m] || {}) : basis === 'last_year' ? actualOf(ly) : trendAmounts;
    return { month: m, basis, pl: plFromAmounts(accounts, scaleAmounts(accounts, raw, params), bi.totalsFromAmounts) };
  });

  const f = buildThreeWay({
    months, opening: { date: openDate, bs: openingBs }, plByMonth,
    history: { revenue3, costs3 }, lines, params, bsTotals: cons.bsTotals,
  });
  return { available: true, source: 'Ledger Leo — balance sheet at the end of last month, P&L from budget / last year / recent months', basisSetting, ...f };
}

const BS_KEYS_3WAY = () => require('./consolidationService').BS_SECTIONS.flatMap(s => s.lines.map(([k]) => k));
const CF_KEYS = ['netProfit', 'depreciation', 'debtorsChange', 'creditorsChange', 'operating', 'capex', 'assetSales', 'investing', 'loans', 'capital', 'drawings', 'financing', 'net', 'openingCash', 'closingCash'];

/**
 * Pure (Phase 7): adds members' 3-way forecasts together and takes out the
 * intercompany receivable / payable at the opening date (held constant — a
 * forecast cannot know future intercompany trade). An unequal pair keeps the
 * group balanced on "Intercompany difference — investigate", as in the consolidation.
 * parts: [{ name, f }] (buildThreeWay results, same months); ic: { receivable, payable }
 */
function sumThreeWay(parts, ic, bsTotalsFn, scenario) {
  const keys = BS_KEYS_3WAY();
  const R = r2(ic.receivable || 0), P = r2(ic.payable || 0);
  const elim = bs => {
    const o = { ...bs };
    o.debtors = r2((o.debtors || 0) - R);
    o.creditors = r2((o.creditors || 0) - P);
    o.intercompany_difference = r2((o.intercompany_difference || 0) + (P - R));
    return o;
  };
  const sumObj = (objs, ks) => { const o = {}; for (const k of ks) o[k] = r2(objs.reduce((t, x) => t + (Number(x[k]) || 0), 0)); return o; };
  const openingBs = elim(sumObj(parts.map(p => p.f.opening.bs), keys));
  const months = parts[0].f.months.map((m0, i) => {
    const ms = parts.map(p => p.f.months[i]);
    const bs = elim(sumObj(ms.map(m => m.bs), keys));
    const bases = [...new Set(ms.map(m => m.basisLabel))];
    return {
      month: m0.month, label: m0.label, basis: bases.length === 1 ? ms[0].basis : 'mixed', basisLabel: bases.length === 1 ? bases[0] : 'Mixed (per company)',
      pl: sumObj(ms.map(m => m.pl), PL_KEYS), cashFlow: sumObj(ms.map(m => m.cashFlow), CF_KEYS), bs, totals: bsTotalsFn(bs),
    };
  });
  const totalOf = k => r2(months.reduce((t, x) => t + x.pl[k], 0));
  const notes = [
    'Group forecast = the companies\' own forecasts added up at 100% (the minority share is not split off), with the intercompany balances at the start taken out.',
    'Future intercompany sales and purchases are not eliminated — a forecast cannot know them. Each company\'s own lines and basis are used.',
  ];
  if (Math.abs(P - R) >= 0.01) notes.push('The intercompany receivable and payable at the start do not match — the difference is shown as "Intercompany difference — investigate".');
  if (months.some(x => !x.totals.balanced)) notes.push('A forecast month does not balance — please report this.');
  return {
    opening: { date: parts[0].f.opening.date, bs: openingBs, totals: bsTotalsFn(openingBs) },
    months,
    year: { revenue: totalOf('operatingIncome'), grossProfit: totalOf('grossProfit'), netProfit: totalOf('netProfit'), closingCash: months.length ? months[months.length - 1].cashFlow.closingCash : 0 },
    ratios: { debtorDays: null, creditorDays: null },
    lowestCash: months.reduce((lo, x) => (lo == null || x.cashFlow.closingCash < lo.closingCash ? { month: x.month, label: x.label, closingCash: x.cashFlow.closingCash } : lo), null),
    scenario,
    intercompany: { receivable: R, payable: P },
    companies: parts.map(p => ({ companyId: p.companyId, name: p.name, netProfit: p.f.year.netProfit, closingCash: p.f.year.closingCash })),
    notes: notes.concat(parts.flatMap(p => (p.f.notes || []).map(t => `${p.name}: ${t}`))),
  };
}

/** Phase 7: the group's 12-month 3-way forecast (group scenario + basis; members' own lines; group lines as an extra part). */
async function groupThreeWay(group, opts = {}) {
  const asOf = checkAsOf(opts.asOf);
  const settings = opts.settings || await loadSettings({ groupId: group.id });
  const params = scenarioParams(settings, opts.scenario);
  const cons = require('./consolidationService');
  const parts = [], skipped = [];
  for (const m of group.members) {
    const f = await companyThreeWay(m.companyId, { asOf, params, basis: settings.basis });
    if (f.available) parts.push({ companyId: m.companyId, name: m.name, f }); else skipped.push(m.name);
  }
  if (!parts.length) return { available: false, reason: 'no_data' };
  // group-level own lines: a zero "company" that only carries those lines (balanced by construction)
  const groupLines = await loadLines({ groupId: group.id });
  if (groupLines.length) {
    const months = parts[0].f.months.map(m => m.month);
    const zeroPl = { operatingIncome: 0, costOfSales: 0, grossProfit: 0, otherIncome: 0, operatingExpenses: 0, depreciation: 0, operatingProfit: 0, financeCosts: 0, netProfit: 0 };
    const f = buildThreeWay({ months, opening: { date: parts[0].f.opening.date, bs: cons._internal.emptyBs() },
      plByMonth: months.map(month => ({ month, basis: 'trend', pl: { ...zeroPl } })), history: { revenue3: 0, costs3: 0 },
      lines: groupLines, params, bsTotals: cons._internal.bsTotals });
    f.notes = [];
    parts.push({ companyId: null, name: 'Group lines', f });
  }
  const ic = await cons.intercompanyBalancesAt(group, parts[0].f.opening.date);
  const out = sumThreeWay(parts, ic, cons._internal.bsTotals, { name: params.name, label: params.label });
  if (skipped.length) out.notes.push(`No Ledger Leo figures yet for: ${skipped.join(', ')}.`);
  return { available: true, source: 'Ledger Leo — every group company\'s balance sheet at the end of last month; intercompany balances taken out', basisSetting: settings.basis, ...out };
}

function mergeAccounts(a, b) {
  const seen = new Set(a.map(x => x.id));
  return a.concat(b.filter(x => !seen.has(x.id)));
}

function plTotalsNet(accounts, agg) {
  let t = 0;
  for (const a of accounts) t += classifyAccountBalance(a, agg[a.id]).balance * (a.type === 'income' ? 1 : -1);
  return t;
}

// ─── Settings + lines (writes) ───────────────────────────────────────────────

function userName(user) { return (user && (user.fullName || user.username || user.email)) || 'Unknown user'; }

async function logChange(client, scope, event, lineId, detail, user) {
  await client.query(
    `INSERT INTO insights_forecast_changes (company_id, group_id, event, line_id, detail, user_id, user_name) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [scope.companyId || null, scope.groupId || null, event, lineId || null, detail ? String(detail).slice(0, 2000) : null, user && user.userId ? user.userId : null, userName(user)]);
}

function describeLine(l) {
  const rep = l.recurrence === 'once' ? `on ${l.start_date}` : `${l.recurrence} from ${l.start_date}${l.end_date ? ' to ' + l.end_date : ''}`;
  return `${KINDS[l.kind].label} "${l.label}" ${fmt(l.amount)} ${rep} (${l.scenarios.join('/')})`;
}

async function saveSettings(scope, user, body) {
  const vals = validateSettings(body, { isGroup: !!scope.groupId });
  if (!Object.keys(vals).length) throw new ForecastError(400, 'Nothing to save');
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const col = scope.groupId ? 'group_id' : 'company_id';
    const id = scope.groupId || scope.companyId;
    const { rows: [cur] } = await client.query(`SELECT * FROM insights_forecast_settings WHERE ${col} = $1 FOR UPDATE`, [id]);
    const next = {
      min_cash: cur ? cur.min_cash : null, alerts_enabled: cur ? cur.alerts_enabled : false,
      alert_recipients: cur ? cur.alert_recipients : [], scenarios: cur ? cur.scenarios : {}, basis: cur ? cur.basis : 'auto',
      ...vals,
    };
    if (vals.scenarios) next.scenarios = { ...(cur ? cur.scenarios : {}), ...vals.scenarios };
    if (cur) {
      await client.query(
        `UPDATE insights_forecast_settings SET min_cash = $2, alerts_enabled = $3, alert_recipients = $4, scenarios = $5, basis = $6,
                updated_by_user_id = $7, updated_at = NOW() WHERE id = $1`,
        [cur.id, next.min_cash, next.alerts_enabled, next.alert_recipients, JSON.stringify(next.scenarios), next.basis, user && user.userId ? user.userId : null]);
    } else {
      await client.query(
        `INSERT INTO insights_forecast_settings (${col}, min_cash, alerts_enabled, alert_recipients, scenarios, basis, updated_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, next.min_cash, next.alerts_enabled, next.alert_recipients, JSON.stringify(next.scenarios), next.basis, user && user.userId ? user.userId : null]);
    }
    const parts = [];
    if (vals.basis !== undefined) parts.push(`basis ${vals.basis}`);
    if (vals.min_cash !== undefined) parts.push(`minimum cash ${vals.min_cash == null ? 'none' : fmt(vals.min_cash)}`);
    if (vals.alerts_enabled !== undefined) parts.push(`low-cash e-mail ${vals.alerts_enabled ? 'on' : 'off'}`);
    if (vals.alert_recipients !== undefined) parts.push(`recipients ${vals.alert_recipients.length ? vals.alert_recipients.join(', ') : 'default'}`);
    if (vals.scenarios) parts.push('scenarios ' + JSON.stringify(vals.scenarios));
    await logChange(client, scope, 'settings', null, parts.join('; '), user);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return loadSettings(scope);
}

async function addLine(scope, user, body) {
  const v = validateLine(body, { today: todaySA() });
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const col = scope.groupId ? 'group_id' : 'company_id';
    const { rows: [{ n }] } = await client.query(
      `SELECT COUNT(*)::int AS n FROM insights_forecast_lines WHERE ${col} = $1 AND deleted_at IS NULL`, [scope.groupId || scope.companyId]);
    if (n >= MAX_LINES) throw new ForecastError(400, `At most ${MAX_LINES} forecast lines`);
    const { rows: [row] } = await client.query(
      `INSERT INTO insights_forecast_lines (${col}, label, kind, amount, start_date, recurrence, end_date, scenarios, notes, created_by_user_id, updated_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
      [scope.groupId || scope.companyId, v.label, v.kind, v.amount, v.start_date, v.recurrence, v.end_date, v.scenarios, v.notes, user && user.userId ? user.userId : null]);
    await logChange(client, scope, 'line_added', row.id, describeLine(v), user);
    await client.query('COMMIT');
    return { id: row.id, ...v };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function lockLine(client, scope, id) {
  const col = scope.groupId ? 'group_id' : 'company_id';
  const { rows: [row] } = await client.query(
    `SELECT id, label, kind, amount, to_char(start_date, 'YYYY-MM-DD') AS start_date, recurrence, to_char(end_date, 'YYYY-MM-DD') AS end_date, scenarios, deleted_at
       FROM insights_forecast_lines WHERE id = $1 AND ${col} = $2 FOR UPDATE`, [id, scope.groupId || scope.companyId]);
  if (!row || row.deleted_at) throw new ForecastError(404, 'Forecast line not found');
  return { ...row, amount: Number(row.amount) };
}

async function updateLine(scope, user, id, body) {
  const v = validateLine(body, { today: todaySA() });
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const old = await lockLine(client, scope, id);
    await client.query(
      `UPDATE insights_forecast_lines SET label = $2, kind = $3, amount = $4, start_date = $5, recurrence = $6, end_date = $7,
              scenarios = $8, notes = $9, updated_by_user_id = $10, updated_at = NOW() WHERE id = $1`,
      [id, v.label, v.kind, v.amount, v.start_date, v.recurrence, v.end_date, v.scenarios, v.notes, user && user.userId ? user.userId : null]);
    await logChange(client, scope, 'line_changed', id, `${describeLine(old)} → ${describeLine(v)}`, user);
    await client.query('COMMIT');
    return { id, ...v };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function removeLine(scope, user, id) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const old = await lockLine(client, scope, id);
    await client.query(`UPDATE insights_forecast_lines SET deleted_at = NOW(), updated_by_user_id = $2, updated_at = NOW() WHERE id = $1`,
      [id, user && user.userId ? user.userId : null]);
    await logChange(client, scope, 'line_removed', id, describeLine(old), user);
    await client.query('COMMIT');
    return { removed: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listChanges(scope, limit = 200) {
  const w = scopeWhere(scope);
  const n = Math.min(500, Math.max(1, Number(limit) || 200));
  const { rows } = await db.query(
    `SELECT id, event, line_id, detail, user_name, created_at FROM insights_forecast_changes WHERE ${w.sql} ORDER BY id DESC LIMIT ${n}`, [w.val]);
  return rows;
}

/** Compact forecast for a frozen report pack (13-week summary + 3-way year summary, base scenario). */
async function packForecast(companyId) {
  const out = { asOf: todaySA() };
  try { out.cash13 = await companyCash13(companyId, { scenario: 'base' }); } catch (err) {
    console.error('[insights] pack forecast (13-week):', err.message);
    out.cash13 = { available: false, reason: 'error' };
  }
  try { out.threeWay = await companyThreeWay(companyId, { scenario: 'base' }); } catch (err) {
    console.error('[insights] pack forecast (3-way):', err.message);
    out.threeWay = { available: false, reason: 'error' };
  }
  out.available = !!(out.cash13.available || out.threeWay.available);
  return out;
}

module.exports = {
  ForecastError,
  SCENARIOS, SCENARIO_LABELS, DEFAULT_SCENARIOS, KINDS, RECURRENCES, BASES, BASIS_LABELS,
  loadSettings, loadLines, saveSettings, addLine, updateLine, removeLine, listChanges,
  companyCash13, groupCash13, companyThreeWay, groupThreeWay, packForecast, todaySA, mondayOf,
  _internal: {
    weekBlocks, blockOf, detectPatterns, patternInBlocks, customerReceipts, supplierPayments, occurrences,
    linesInBlocks, build13Week, sum13Week, buildThreeWay, sumThreeWay, scaleAmounts, linesInMonth, validateLine, validateSettings,
    validateScenarios, scenarioParams, lookback, addDays, addMonths, monthEnd, fmt,
  },
};
