'use strict';

/**
 * ============================================================================
 * Balance Sheet — the ONE builder for /balance-sheet and /balance-sheet/pdf
 * ============================================================================
 * 2026-12-09 (spec docs/OUDIT_GIDS_LEO_VERSLAE.md, B1–B6). Before this, both
 * routes built the sheet inline and took "current year earnings" as the P&L
 * from a screen date ("Year start (P&L from)", default 1 Jan of LAST year).
 * Any profit before that date that had not been year-end closed fell off the
 * sheet entirely, so it no longer balanced, and the figure called "current
 * year earnings" could span two years.
 *
 * Now:
 *   - Asset / liability / equity accounts: everything posted up to the as-at
 *     date, post-closing view (year-end close journals included).
 *   - Current year earnings = P&L from the start of the financial year that
 *     contains the as-at date (company's financial_year_end) to the as-at date.
 *   - Earlier P&L that was never closed to retained earnings is shown on its
 *     own line ("prior years, not yet closed"), so the sheet ALWAYS balances,
 *     whatever the dates. Closed years net to zero on the P&L accounts (the
 *     close journal moves them to retained earnings), so they never double up.
 *   - Same total as Insights' consolidation ("all P&L to that date").
 *
 * A caller may still pass fromDate (old API): it only moves the split between
 * the two earnings lines, never what is included.
 * ============================================================================
 */

const { fetchAccountBalances, aggregateLines, fetchFyStartMonth } = require('./glReportData');

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const pad = n => String(n).padStart(2, '0');

/** First day of the financial year that contains `date` ('YYYY-MM-DD'). */
function fyStartFor(date, startMonth) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  return `${m >= startMonth ? y : y - 1}-${pad(startMonth)}-01`;
}

function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }

/** income − expense from aggregated lines, for the given P&L accounts. */
function netProfit(plAccounts, agg) {
  let total = 0;
  for (const a of plAccounts) {
    const d = parseFloat(agg[a.id]?.debit || 0);
    const c = parseFloat(agg[a.id]?.credit || 0);
    if (a.type === 'income') total += c - d;
    else if (a.type === 'expense') total -= d - c;
  }
  return total;
}

/**
 * Pure: the sheet from already-fetched data. Exported for unit tests.
 * @param {object} p
 * @param {object[]} p.bsAccounts  asset/liability/equity accounts
 * @param {object}   p.bsAgg       aggregated lines up to the as-at date
 * @param {number}   p.profitToDate        all P&L up to the as-at date (post-closing)
 * @param {number}   p.currentYearEarnings P&L from currentYearFrom to the as-at date
 */
function buildBalanceSheet({ asOfDate, currentYearFrom, bsAccounts, bsAgg, profitToDate, currentYearEarnings }) {
  const assets = [], liabilities = [], equity = [];
  for (const a of bsAccounts) {
    const d = parseFloat(bsAgg[a.id]?.debit || 0);
    const c = parseFloat(bsAgg[a.id]?.credit || 0);
    const entry = { id: a.id, code: a.code, name: a.name, type: a.type, parent_id: a.parent_id,
                    total_debit: d, total_credit: c,
                    balance: a.type === 'asset' ? (d - c) : (c - d) };
    if (a.type === 'asset') assets.push(entry);
    else if (a.type === 'liability') liabilities.push(entry);
    else equity.push(entry);
  }
  const cye = round2(currentYearEarnings);
  const prior = round2(profitToDate - currentYearEarnings);

  const totalAssets = assets.reduce((s, a) => s + a.balance, 0);
  const totalLiabilities = liabilities.reduce((s, a) => s + a.balance, 0);
  const totalEquity = equity.reduce((s, a) => s + a.balance, 0) + cye + prior;

  return {
    asOfDate,
    currentYearFrom,
    fromDate: currentYearFrom,          // old field name, kept for existing callers
    assets, liabilities, equity,
    currentYearEarnings: cye,
    priorYearsUnclosedEarnings: prior,
    totals: { assets: totalAssets, liabilities: totalLiabilities, equity: totalEquity,
              liabilitiesAndEquity: totalLiabilities + totalEquity },
    isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
  };
}

/**
 * Fetch + build. `fromDate` (optional, old API) overrides where the current year starts.
 */
async function getBalanceSheet(companyId, { asOfDate, fromDate } = {}) {
  if (!ISO.test(String(asOfDate || ''))) throw Object.assign(new Error('asOfDate must be YYYY-MM-DD'), { status: 400 });

  let currentYearFrom;
  if (ISO.test(String(fromDate || '')) && fromDate <= asOfDate) currentYearFrom = fromDate;
  else currentYearFrom = fyStartFor(asOfDate, await fetchFyStartMonth(companyId));

  const [bs, plAll, plYear] = await Promise.all([
    fetchAccountBalances(companyId, { asOfDate, types: ['asset', 'liability', 'equity'], includeYearEndClose: true }),
    fetchAccountBalances(companyId, { asOfDate, types: ['income', 'expense'], includeYearEndClose: true }),
    fetchAccountBalances(companyId, { asOfDate, fromDate: currentYearFrom, types: ['income', 'expense'], includeYearEndClose: true }),
  ]);

  return buildBalanceSheet({
    asOfDate, currentYearFrom,
    bsAccounts: bs.accounts, bsAgg: aggregateLines(bs.lines),
    profitToDate: netProfit(plAll.accounts, aggregateLines(plAll.lines)),
    currentYearEarnings: netProfit(plYear.accounts, aggregateLines(plYear.lines)),
  });
}

module.exports = { getBalanceSheet, buildBalanceSheet, fyStartFor, netProfit };
