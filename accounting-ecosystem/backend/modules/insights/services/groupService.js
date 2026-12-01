'use strict';

/**
 * ============================================================================
 * Insights — Group view (consolidated figures across companies). Read-only.
 * ============================================================================
 * For owners of a group of companies (e.g. a client group with several
 * companies). Which companies:
 *   - the user's OWN active memberships (user_company_access) on active
 *     companies — never clients reached only through a practice, so a practice
 *     never "consolidates" its clients;
 *   - each company must pass the same gates as opening Insights there
 *     (middleware/module-check.js): 'insights' in companies.modules_enabled,
 *     user_app_access rows (if any) include 'insights', and the membership's
 *     apps_access (if set) includes 'insights'. Super admins bypass (Rule F1).
 * Per company, each figure is shown only if the user's role IN THAT COMPANY
 * may see it (same permission checks as the single-company dashboard) and the
 * company has the data. Every figure comes from the same code as the
 * single-company sections.
 *
 * Totals are plain sums: intercompany sales/loans are NOT eliminated. The
 * response says so (notes) and the page shows it.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { hasPermission } = require('../../../config/permissions');
const { readRole } = require('./packAccess');
const sales = require('../../pos/services/salesAnalyticsService');
const { companyFinanceSnapshot, hasLedgerData } = require('./overviewService');
const { payrollTotals } = require('./peopleFleetSections');
const hr = require('../../hr/services/summaryService');
const assets = require('../../assets/services/overviewService');

const MAX_COMPANIES = 25;
const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;

function allowed(isSuperAdmin, role, category, action) {
  return !!isSuperAdmin || hasPermission(role, category, action);
}

/** Pure: may this membership open Insights in that company? */
function passesInsightsGates({ isSuperAdmin, company, appRows, membership }) {
  if (isSuperAdmin) return true;
  if (!Array.isArray(company.modules_enabled) || !company.modules_enabled.includes('insights')) return false;
  if (appRows && appRows.length && !appRows.includes('insights')) return false;
  if (Array.isArray(membership.apps_access) && !membership.apps_access.includes('insights')) return false;
  return true;
}

/** Companies this user may consolidate, with their role in each. */
async function groupCandidates(user) {
  const userId = user?.userId;
  if (!userId) return [];
  const { data: memberships, error } = await supabase.from('user_company_access')
    .select('company_id, role, apps_access').eq('user_id', userId).eq('is_active', true);
  if (error) throw error;
  if (!memberships || !memberships.length) return [];

  const ids = [...new Set(memberships.map(m => m.company_id))];
  const [{ data: companies, error: cErr }, { data: appRows, error: aErr }] = await Promise.all([
    supabase.from('companies').select('id, company_name, trading_name, is_active, modules_enabled').in('id', ids),
    supabase.from('user_app_access').select('company_id, app_key').eq('user_id', userId).in('company_id', ids),
  ]);
  if (cErr) throw cErr;
  if (aErr) throw aErr;
  const byId = new Map((companies || []).map(c => [c.id, c]));
  const appsBy = new Map();
  for (const r of appRows || []) {
    if (!appsBy.has(r.company_id)) appsBy.set(r.company_id, []);
    appsBy.get(r.company_id).push(r.app_key);
  }

  const out = [];
  for (const m of memberships) {
    const c = byId.get(m.company_id);
    if (!c || !c.is_active) continue;
    if (!passesInsightsGates({ isSuperAdmin: !!user.isSuperAdmin, company: c, appRows: appsBy.get(c.id), membership: m })) continue;
    out.push({ companyId: c.id, name: c.trading_name || c.company_name || `Company ${c.id}`, role: m.role });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function companyFigures(c, isSuperAdmin, period) {
  const row = { companyId: c.companyId, name: c.name, revenue: null, netProfit: null, cash: null, tillSales: null, payrollCost: null, headcount: null, fleetCost: null };
  const role = readRole(c.role); // owner_viewer reads like a business owner
  const can = (cat, act) => allowed(isSuperAdmin, role, cat, act);

  if (can('GL_REPORTS', 'VIEW') && await hasLedgerData(c.companyId)) {
    const f = await companyFinanceSnapshot(c.companyId, period.from, period.to);
    row.revenue = f.revenue; row.netProfit = f.netProfit; row.cash = f.cash;
  }
  if (can('REPORTS', 'VIEW_FINANCIAL') && await sales.hasSalesData(c.companyId)) {
    row.tillSales = r2((await sales.getTotals(c.companyId, period.from, period.to, {})).sales);
  }
  const payrollOk = can('PAYROLL', 'VIEW');
  if (payrollOk) {
    const p = await payrollTotals(c.companyId, period.from, period.to);
    if (p.totals.finalizedMonths > 0) row.payrollCost = p.totals.costToCompany;
  }
  if (payrollOk || hr.canSeeHr({ role, isSuperAdmin })) {
    const { count, error } = await supabase.from('employees').select('id', { count: 'exact', head: true })
      .eq('company_id', c.companyId).eq('is_active', true);
    if (error) throw error;
    row.headcount = count || 0;
  }
  if (assets.canSeeAssets({ role, isSuperAdmin }) && await assets.hasAssets(c.companyId)) {
    row.fleetCost = (await assets.fleetCosts(c.companyId, period.from, period.to)).total;
  }
  return row;
}

/** Pure: sums each column over the rows that have it (null = not shown for that company). */
function totalsOf(rows) {
  const keys = ['revenue', 'netProfit', 'cash', 'tillSales', 'payrollCost', 'headcount', 'fleetCost'];
  const totals = {};
  for (const k of keys) {
    const vals = rows.map(r => r[k]).filter(v => v != null);
    totals[k] = vals.length ? r2(vals.reduce((s, v) => s + v, 0)) : null;
  }
  return totals;
}

/**
 * @param {object} args { user, from, to, companyIds?: number[] }
 */
async function buildGroup({ user, from, to, companyIds }) {
  const candidates = await groupCandidates(user);
  let chosen = candidates;
  if (Array.isArray(companyIds) && companyIds.length) {
    const want = new Set(companyIds);
    chosen = candidates.filter(c => want.has(c.companyId));   // never more than the user may see
  }
  const truncated = chosen.length > MAX_COMPANIES;
  chosen = chosen.slice(0, MAX_COMPANIES);

  const rows = [];
  // One company at a time: Leo's report queries share a small pg pool.
  for (const c of chosen) rows.push(await companyFigures(c, !!user?.isSuperAdmin, { from, to }));

  return {
    period: { from, to },
    candidates: candidates.map(c => ({ companyId: c.companyId, name: c.name })),
    companies: rows,
    totals: totalsOf(rows),
    truncated,
    notes: [
      'Totals are plain sums of each company: sales, loans and charges between group companies are not eliminated.',
      'A blank cell means the company has no data for it, or your role there may not see it.',
      'Payroll = Paytime finalized payroll months in the period (cost to company = gross + employer UIF + SDL).',
    ],
  };
}

module.exports = { buildGroup, groupCandidates, MAX_COMPANIES, _internal: { passesInsightsGates, totalsOf } };
