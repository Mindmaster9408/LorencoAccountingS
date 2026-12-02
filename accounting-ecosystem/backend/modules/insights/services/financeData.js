'use strict';

/**
 * ============================================================================
 * Insights Phase 6 — the dashboard's Ledger Leo figures in 3 requests
 * ============================================================================
 * Speed (Ruan 2026-12-02, sellable blockers): the finance section used to call
 * glReportData.fetchAccountBalances five times — every call pulled EVERY
 * journal line (plus a count and the account list) to add them up in Node.
 * Measured read-only on the largest real company: ~15 round trips, 600–1 600 ms
 * per line fetch, while the database itself needs ~4 ms.
 *
 * Here the DATABASE adds up debit / credit per account — for each date window
 * the dashboard needs — with exactly the same rules as fetchAccountBalances:
 *   * journals.company_id = the company, status IN ('posted','reversed')
 *     (a reversal journal nets the original out, as in every Leo report);
 *   * the account list = ACTIVE accounts of the company (lines on inactive
 *     accounts are ignored, as there);
 *   * classification, sign convention and totals stay Leo's own code
 *     (classifyAccountBalance / buildProfitLossTotals / balanceOf) — only the
 *     summing moved. tests/insights-speed.test.js proves the outputs are equal.
 *
 * Phase 7: accountSums() — the same idea for any set of windows (the group
 * consolidation uses it per member company).
 *
 * FOLLOW-UP: move these into glReportData.js (Leo's shared engine) once the
 * parallel Leo onboarding/year-end work there is committed, so other reports
 * can use them too.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');

const ACCOUNT_FIELDS = 'id, code, name, type, sub_type, reporting_group, parent_id, sort_order';
const WINDOW_NAME = /^[a-z][a-z0-9_]{0,20}$/;

function n(v) { return v == null ? 0 : parseFloat(v); }

/** Pure: rows with <prefix>_d / <prefix>_c columns → { accountId: { debit, credit } } (only non-empty). */
function aggOf(rows, prefix) {
  const out = {};
  for (const r of rows) {
    const d = n(r[prefix + '_d']), c = n(r[prefix + '_c']);
    if (!d && !c) continue;
    out[r.account_id] = { debit: d, credit: c };
  }
  return out;
}

/** Pure: month rows { account_id, m, d, c } → { 'YYYY-MM': { accountId: { debit, credit } } } (aggregateLinesByMonth's shape). */
function monthsOf(rows) {
  const out = {};
  for (const r of rows) {
    if (!out[r.m]) out[r.m] = {};
    out[r.m][r.account_id] = { debit: n(r.d), credit: n(r.c) };
  }
  return out;
}

/** Pure: the SQL + parameters for accountSums(). Window names are validated (they become column aliases). */
function sumsQuery(companyId, windows) {
  const names = Object.keys(windows);
  if (!names.length || names.some(x => !WINDOW_NAME.test(x))) throw new Error('accountSums: invalid window names');
  const params = [companyId];
  const p = v => { params.push(v); return '$' + params.length; };
  const cols = [];
  let upTo = null;
  for (const name of names) {
    const w = windows[name];
    const cond = w.from ? `j.date BETWEEN ${p(w.from)} AND ${p(w.to)}` : `j.date <= ${p(w.to)}`;
    cols.push(`SUM(jl.debit) FILTER (WHERE ${cond}) AS ${name}_d`, `SUM(jl.credit) FILTER (WHERE ${cond}) AS ${name}_c`);
    if (!upTo || w.to > upTo) upTo = w.to;
  }
  const sql = `SELECT jl.account_id, ${cols.join(', ')}
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
      WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date <= ${p(upTo)}
      GROUP BY jl.account_id`;
  return { sql, params, names };
}

const MONTHS_SQL = `SELECT jl.account_id, to_char(j.date, 'YYYY-MM') AS m, SUM(jl.debit) AS d, SUM(jl.credit) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
        WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date BETWEEN $2 AND $3
        GROUP BY 1, 2`;

/**
 * Generic (Phase 7): debit / credit per account for any set of date windows in ONE
 * query, plus (optionally) per month between months.from and months.to.
 * @param {object} windows { name: { from?: 'YYYY-MM-DD', to: 'YYYY-MM-DD' } } — no from = from the start
 * @param {object|null} months { from, to } or null
 * @returns {{ accounts, sums: { name: agg }, months: { 'YYYY-MM': agg } }}
 */
async function accountSums(companyId, windows, months = null) {
  const q = sumsQuery(companyId, windows);
  const [acc, sums, mon] = await Promise.all([
    supabase.from('accounts').select(ACCOUNT_FIELDS).eq('company_id', companyId).eq('is_active', true),
    db.query(q.sql, q.params),
    months ? db.query(MONTHS_SQL, [companyId, months.from, months.to]) : Promise.resolve({ rows: [] }),
  ]);
  if (acc.error) throw new Error(acc.error.message);
  const out = {};
  for (const name of q.names) out[name] = aggOf(sums.rows, name);
  return { accounts: acc.data || [], sums: out, months: monthsOf(mon.rows) };
}

/**
 * @param {number} companyId
 * @param {object} w { from, to, cfrom, cto, trendFrom } — 'YYYY-MM-DD'
 * @returns {{ accounts, cur, prev, balNow, balPrev, before, months }}
 *   cur / prev   — lines dated inside the period / the comparison period
 *   balNow / balPrev — every line up to `to` / up to `cto`
 *   before       — every line before `trendFrom` (opening for month-end balances)
 *   months       — lines from `trendFrom` to `to`, per month
 */
async function financeAggregates(companyId, { from, to, cfrom, cto, trendFrom }) {
  const r = await accountSums(companyId, {
    cur: { from, to },
    prev: { from: cfrom, to: cto },
    now: { to },
    bprev: { to: cto },
    before: { to: prevDay(trendFrom) },
  }, { from: trendFrom, to });
  return {
    accounts: r.accounts, cur: r.sums.cur, prev: r.sums.prev, balNow: r.sums.now, balPrev: r.sums.bprev,
    before: r.sums.before, months: r.months,
  };
}

/** The day before 'YYYY-MM-DD' ("before trendFrom" = up to and including the day before). */
function prevDay(s) {
  const d = new Date(String(s).slice(0, 10) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

module.exports = { financeAggregates, accountSums, _internal: { aggOf, monthsOf, sumsQuery, prevDay } };
