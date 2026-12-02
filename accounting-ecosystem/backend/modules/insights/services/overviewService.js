'use strict';

/**
 * ============================================================================
 * Insights — dashboard overview
 * ============================================================================
 * Puts together one owner dashboard from the apps a company actually uses:
 *
 *   finance — Ledger Leo (General Ledger). Read ONLY through Leo's own report
 *             code: glReportData.fetchAccountBalances (same SQL as Leo's P&L,
 *             balance sheet and cash flow) + profitLossService (same
 *             classification and sign convention). Revenue / gross profit /
 *             net profit here therefore always equal Leo's P&L for the same
 *             dates.
 *   people  — Paytime finalized payroll + HR attention (peopleFleetSections.js).
 *   fleet   — Assets running costs + renewals/services due (peopleFleetSections.js).
 *             Phase 3: finance.budget = whole-company budget vs actual
 *             (budgetService.js), null when there is no budget.
 *   kpis    — Phase 3b key ratios with targets (kpiService.js + kpiLibrary.js),
 *             computed only from the sections above that the user may see.
 *   sales   — Checkout Charlie. Read through pos/services/salesAnalyticsService,
 *             which uses Charlie's report definitions (completed sales only,
 *             VAT-inclusive totals, endOfDay date rule).
 *
 * A section is only returned when the company has data for it AND the
 * user's role may see it (finance: GL_REPORTS.VIEW, sales:
 * REPORTS.VIEW_FINANCIAL because it includes margin-tier data). Super admins
 * see everything (CLAUDE.md Rule F1). Nothing is written anywhere — this
 * service is read-only.
 * ============================================================================
 */

const { hasPermission } = require('../../../config/permissions');
const { forReading } = require('./packAccess');
const { fetchAccountBalances, aggregateLines, balanceOf } = require('../../accounting/services/glReportData');
const {
  classifyAccountBalance,
  buildProfitLossTotals,
  aggregateLinesByMonth,
  buildMonthlySeries,
  monthRangeLabels,
} = require('../../accounting/services/profitLossService');
const sales = require('../../pos/services/salesAnalyticsService');
const db = require('../../accounting/config/database');
const { peopleSection, fleetSection } = require('./peopleFleetSections');
const { budgetForPeriod, compareWithActual } = require('./budgetService');
const { buildKpiSection } = require('./kpiService');
const { financeAggregates } = require('./financeData');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TREND_MONTHS = 12;

// ─── Date helpers (pure, UTC-based so the server timezone never shifts a day) ─

function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function toDate(s) { return new Date(`${s}T00:00:00Z`); }
function fmt(d) { return d.toISOString().slice(0, 10); }
function lastDayOfMonth(y, m) { return new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); }

/** Shift a date back by n whole months, clamping to the month's last day. */
function minusMonths(s, n) {
  const d = toDate(s);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - n;
  const target = new Date(Date.UTC(y, m, 1));
  const day = Math.min(d.getUTCDate(), lastDayOfMonth(target.getUTCFullYear(), target.getUTCMonth()));
  return fmt(new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), day)));
}

function minusDays(s, n) {
  const d = toDate(s);
  d.setUTCDate(d.getUTCDate() - n);
  return fmt(d);
}

/**
 * The period the "▲ x% vs …" badges compare against.
 *  - Range starting on the 1st of a month (a month, a quarter, month-to-date):
 *    the same days, N months earlier, where N = number of months the range
 *    touches. "1–11 Nov" compares with "1–11 Oct"; "Feb–Apr" with "Nov–Jan".
 *  - Year-to-date (from 1 January): the same dates last year.
 *  - Any other range: the same number of days immediately before it.
 */
function comparisonPeriod(from, to) {
  const f = toDate(from);
  const t = toDate(to);
  if (f.getUTCDate() === 1) {
    const months = (t.getUTCFullYear() - f.getUTCFullYear()) * 12 + (t.getUTCMonth() - f.getUTCMonth()) + 1;
    // Year-to-date (1 Jan → a date in the same year): compare with the same
    // dates last year — "Jan–Nov this year vs Feb–Dec last year" means nothing.
    if (months > 1 && f.getUTCMonth() === 0 && t.getUTCFullYear() === f.getUTCFullYear()) {
      return { from: minusMonths(from, 12), to: minusMonths(to, 12), label: 'vs same period last year' };
    }
    const prevFrom = minusMonths(from, months);
    // If `to` is a month end, compare with the full earlier month end too.
    const toIsMonthEnd = t.getUTCDate() === lastDayOfMonth(t.getUTCFullYear(), t.getUTCMonth());
    let prevTo = minusMonths(to, months);
    if (toIsMonthEnd) {
      const p = toDate(prevTo);
      prevTo = fmt(new Date(Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), lastDayOfMonth(p.getUTCFullYear(), p.getUTCMonth()))));
    }
    return { from: prevFrom, to: prevTo, label: months === 1 ? 'vs previous month' : `vs previous ${months} months` };
  }
  const days = Math.round((t - f) / 86400000) + 1;
  return { from: minusDays(from, days), to: minusDays(from, 1), label: `vs previous ${days} days` };
}

/** Same dates one year earlier (for the products' year-on-year column). */
function priorYearPeriod(from, to) {
  return { from: minusMonths(from, 12), to: minusMonths(to, 12) };
}

/** First day of the month TREND_MONTHS-1 months before `to`'s month. */
function trendStart(to) {
  const t = toDate(to);
  return fmt(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - (TREND_MONTHS - 1), 1)));
}

/** Percentage change, or null when there is no base to compare with. */
function pctChange(current, previous) {
  const c = parseFloat(current) || 0;
  const p = parseFloat(previous) || 0;
  if (p === 0) return null;
  return Math.round(((c - p) / Math.abs(p)) * 1000) / 10;
}

function kpi(current, previous) {
  return { value: current, previous, changePct: pctChange(current, previous) };
}

function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

/**
 * Runs async tasks with at most `limit` in flight. Insights shares Ledger
 * Leo's pg Pool (max 15 connections); firing ~25 dashboard queries at once
 * starved the pool in testing (2026-11-11) and would make Leo's own reports
 * wait behind one owner opening a dashboard. Results keep the input order.
 */
const MAX_PARALLEL = 3;
async function runLimited(tasks, limit = MAX_PARALLEL) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

// ─── Access ──────────────────────────────────────────────────────────────────

function canSee(user, category, action) {
  if (user?.isSuperAdmin) return true; // Rule F1
  return hasPermission(user?.role, category, action);
}

async function hasLedgerData(companyId) {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM journals WHERE company_id = $1 AND status IN ('posted', 'reversed')) AS has`,
    [companyId]);
  return !!rows[0]?.has;
}

// ─── Finance (Ledger Leo) ────────────────────────────────────────────────────

async function profitAndLoss(companyId, from, to) {
  return (await profitAndLossDetailed(companyId, from, to)).totals;
}

/** Leo P&L totals + the classified account entries (Phase 5 commentary names the accounts that moved). */
async function profitAndLossDetailed(companyId, from, to) {
  const { accounts, lines } = await fetchAccountBalances(companyId, {
    fromDate: from, toDate: to, types: ['income', 'expense'],
  });
  const agg = aggregateLines(lines);
  const entries = accounts.map(a => classifyAccountBalance(a, agg[a.id]));
  const { totals } = buildProfitLossTotals(entries);
  return { totals, entries };
}

/**
 * Cash, debtors and creditors at a date, from the balance-sheet accounts'
 * reporting_group (the same grouping Leo's cash flow uses for bank_cash).
 * Cash is the NET bank position: every bank_cash account debit-minus-credit,
 * so an overdraft (a bank_cash liability with a credit balance) lowers cash.
 */
// Reporting groups that make up current assets / current liabilities (Phase 3b KPIs).
const CURRENT_ASSET_GROUPS = new Set(['debtors', 'inventory', 'prepayments', 'other_current_asset', 'other_current_assets', 'vat_asset']);
const CURRENT_LIABILITY_GROUPS = new Set(['creditors', 'accruals', 'short_term_loans', 'paye_payable', 'tax_payable', 'vat_liability']);

/**
 * Pure: balance-sheet group totals from aggregated debit/credit per account.
 * bank_cash is netted per account: a positive balance is a current asset, an
 * overdraft (credit balance) a current liability — but cash itself stays the
 * NET bank position, as on the dashboard card.
 */
function balanceGroups(accounts, agg) {
  let cash = 0, debtors = 0, creditors = 0, inventory = 0, currentAssets = 0, currentLiabilities = 0;
  for (const a of accounts) {
    const g = a.reporting_group;
    if (g === 'bank_cash') {
      const b = parseFloat(agg[a.id]?.debit || 0) - parseFloat(agg[a.id]?.credit || 0);
      cash += b;
      if (b >= 0) currentAssets += b; else currentLiabilities += -b;
      continue;
    }
    const b = balanceOf(agg, a);
    if (g === 'debtors') debtors += b;
    if (g === 'creditors') creditors += b;
    if (g === 'inventory') inventory += b;
    if (CURRENT_ASSET_GROUPS.has(g)) currentAssets += b;
    if (CURRENT_LIABILITY_GROUPS.has(g)) currentLiabilities += b;
  }
  return {
    cash: round2(cash), debtors: round2(debtors), creditors: round2(creditors), inventory: round2(inventory),
    currentAssets: round2(currentAssets), currentLiabilities: round2(currentLiabilities),
  };
}

/** Pure: group totals at the end of each month (cumulative lines up to the month end). */
function balanceSeries(accounts, lines, monthKeys) {
  const byMonth = aggregateLinesByMonth(lines);
  const months = Object.keys(byMonth).sort();
  const running = {};
  const out = new Map();
  let mi = 0;
  for (const key of monthKeys) {
    while (mi < months.length && months[mi] <= key) {
      for (const [acc, v] of Object.entries(byMonth[months[mi]])) {
        if (!running[acc]) running[acc] = { debit: 0, credit: 0 };
        running[acc].debit += v.debit;
        running[acc].credit += v.credit;
      }
      mi++;
    }
    out.set(key, balanceGroups(accounts, running));
  }
  return out;
}

/**
 * Pure (Phase 6): month-end group totals from an opening aggregation (all lines
 * before the first month) + per-month aggregations — equal to balanceSeries()
 * over every line, without fetching every line.
 */
function balanceSeriesFromMonths(accounts, beforeAgg, monthsAgg, monthKeys) {
  const running = {};
  for (const [acc, v] of Object.entries(beforeAgg || {})) running[acc] = { debit: v.debit, credit: v.credit };
  const out = new Map();
  for (const key of monthKeys) {
    for (const [acc, v] of Object.entries((monthsAgg || {})[key] || {})) {
      if (!running[acc]) running[acc] = { debit: 0, credit: 0 };
      running[acc].debit += v.debit;
      running[acc].credit += v.credit;
    }
    out.set(key, balanceGroups(accounts, running));
  }
  return out;
}

/**
 * Pure (Phase 6): everything the finance section needs from financeAggregates()
 * — through Leo's own classification (classifyAccountBalance / buildProfitLossTotals /
 * balanceGroups), exactly as the old five fetchAccountBalances calls produced it.
 */
function financeFromAggregates(fa, monthKeys) {
  const plAccounts = fa.accounts.filter(a => a.type === 'income' || a.type === 'expense');
  const bsAccounts = fa.accounts.filter(a => a.type === 'asset' || a.type === 'liability');
  const pl = agg => {
    const entries = plAccounts.map(a => classifyAccountBalance(a, agg[a.id]));
    return { totals: buildProfitLossTotals(entries).totals, entries };
  };
  const balNow = balanceGroups(bsAccounts, fa.balNow);
  balNow.series = balanceSeriesFromMonths(bsAccounts, fa.before, fa.months, monthKeys);
  return {
    curD: pl(fa.cur), prevD: pl(fa.prev), balNow, balPrev: balanceGroups(bsAccounts, fa.balPrev),
    plAccounts, linesByMonth: fa.months,
  };
}

async function balancesAt(companyId, asOfDate, seriesMonths = null) {
  if (!seriesMonths) {
    // Phase 7 (speed): one summed query — same journal rules as fetchAccountBalances (financeData.js)
    const { accountSums } = require('./financeData');
    const r = await accountSums(companyId, { upto: { to: asOfDate } });
    return balanceGroups(r.accounts.filter(x => x.type === 'asset' || x.type === 'liability'), r.sums.upto);
  }
  const { accounts, lines } = await fetchAccountBalances(companyId, {
    asOfDate, types: ['asset', 'liability'],
  });
  const groups = balanceGroups(accounts, aggregateLines(lines));
  if (seriesMonths) groups.series = balanceSeries(accounts, lines, seriesMonths);
  return groups;
}

/** Pure: Leo P&L totals per month from month-grouped lines. */
function monthlyTotals(accounts, linesByMonth, monthKeys) {
  return monthKeys.map(month => {
    const agg = linesByMonth[month] || {};
    return { month, pl: buildProfitLossTotals(accounts.map(a => classifyAccountBalance(a, agg[a.id]))).totals };
  });
}

async function financeSection(companyId, period, compare, trendFrom, sink = null) {
  const monthKeys = monthRangeLabels(trendFrom, period.to);
  // Phase 6 (speed): 3 requests in parallel (account list + 2 summed queries) instead of
  // five fetchAccountBalances calls that each pulled every journal line.
  const fa = await financeAggregates(companyId, { from: period.from, to: period.to, cfrom: compare.from, cto: compare.to, trendFrom });
  const { curD, prevD, balNow, balPrev, plAccounts, linesByMonth } = financeFromAggregates(fa, monthKeys);
  const trendData = { accounts: plAccounts };

  const cur = curD.totals, prev = prevD.totals;
  const margin = t => (t.operatingIncome ? Math.round((t.grossProfit / t.operatingIncome) * 1000) / 10 : null);
  const trend = buildMonthlySeries(trendData.accounts, linesByMonth, monthKeys);

  // Raw figures for the Phase 3b KPI section (never sent to the browser as such)
  if (sink) {
    sink.pl = cur;
    sink.prevPl = prev;
    sink.bal = { ...balNow, series: undefined };
    sink.balPrev = balPrev;
    // account-level P&L for the Phase 5 commentary (never sent to the browser as such)
    sink.entries = { cur: curD.entries, prev: prevD.entries };
    sink.monthly = monthlyTotals(trendData.accounts, linesByMonth, monthKeys)
      .map(m => ({ ...m, bal: balNow.series ? balNow.series.get(m.month) : null }));
  }

  // Phase 3: whole-company budget vs actual (null when no budget touches the period).
  // A budget problem must never take the finance figures down.
  let budget = null;
  try {
    budget = compareWithActual(await budgetForPeriod(companyId, period.from, period.to, monthKeys), cur);
  } catch (err) {
    console.error('[insights] budget vs actual:', err.message);
  }

  return {
    available: true,
    source: 'Ledger Leo — posted General Ledger, excl. VAT',
    kpis: {
      revenue:        kpi(round2(cur.operatingIncome), round2(prev.operatingIncome)),
      grossProfit:    kpi(round2(cur.grossProfit), round2(prev.grossProfit)),
      grossMarginPct: { value: margin(cur), previous: margin(prev),
                        changePts: margin(cur) != null && margin(prev) != null
                          ? Math.round((margin(cur) - margin(prev)) * 10) / 10 : null },
      netProfit:      kpi(round2(cur.netProfit), round2(prev.netProfit)),
      operatingExpenses: kpi(round2(cur.operatingExpenses), round2(prev.operatingExpenses)),
      cash:           kpi(balNow.cash, balPrev.cash),
      debtors:        kpi(balNow.debtors, balPrev.debtors),
      creditors:      kpi(balNow.creditors, balPrev.creditors),
    },
    trend: { months: monthKeys, labels: trend.labels, datasets: trend.datasets },
    budget,
  };
}

// ─── Sales (Checkout Charlie) ────────────────────────────────────────────────

async function salesSection(companyId, period, compare, trendFrom, filters) {
  const py = priorYearPeriod(period.from, period.to);
  const [cur, prev, monthly, byCategory, byStore, top, payments, returns, recent, options] = await runLimited([
    () => sales.getTotals(companyId, period.from, period.to, filters),
    () => sales.getTotals(companyId, compare.from, compare.to, filters),
    () => sales.getMonthly(companyId, trendFrom, period.to, filters),
    () => sales.getByCategory(companyId, period.from, period.to, filters),
    () => sales.getByStore(companyId, period.from, period.to, filters),
    () => sales.getTopProducts(companyId, period.from, period.to, filters, 5),
    () => sales.getPaymentMethods(companyId, period.from, period.to, filters),
    () => sales.getReturns(companyId, period.from, period.to),
    () => sales.getRecentSales(companyId, period.from, period.to, filters, 15),
    () => sales.getFilterOptions(companyId),
  ]);
  const pyRevenue = await sales.getProductRevenue(companyId, py.from, py.to, filters, top.map(p => p.productId));

  const monthKeys = monthRangeLabels(trendFrom, period.to);
  return {
    available: true,
    source: 'Checkout Charlie — completed till sales, incl. VAT',
    kpis: {
      sales:         kpi(cur.sales, prev.sales),
      orders:        kpi(cur.orders, prev.orders),
      avgOrderValue: kpi(cur.avgOrderValue, prev.avgOrderValue),
    },
    returns,
    trend: {
      months: monthKeys,
      sales: monthKeys.map(m => monthly[m]?.sales || 0),
      orders: monthKeys.map(m => monthly[m]?.orders || 0),
    },
    byCategory,
    byStore,
    paymentMethods: payments,
    topProducts: top.map(p => ({
      ...p,
      priorYearRevenue: pyRevenue[p.productId] ?? 0,
      yoyPct: pctChange(p.revenue, pyRevenue[p.productId] ?? 0),
    })),
    recentSales: recent,
    filterOptions: options,
    priorYearPeriod: py,
  };
}

// ─── Public ──────────────────────────────────────────────────────────────────

/**
 * @param {object} args
 * @param {number} args.companyId
 * @param {object} args.user      req.user (role, isSuperAdmin)
 * @param {string} args.from      'YYYY-MM-DD'
 * @param {string} args.to        'YYYY-MM-DD'
 * @param {object} args.filters   { store, category, paymentMethod } — sales slicers
 */
async function buildOverview({ companyId, user: rawUser, from, to, filters = {} }) {
  // owner_viewer reads like a business owner (minus HR disciplinary) — read-only views only
  const user = forReading(rawUser);
  const period = { from, to };
  const compare = comparisonPeriod(from, to);
  const trendFrom = trendStart(to);

  const financeAllowed = canSee(user, 'GL_REPORTS', 'VIEW');
  const financeRaw = {};
  const salesAllowed = canSee(user, 'REPORTS', 'VIEW_FINANCIAL');
  const [ledger, till] = await Promise.all([
    financeAllowed ? hasLedgerData(companyId) : false,
    salesAllowed ? sales.hasSalesData(companyId) : false,
  ]);

  // Phase 6 (speed): the four sections run side by side. Connections stay bounded:
  // finance 2 pg + 1 REST, sales ≤ MAX_PARALLEL pg, people/fleet REST — well inside the pool of 15.
  const financeP = !financeAllowed ? { available: false, reason: 'no_permission' }
    : !ledger ? { available: false, reason: 'no_data' }
    : financeSection(companyId, period, compare, trendFrom, financeRaw);
  const salesP = !salesAllowed ? { available: false, reason: 'no_permission' }
    : !till ? { available: false, reason: 'no_data' }
    : salesSection(companyId, period, compare, trendFrom, filters);

  // People (Paytime + HR) and Fleet (Assets) — each checks its own permission and data.
  // A failure in one of these must never take the finance/sales dashboard down.
  const safe = async (name, fn) => {
    try { return await fn(); } catch (err) {
      console.error('[insights] ' + name + ' section:', err.message);
      return { available: false, reason: 'error' };
    }
  };
  const [finance, salesData, people, fleet] = await Promise.all([
    financeP, salesP,
    safe('people', () => peopleSection({ companyId, user, period, compare, trendFrom })),
    safe('fleet', () => fleetSection({ companyId, user, period, compare, trendFrom })),
  ]);
  // Phase 3b: key ratios from the sections above (only those this user may see)
  const kpis = await safe('kpis', () => buildKpiSection({
    companyId, period, compare, finance, raw: financeRaw.pl ? financeRaw : null, people, fleet, sales: salesData,
  }));
  // Phase 5: plain-language commentary from the figures above (rules; local-AI rewrite only for a real user's view)
  const commentary = await safe('commentary', () => require('./commentaryService').buildCommentary({
    companyId, finance, raw: financeRaw.pl ? financeRaw : null, kpis, period, comparison: compare,
    enqueue: !!(rawUser && rawUser.userId),
  }));

  return {
    period,
    comparison: compare,
    generatedAt: new Date().toISOString(),
    finance,
    sales: salesData,
    people,
    fleet,
    kpis,
    commentary,
  };
}

/**
 * Headline Leo figures for one company and period (used by the group view):
 * same P&L and balance code as the single-company dashboard.
 */
async function companyFinanceSnapshot(companyId, from, to) {
  const [pl, bal] = await runLimited([
    () => profitAndLoss(companyId, from, to),
    () => balancesAt(companyId, to),
  ], 1);
  return {
    revenue: round2(pl.operatingIncome),
    grossProfit: round2(pl.grossProfit),
    netProfit: round2(pl.netProfit),
    cash: bal.cash, debtors: bal.debtors, creditors: bal.creditors,
  };
}

module.exports = {
  buildOverview,
  companyFinanceSnapshot,
  balancesAt,
  hasLedgerData,
  canSee,
  // exported for unit tests
  _internal: { runLimited, isValidDate, comparisonPeriod, priorYearPeriod, trendStart, pctChange, minusMonths, balanceGroups, balanceSeries, monthlyTotals, balanceSeriesFromMonths, financeFromAggregates },
};
