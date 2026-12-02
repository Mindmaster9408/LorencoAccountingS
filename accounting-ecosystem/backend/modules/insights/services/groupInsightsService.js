'use strict';

/**
 * ============================================================================
 * Insights Phase 7 — a group's full picture (Ruan 2026-12-02: finish groups)
 * ============================================================================
 * consolidateInsights(group, from, to) = the Phase 4 consolidation PLUS:
 *   * the comparison period's consolidation (for revenue growth + commentary);
 *   * the group's key ratios with ITS OWN targets (parent's financial year);
 *   * the group budget = the SUM of the member companies' own budgets
 *     (Ruan's choice — no extra capture). It is compared with the companies'
 *     own figures BEFORE eliminations (budgets include intercompany sales too),
 *     and only for the companies that have a budget; the rest are named;
 *   * "What changed" commentary for the group (rules; local-AI rewrite).
 * Used by GET /groups/:id/consolidation and by group report packs (frozen).
 * ============================================================================
 */

const { consolidate } = require('./consolidationService');
const { budgetForPeriod, _internal: B } = require('./budgetService');
const gk = require('./groupKpiService');
const { buildGroupCommentary } = require('./commentaryService');
const { _internal: { comparisonPeriod } } = require('./overviewService');

const BUDGET_KEYS = ['operatingIncome', 'grossProfit', 'operatingExpenses', 'netProfit'];

/** Pure: group budget vs the budgeted companies' own actual figures. */
function groupBudgetFrom(members, budgets, plLines) {
  const withBudget = members.filter((m, i) => budgets[i]);
  if (!withBudget.length) return null;
  const sum = {}, actual = {};
  for (const k of BUDGET_KEYS) { sum[k] = 0; actual[k] = 0; }
  members.forEach((m, i) => {
    const b = budgets[i];
    if (!b) return;
    for (const k of BUDGET_KEYS) {
      sum[k] += Number(b.totals[k]) || 0;
      const line = plLines.find(l => l.key === k);
      actual[k] += line ? Number(line.values[m.companyId]) || 0 : 0;
    }
  });
  return {
    companies: members.map((m, i) => ({ companyId: m.companyId, name: m.name, hasBudget: !!budgets[i], coverage: budgets[i] ? budgets[i].coverage : 0 })),
    missing: members.filter((m, i) => !budgets[i]).map(m => m.name),
    coverage: Math.min(...budgets.filter(Boolean).map(b => b.coverage)),
    revenue: B.variance(sum.operatingIncome, actual.operatingIncome, true),
    grossProfit: B.variance(sum.grossProfit, actual.grossProfit, true),
    operatingExpenses: B.variance(sum.operatingExpenses, actual.operatingExpenses, false),
    netProfit: B.variance(sum.netProfit, actual.netProfit, true),
    basis: 'Sum of the companies’ own budgets, compared with their own figures before eliminations (intercompany is in both).',
  };
}

async function groupBudget(group, from, to, cur) {
  const budgets = [];
  for (const m of group.members) {
    try { budgets.push(await budgetForPeriod(m.companyId, from, to, [])); } catch (err) {
      console.error(`[insights] group budget (company ${m.companyId}):`, err.message);
      budgets.push(null);
    }
  }
  return groupBudgetFrom(group.members, budgets, cur.pl.lines);
}

/**
 * @param {object} group loadGroup() result
 * @param {object} opts { enqueue: queue a commentary rewrite (real user views only) }
 */
async function consolidateInsights(group, from, to, { enqueue = false } = {}) {
  const cmp = comparisonPeriod(from, to);
  const cur = await consolidate(group, from, to);
  let prev = null;
  try { prev = await consolidate(group, cmp.from, cmp.to); } catch (err) { console.error('[insights] group comparison:', err.message); }

  const { fyStart } = await gk.groupFy(group, to);
  const [settings, targets] = await Promise.all([gk.loadGroupSettings(group.id), gk.loadGroupTargets(group.id, fyStart)]);
  cur.ratios = gk.groupRatios(cur.kpiInput, prev ? prev.kpiInput.pl : null, targets, new Set(settings.disabled_kpis || []));
  cur.ratiosMeta = { fyStart, fyLabel: require('./kpiService')._internal.fyLabel(fyStart), targets: targets.size };
  cur.comparison = { from: cmp.from, to: cmp.to, label: cmp.label,
    dashboard: prev ? { revenue: prev.dashboard.revenue, grossProfit: prev.dashboard.grossProfit, netProfit: prev.dashboard.netProfit, cash: prev.dashboard.cash, debtors: prev.dashboard.debtors, creditors: prev.dashboard.creditors } : null };

  try { cur.budget = await groupBudget(group, from, to, cur); } catch (err) {
    console.error('[insights] group budget:', err.message);
    cur.budget = null;
  }
  try {
    cur.commentary = await buildGroupCommentary({ group, cur, prev, ratios: cur.ratios, budget: cur.budget, enqueue });
  } catch (err) {
    console.error('[insights] group commentary:', err.message);
    cur.commentary = { available: false, reason: 'error' };
  }
  delete cur.kpiInput;   // inputs only — the page and packs get the ratios
  return cur;
}

module.exports = { consolidateInsights, _internal: { groupBudgetFrom } };
