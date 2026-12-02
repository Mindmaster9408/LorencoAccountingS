'use strict';

/**
 * ============================================================================
 * Insights — People (Paytime + HR) and Fleet (Assets) sections. Read-only.
 * ============================================================================
 * people.payroll — Paytime FINALIZED payroll only (payroll_snapshots
 *   is_locked = true; reversed and draft runs are never locked). Definitions
 *   are exactly those of Paytime's own 12-month analysis
 *   (modules/payroll/routes/reports.js /annual-analysis):
 *     - latest locked snapshot per employee + period_key
 *     - gross = calculation_output.gross, net = calculation_output.net
 *     - cost to company = gross + uif_employer + sdl
 *   That route is a stability-locked Paytime file, so its loop is mirrored
 *   here instead of being extracted (follow-up: extract a shared read-only
 *   helper under the Paytime regression gate). Parity with the Paytime report
 *   is checked on real data — see SESSION_HANDOFF_2026-12-01-insights-metrics.md.
 *   Payroll months are calendar months: a period counts the payroll months
 *   whose YYYY-MM falls inside it.
 * people.hr      — HR app's own attention summary (modules/hr/services/summaryService).
 * fleet          — Assets app's own overview + running costs
 *                  (modules/assets/services/overviewService).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { fetchAllRows } = require('../../payroll/services/fetchAllRows');
const { hasPermission } = require('../../../config/permissions');
const hr = require('../../hr/services/summaryService');
const assets = require('../../assets/services/overviewService');
const { todaySA } = require('../../../shared/utils/expiry');

const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;

function canSeePayroll(user) {
  return !!user?.isSuperAdmin || hasPermission(user?.role, 'PAYROLL', 'VIEW');
}

function pctChange(current, previous) {
  if (!previous) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}
function kpi(value, previous) { return { value, previous, changePct: pctChange(value, previous) }; }

/** 'YYYY-MM' keys from the month of `from` to the month of `to`. */
function monthKeys(from, to) {
  const out = [];
  let [y, m] = from.slice(0, 7).split('-').map(Number);
  const [ey, em] = to.slice(0, 7).split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
function nextMonth(key) {
  let [y, m] = key.split('-').map(Number);
  m++; if (m > 12) { m = 1; y++; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

/**
 * Pure: totals per month from locked snapshots (Paytime's annual-analysis rules).
 * @returns {Map<'YYYY-MM', { gross, net, paye, uif, uifEmployer, sdl, costToCompany, employees }>}
 */
function summarisePayroll(snapshots) {
  const latest = new Map();
  for (const s of snapshots || []) {
    const key = `${s.employee_id}_${s.period_key}`;
    const cur = latest.get(key);
    if (!cur || s.created_at > cur.created_at) latest.set(key, s);
  }
  const months = new Map();
  for (const s of latest.values()) {
    const month = String(s.period_key).slice(0, 7);
    const o = s.calculation_output || {};
    if (!months.has(month)) months.set(month, { gross: 0, net: 0, paye: 0, uif: 0, uifEmployer: 0, sdl: 0, costToCompany: 0, employees: new Set() });
    const t = months.get(month);
    t.gross += Number(o.gross || 0);
    t.net += Number(o.net || 0);
    t.paye += Number(o.paye || 0);
    t.uif += Number(o.uif || 0);
    t.uifEmployer += Number(o.uif_employer || 0);
    t.sdl += Number(o.sdl || 0);
    t.costToCompany += Number(o.gross || 0) + Number(o.uif_employer || 0) + Number(o.sdl || 0);
    t.employees.add(s.employee_id);
  }
  for (const t of months.values()) {
    for (const k of ['gross', 'net', 'paye', 'uif', 'uifEmployer', 'sdl', 'costToCompany']) t[k] = r2(t[k]);
    t.employees = t.employees.size;
  }
  return months;
}

function sumMonths(months, keys) {
  const tot = { gross: 0, net: 0, paye: 0, uif: 0, uifEmployer: 0, sdl: 0, costToCompany: 0, finalizedMonths: 0 };
  for (const k of keys) {
    const t = months.get(k);
    if (!t) continue;
    tot.finalizedMonths++;
    for (const f of ['gross', 'net', 'paye', 'uif', 'uifEmployer', 'sdl', 'costToCompany']) tot[f] += t[f];
  }
  for (const f of ['gross', 'net', 'paye', 'uif', 'uifEmployer', 'sdl', 'costToCompany']) tot[f] = r2(tot[f]);
  return tot;
}

// Phase 6 (speed): only the six figures summarisePayroll() reads, not the whole
// calculation_output JSON of every payslip (PostgREST JSON paths keep the values as stored).
const SNAPSHOT_FIELDS = 'employee_id, period_key, created_at, ' +
  'gross:calculation_output->gross, net:calculation_output->net, paye:calculation_output->paye, ' +
  'uif:calculation_output->uif, uif_employer:calculation_output->uif_employer, sdl:calculation_output->sdl';

/** Pure: slim rows back into the { calculation_output } shape summarisePayroll() expects. */
function fromSlim(rows) {
  return (rows || []).map(r => ({
    employee_id: r.employee_id, period_key: r.period_key, created_at: r.created_at,
    calculation_output: { gross: r.gross, net: r.net, paye: r.paye, uif: r.uif, uif_employer: r.uif_employer, sdl: r.sdl },
  }));
}

/** Locked snapshots whose period_key month is between fromMonth and toMonth. */
async function lockedSnapshots(companyId, fromMonth, toMonth) {
  const { data, error } = await fetchAllRows(() => supabase
    .from('payroll_snapshots')
    .select(SNAPSHOT_FIELDS)
    .eq('company_id', companyId)
    .eq('is_locked', true)
    .gte('period_key', fromMonth)
    .lt('period_key', nextMonth(toMonth)));
  if (error) throw new Error(error.message);
  return fromSlim(data);
}

async function payrollTotals(companyId, from, to) {
  const keys = monthKeys(from, to);
  const months = summarisePayroll(await lockedSnapshots(companyId, keys[0], keys[keys.length - 1]));
  return { keys, months, totals: sumMonths(months, keys) };
}

async function employeesOf(companyId) {
  const { data, error } = await fetchAllRows(() => supabase.from('employees')
    .select('id, is_active, hire_date, termination_date').eq('company_id', companyId));
  if (error) throw new Error(error.message);
  return data || [];
}

/**
 * @returns section object, or { available:false, reason }
 */
async function peopleSection({ companyId, user, period, compare, trendFrom }) {
  const payrollAllowed = canSeePayroll(user);
  const hrAllowed = hr.canSeeHr(user);
  if (!payrollAllowed && !hrAllowed) return { available: false, reason: 'no_permission' };

  // Phase 6 (speed): employees and the payslip read start together (both are paged REST reads).
  const earliest = [period.from, compare.from, trendFrom].sort()[0];
  const snapsP = payrollAllowed ? lockedSnapshots(companyId, earliest.slice(0, 7), period.to.slice(0, 7)) : null;
  if (snapsP) snapsP.catch(() => {});   // handled below; never an unhandled rejection when there are no employees
  const emps = await employeesOf(companyId);
  if (!emps.length) return { available: false, reason: 'no_data' };

  const between = (d, p) => d && d >= p.from && d <= p.to;
  const out = {
    available: true,
    source: 'Paytime — employees and FINALIZED payroll only',
    headcount: emps.filter(e => e.is_active).length,
    starters: kpi(emps.filter(e => between(e.hire_date, period)).length, emps.filter(e => between(e.hire_date, compare)).length),
    leavers: kpi(emps.filter(e => between(e.termination_date, period)).length, emps.filter(e => between(e.termination_date, compare)).length),
    payroll: null,
    hr: null,
  };

  if (payrollAllowed) {
    // Current + comparison + 12-month trend in ONE snapshot read.
    const months = summarisePayroll(await snapsP);
    const curKeys = monthKeys(period.from, period.to);
    const cmpKeys = monthKeys(compare.from, compare.to);
    const cur = sumMonths(months, curKeys);
    const prev = sumMonths(months, cmpKeys);
    const trendKeys = monthKeys(trendFrom, period.to);
    out.payroll = {
      months: curKeys,
      finalizedMonths: cur.finalizedMonths,
      costToCompany: kpi(cur.costToCompany, prev.costToCompany),
      gross: kpi(cur.gross, prev.gross),
      net: kpi(cur.net, prev.net),
      paye: kpi(cur.paye, prev.paye),
      employerContributions: kpi(r2(cur.uifEmployer + cur.sdl), r2(prev.uifEmployer + prev.sdl)),
      trend: {
        months: trendKeys,
        costToCompany: trendKeys.map(k => (months.get(k) ? months.get(k).costToCompany : 0)),
        employeesPaid: trendKeys.map(k => (months.get(k) ? months.get(k).employees : 0)),
      },
    };
  }

  if (hrAllowed) {
    const att = await hr.buildHrAttention(companyId, { includeDisciplinary: hr.canSeeDisciplinary(user) && !user?.ownerViewer, windowDays: 60 });
    out.hr = { counts: att.counts, items: att.items.slice(0, 8) };
  }
  return out;
}

async function fleetSection({ companyId, user, period, compare, trendFrom }) {
  if (!assets.canSeeAssets(user)) return { available: false, reason: 'no_permission' };
  if (!(await assets.hasAssets(companyId))) return { available: false, reason: 'no_data' };
  const [cur, prev, overview] = await Promise.all([
    assets.fleetCosts(companyId, period.from, period.to),
    assets.fleetCosts(companyId, compare.from, compare.to),
    assets.buildFleetOverview(companyId, { windowDays: 60, today: todaySA(), trendFrom, trendTo: period.to }),
  ]);
  return {
    available: true,
    source: 'Assets — fuel, services/repairs and renewals (running costs, excl. purchase price)',
    counts: overview.counts,
    runningCosts: kpi(cur.total, prev.total),
    breakdown: cur,
    trend: overview.trend,
    topAssets: overview.topAssets.slice(0, 5),
    items: overview.items.slice(0, 8),
  };
}

module.exports = {
  peopleSection, fleetSection, payrollTotals, canSeePayroll,
  _internal: { summarisePayroll, sumMonths, monthKeys, nextMonth, fromSlim, SNAPSHOT_FIELDS },
};
