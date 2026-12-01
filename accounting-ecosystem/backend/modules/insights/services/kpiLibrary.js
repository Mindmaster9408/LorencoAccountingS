'use strict';

/**
 * ============================================================================
 * Insights Phase 3b — the standard KPI library (Ruan 2026-12-01: FIXED library,
 * general + retail packs; hotel waits for the PMS)
 * ============================================================================
 * Pure functions only: every KPI is computed from figures the dashboard
 * already has (Leo P&L + balances, Paytime payroll, Assets running costs,
 * Charlie till sales). No KPI does its own SQL, so a KPI can never disagree
 * with the card it is derived from.
 *
 * input (one period):
 *   days           calendar days in the period (inclusive)
 *   pl             Leo P&L totals (profitLossService.buildProfitLossTotals)
 *   prevPl         same for the comparison period (or null)
 *   bal            balances at period end: { cash, debtors, creditors, inventory,
 *                  currentAssets, currentLiabilities }
 *   payroll        { cost, complete } — Paytime cost to company, FINALIZED only
 *   headcount      active employees (Paytime)
 *   fleetCost      Assets running costs (fuel + services + renewals)
 *   retail         { sales, orders, items, tradingDays, returns } (Charlie, incl. VAT)
 *
 * Each KPI: key, label, pack, source (dashboard section it needs), unit,
 * direction ('higher' | 'lower' is better), how (shown to the user), compute().
 * compute() returns a number, or null when it cannot be calculated honestly.
 * ============================================================================
 */

const AVG_MONTH_DAYS = 365.25 / 12;

function r(n, dp = 1) {
  if (n == null || !Number.isFinite(n)) return null;
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
function div(a, b) {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return a / b;
}
const revenue = i => (i.pl ? i.pl.operatingIncome : null);
const hasRevenue = i => i.pl && i.pl.operatingIncome > 0;

const KPIS = [
  // ── General pack — Ledger Leo ─────────────────────────────────────────────
  { key: 'gross_margin_pct', label: 'Gross margin', pack: 'general', source: 'finance', unit: 'pct', direction: 'higher',
    how: 'Gross profit ÷ revenue × 100 (Ledger Leo P&L).',
    compute: i => (hasRevenue(i) ? r(div(i.pl.grossProfit, i.pl.operatingIncome) * 100) : null) },
  { key: 'net_margin_pct', label: 'Net profit margin', pack: 'general', source: 'finance', unit: 'pct', direction: 'higher',
    how: 'Net profit ÷ revenue × 100 (Ledger Leo P&L).',
    compute: i => (hasRevenue(i) ? r(div(i.pl.netProfit, i.pl.operatingIncome) * 100) : null) },
  { key: 'opex_ratio_pct', label: 'Operating expenses % of revenue', pack: 'general', source: 'finance', unit: 'pct', direction: 'lower',
    how: 'Operating expenses ÷ revenue × 100 (excl. cost of sales, depreciation and finance costs).',
    compute: i => (hasRevenue(i) ? r(div(i.pl.operatingExpenses, i.pl.operatingIncome) * 100) : null) },
  { key: 'revenue_growth_pct', label: 'Revenue growth', pack: 'general', source: 'finance', unit: 'pct', direction: 'higher',
    how: 'Revenue compared with the comparison period shown at the top of the dashboard.',
    compute: i => (i.prevPl && i.prevPl.operatingIncome ? r(div(i.pl.operatingIncome - i.prevPl.operatingIncome, Math.abs(i.prevPl.operatingIncome)) * 100) : null) },
  { key: 'debtor_days', label: 'Debtor days', pack: 'general', source: 'finance', unit: 'days', direction: 'lower',
    how: 'Debtors at period end ÷ revenue for the period × days in the period. How long customers take to pay. (Debtors include VAT, revenue excludes it, so this reads slightly high.)',
    compute: i => (hasRevenue(i) && i.bal ? r(div(i.bal.debtors, i.pl.operatingIncome) * i.days, 0) : null) },
  { key: 'creditor_days', label: 'Creditor days', pack: 'general', source: 'finance', unit: 'days', direction: 'lower',
    how: 'Creditors at period end ÷ (cost of sales + operating expenses) × days in the period. How long you take to pay suppliers.',
    compute: i => {
      if (!i.pl || !i.bal) return null;
      const spend = (i.pl.costOfSales || 0) + (i.pl.operatingExpenses || 0);
      return spend > 0 ? r(div(i.bal.creditors, spend) * i.days, 0) : null;
    } },
  { key: 'stock_days', label: 'Stock days', pack: 'general', source: 'finance', unit: 'days', direction: 'lower',
    how: 'Inventory balance at period end ÷ cost of sales × days in the period (Ledger Leo inventory accounts).',
    compute: i => (i.pl && i.bal && i.bal.inventory > 0 && i.pl.costOfSales > 0 ? r(div(i.bal.inventory, i.pl.costOfSales) * i.days, 0) : null) },
  { key: 'current_ratio', label: 'Current ratio', pack: 'general', source: 'finance', unit: 'ratio', direction: 'higher',
    how: 'Current assets ÷ current liabilities at period end. Above 1 = short-term assets cover short-term debts. Uses the accounts\' reporting groups in Ledger Leo.',
    compute: i => (i.bal && i.bal.currentLiabilities > 0 ? r(div(i.bal.currentAssets, i.bal.currentLiabilities), 2) : null) },
  { key: 'quick_ratio', label: 'Quick ratio', pack: 'general', source: 'finance', unit: 'ratio', direction: 'higher',
    how: '(Current assets − inventory) ÷ current liabilities at period end.',
    compute: i => (i.bal && i.bal.currentLiabilities > 0 ? r(div(i.bal.currentAssets - (i.bal.inventory || 0), i.bal.currentLiabilities), 2) : null) },
  { key: 'cash_runway_months', label: 'Cash runway', pack: 'general', source: 'finance', unit: 'months', direction: 'higher',
    how: 'Cash in bank ÷ average monthly costs (cost of sales + operating expenses + finance costs; depreciation excluded). How many months the cash would last with no income.',
    compute: i => {
      if (!i.pl || !i.bal) return null;
      const costs = (i.pl.costOfSales || 0) + (i.pl.operatingExpenses || 0) + (i.pl.financeCosts || 0);
      const perMonth = costs / (i.days / AVG_MONTH_DAYS);
      if (!(perMonth > 0)) return null;
      return r(Math.max(0, i.bal.cash) / perMonth);
    } },
  { key: 'interest_cover', label: 'Interest cover', pack: 'general', source: 'finance', unit: 'times', direction: 'higher',
    how: 'Operating profit ÷ finance costs. How many times profit covers interest.',
    compute: i => (i.pl && i.pl.financeCosts > 0 ? r(div(i.pl.operatingProfit, i.pl.financeCosts)) : null) },

  // ── General pack — Paytime + Assets (need Leo revenue too) ───────────────
  { key: 'payroll_pct_revenue', label: 'Payroll cost % of revenue', pack: 'general', source: 'people', needs: ['finance'], unit: 'pct', direction: 'lower',
    how: 'Paytime cost to company (finalized payroll only) ÷ Ledger Leo revenue × 100. Not shown while a payroll month in the period is not finalized.',
    compute: i => (hasRevenue(i) && i.payroll && i.payroll.complete ? r(div(i.payroll.cost, i.pl.operatingIncome) * 100) : null) },
  { key: 'revenue_per_employee', label: 'Revenue per employee', pack: 'general', source: 'people', needs: ['finance'], unit: 'money', direction: 'higher',
    how: 'Ledger Leo revenue ÷ active employees in Paytime.',
    compute: i => (i.pl && i.headcount > 0 ? r(div(i.pl.operatingIncome, i.headcount), 0) : null) },
  { key: 'fleet_cost_pct_revenue', label: 'Fleet running costs % of revenue', pack: 'general', source: 'fleet', needs: ['finance'], unit: 'pct', direction: 'lower',
    how: 'Assets running costs (fuel, services, renewals) ÷ Ledger Leo revenue × 100.',
    compute: i => (hasRevenue(i) && i.fleetCost != null ? r(div(i.fleetCost, i.pl.operatingIncome) * 100) : null) },

  // ── Retail pack — Checkout Charlie (+ Leo for stock turn) ─────────────────
  { key: 'avg_basket', label: 'Average basket', pack: 'retail', source: 'sales', unit: 'money', direction: 'higher',
    how: 'Till sales (incl. VAT) ÷ number of sales, all stores.',
    compute: i => (i.retail && i.retail.orders > 0 ? r(div(i.retail.sales, i.retail.orders), 2) : null) },
  { key: 'items_per_sale', label: 'Items per sale', pack: 'retail', source: 'sales', unit: 'count', direction: 'higher',
    how: 'Items sold ÷ number of sales (Checkout Charlie).',
    compute: i => (i.retail && i.retail.orders > 0 && i.retail.items != null ? r(div(i.retail.items, i.retail.orders), 2) : null) },
  { key: 'daily_till_sales', label: 'Till sales per trading day', pack: 'retail', source: 'sales', unit: 'money', direction: 'higher',
    how: 'Till sales (incl. VAT) ÷ days on which there was at least one sale.',
    compute: i => (i.retail && i.retail.tradingDays > 0 ? r(div(i.retail.sales, i.retail.tradingDays), 0) : null) },
  { key: 'returns_pct', label: 'Returns % of till sales', pack: 'retail', source: 'sales', unit: 'pct', direction: 'lower',
    how: 'Refunds processed ÷ till sales × 100 (Checkout Charlie).',
    compute: i => (i.retail && i.retail.sales > 0 && i.retail.returns != null ? r(div(i.retail.returns, i.retail.sales) * 100) : null) },
  { key: 'stock_turn', label: 'Stock turn (per year)', pack: 'retail', source: 'finance', needs: ['sales'], unit: 'times', direction: 'higher',
    how: 'Cost of sales, annualised, ÷ inventory at period end (Ledger Leo). How many times a year the stock is sold through.',
    compute: i => (i.pl && i.bal && i.bal.inventory > 0 && i.pl.costOfSales > 0 ? r(div(i.pl.costOfSales * (365 / i.days), i.bal.inventory)) : null) },
];

const BY_KEY = new Map(KPIS.map(k => [k.key, k]));
const PACKS = { general: 'General', retail: 'Retail' };
const UNITS = ['pct', 'days', 'ratio', 'months', 'times', 'money', 'count'];

/**
 * green / amber / red against a target (+ optional warning level), or 'none'
 * when no target, or 'na' when there is no value.
 *   higher is better: value ≥ target → green; ≥ warning → amber; else red
 *   lower is better:  value ≤ target → green; ≤ warning → amber; else red
 */
function statusOf(def, value, target, warning) {
  if (value == null) return 'na';
  if (target == null) return 'none';
  const t = Number(target), w = warning == null ? null : Number(warning);
  if (def.direction === 'higher') {
    if (value >= t) return 'green';
    if (w != null && value >= w) return 'amber';
    return 'red';
  }
  if (value <= t) return 'green';
  if (w != null && value <= w) return 'amber';
  return 'red';
}

/** Checks a target/warning pair for one KPI. Returns an error message or null. */
function validateTarget(def, target, warning) {
  if (!def) return 'Unknown KPI';
  if (target == null || !Number.isFinite(Number(target))) return 'The target must be a number';
  if (Math.abs(Number(target)) >= 1e12) return 'The target is too large';
  if (warning == null) return null;
  if (!Number.isFinite(Number(warning)) || Math.abs(Number(warning)) >= 1e12) return 'The warning level must be a number';
  if (def.direction === 'higher' && Number(warning) > Number(target)) return `${def.label}: higher is better, so the warning level must be at or below the target`;
  if (def.direction === 'lower' && Number(warning) < Number(target)) return `${def.label}: lower is better, so the warning level must be at or above the target`;
  return null;
}

/**
 * Computes every KPI whose source section(s) the viewer has.
 * @param {object} input       see header
 * @param {object} available   { finance, sales, people, fleet } booleans
 * @param {Set}    disabled    KPI keys switched off for the company
 */
function computeAll(input, available, disabled = new Set()) {
  const out = [];
  for (const def of KPIS) {
    if (disabled.has(def.key)) continue;
    if (!available[def.source]) continue;
    if ((def.needs || []).some(s => !available[s])) continue;
    let value = null;
    try { value = def.compute(input); } catch (e) { value = null; }
    out.push({ def, value });
  }
  return out;
}

module.exports = { KPIS, BY_KEY, PACKS, UNITS, statusOf, validateTarget, computeAll, _internal: { r, div, revenue } };
