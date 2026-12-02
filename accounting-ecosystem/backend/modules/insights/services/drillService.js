'use strict';

/**
 * ============================================================================
 * Insights Phase 8 — drill-down: a figure → its accounts → the Leo journal lines
 * ============================================================================
 * Ruan 2026-12-02: owners (owner_viewer too) may see the transactions behind
 * their own company's figures, read-only.
 *
 *   drillAccounts(company, line, from, to) — the accounts that make up a
 *     dashboard figure, with the SAME rules as the card (financeData.accountSums
 *     → Leo's classifyAccountBalance / reporting groups), so they always add up
 *     to the card;
 *   drillLines(company, accountId, from, to) — the posted / reversed journal
 *     lines on one account in the period (+ opening / closing for balance
 *     accounts), newest page last, 100 at a time.
 * Live figures only — a frozen report pack is not drilled (its figures may
 * have changed since it was published).
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { accountSums } = require('./financeData');
const { classifyAccountBalance } = require('../../accounting/services/profitLossService');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const PAGE = 100;

// P&L figures: which of Leo's P&L sections make them up, and with which sign
const PL_LINES = {
  revenue:           { label: 'Revenue', parts: { operating_income: 1 } },
  costOfSales:       { label: 'Cost of sales', parts: { cost_of_sales: 1 } },
  grossProfit:       { label: 'Gross profit', parts: { operating_income: 1, cost_of_sales: -1 } },
  otherIncome:       { label: 'Other income', parts: { other_income: 1 } },
  operatingExpenses: { label: 'Operating expenses', parts: { operating_expense: 1 } },
  depreciation:      { label: 'Depreciation & amortisation', parts: { depreciation_amort: 1 } },
  financeCosts:      { label: 'Finance costs', parts: { finance_cost: 1 } },
  netProfit:         { label: 'Net profit', parts: { operating_income: 1, other_income: 1, cost_of_sales: -1, operating_expense: -1, depreciation_amort: -1, finance_cost: -1 } },
};
// Balance figures: reporting groups (cash = the NET bank position, as on the card)
const BS_LINES = {
  cash:      { label: 'Cash in bank', group: 'bank_cash' },
  debtors:   { label: 'Debtors — owed to you', group: 'debtors' },
  creditors: { label: 'Creditors — you owe', group: 'creditors' },
};
const LINES = Object.keys(PL_LINES).concat(Object.keys(BS_LINES));

class DrillError extends Error { constructor(status, message) { super(message); this.status = status; } }

/** Leo's P&L section of an account (buildProfitLossTotals buckets unknown income → operating_income, expense → operating_expense). */
function sectionOf(account) {
  const known = ['operating_income', 'other_income', 'cost_of_sales', 'operating_expense', 'depreciation_amort', 'finance_cost'];
  const sub = classifyAccountBalance(account, null).sub_type;
  if (known.includes(sub)) return sub;
  return account.type === 'income' ? 'operating_income' : 'operating_expense';
}

/** Pure: the accounts behind one figure. */
function accountsFor(line, accounts, periodAgg, uptoAgg) {
  const out = [];
  if (PL_LINES[line]) {
    const parts = PL_LINES[line].parts;
    for (const a of accounts) {
      if (a.type !== 'income' && a.type !== 'expense') continue;
      const sign = parts[sectionOf(a)];
      if (!sign) continue;
      const amount = r2(classifyAccountBalance(a, periodAgg[a.id]).balance * sign);
      if (amount) out.push({ id: a.id, code: a.code, name: a.name, section: sectionOf(a), amount });
    }
  } else if (BS_LINES[line]) {
    const g = BS_LINES[line].group;
    for (const a of accounts) {
      // exactly overviewService.balanceGroups: asset / liability accounts of the group
      if (a.reporting_group !== g || (a.type !== 'asset' && a.type !== 'liability')) continue;
      const v = uptoAgg[a.id] || { debit: 0, credit: 0 };
      // cash: debit − credit for every bank account (an overdraft lowers it);
      // debtors / creditors: Leo's balanceOf (asset d − c, liability c − d)
      const amount = r2(g === 'bank_cash' || a.type === 'asset' ? v.debit - v.credit : v.credit - v.debit);
      if (amount) out.push({ id: a.id, code: a.code, name: a.name, amount });
    }
  }
  out.sort((x, y) => Math.abs(y.amount) - Math.abs(x.amount) || String(x.code).localeCompare(String(y.code), 'en', { numeric: true }));
  return { accounts: out, total: r2(out.reduce((t, a) => t + a.amount, 0)) };
}

async function drillAccounts(companyId, line, from, to) {
  if (!LINES.includes(line)) throw new DrillError(400, 'Unknown figure');
  const { accounts, sums } = await accountSums(companyId, { period: { from, to }, upto: { to } });
  const r = accountsFor(line, accounts, sums.period, sums.upto);
  return { line, label: (PL_LINES[line] || BS_LINES[line]).label, balance: !!BS_LINES[line], period: { from, to }, ...r };
}

async function drillLines(companyId, accountId, from, to, offset = 0) {
  const { rows: [acc] } = await db.query(
    'SELECT id, code, name, type, reporting_group FROM accounts WHERE id = $1 AND company_id = $2', [accountId, companyId]);
  if (!acc) throw new DrillError(404, 'Account not found');
  const off = Math.max(0, Math.min(100000, Number(offset) || 0));
  const base = `FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
     WHERE j.company_id = $1 AND jl.account_id = $2 AND j.status IN ('posted', 'reversed')`;
  const [page, tot, open] = await Promise.all([
    db.query(
      `SELECT to_char(j.date, 'YYYY-MM-DD') AS date, j.id AS journal_id, j.reference, j.description AS journal_description,
              jl.description, jl.debit, jl.credit, j.source_type, j.reversal_of_journal_id, j.status
         ${base} AND j.date BETWEEN $3 AND $4
        ORDER BY j.date, j.id, jl.line_number NULLS LAST, jl.id
        LIMIT ${PAGE} OFFSET ${off}`, [companyId, accountId, from, to]),
    db.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c ${base} AND j.date BETWEEN $3 AND $4`, [companyId, accountId, from, to]),
    db.query(`SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c ${base} AND j.date < $3`, [companyId, accountId, from]),
  ]);
  const isBalance = acc.type === 'asset' || acc.type === 'liability' || acc.type === 'equity';
  const signed = (d, c) => r2(acc.type === 'asset' || acc.type === 'expense' ? d - c : c - d);
  const t = tot.rows[0], o = open.rows[0];
  return {
    account: { id: acc.id, code: acc.code, name: acc.name, type: acc.type },
    period: { from, to },
    lines: page.rows.map(l => ({
      date: l.date, journalId: l.journal_id, reference: l.reference || null,
      description: l.description || l.journal_description || '', debit: r2(l.debit), credit: r2(l.credit),
      source: l.source_type || 'manual', reversal: !!l.reversal_of_journal_id, reversed: l.status === 'reversed',
    })),
    total: t.n, offset: off, pageSize: PAGE,
    movement: signed(Number(t.d), Number(t.c)),
    opening: isBalance ? signed(Number(o.d), Number(o.c)) : null,
    closing: isBalance ? r2(signed(Number(o.d), Number(o.c)) + signed(Number(t.d), Number(t.c))) : null,
  };
}

module.exports = { drillAccounts, drillLines, DrillError, LINES, _internal: { accountsFor, sectionOf, PL_LINES, BS_LINES } };
