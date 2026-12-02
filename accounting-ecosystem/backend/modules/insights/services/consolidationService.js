'use strict';

/**
 * ============================================================================
 * Insights Phase 4 — consolidation engine (read-only)
 * ============================================================================
 * Ruan 2026-12-01: saved groups, FULL consolidation + minority line,
 * eliminations automatic (Leo invoices between group companies) + manual.
 *
 * Per member company every figure comes from Ledger Leo's own code:
 *   glReportData.fetchAccountBalances + profitLossService.buildProfitLossTotals
 *   (same SQL, classification and sign convention as Leo's P&L), and the
 *   balance sheet the way Leo's /balance-sheet builds it: asset/liability/
 *   equity accounts as at the date + ALL P&L to that date as "profit to date",
 *   so every company's balance sheet balances.
 *
 * Eliminations (never hidden — every amount is listed):
 *   AUTOMATIC P&L — the posted GL lines of customer invoices / credit notes
 *     to a customer linked (customers.linked_company_id) to another member,
 *     and of supplier invoices from a supplier linked to another member,
 *     plus the reversal journals of those (a voided invoice nets to zero, as
 *     in Leo's reports). Their income/expense lines are reversed in the group.
 *   AUTOMATIC balance sheet — the intercompany receivable / payable as at the
 *     period end FROM THE GENERAL LEDGER: the debtors / creditors control lines
 *     of the intercompany invoices, credit notes and payments (and their
 *     reversals) dated up to the period end. That is exactly what sits in each
 *     company's own debtors / creditors line, so the elimination always matches
 *     it — also for a document voided in a LATER month (2026-12-01: the
 *     statement code drops voided invoices regardless of date, which left
 *     November's GL debtor uneliminated when the void was posted in December).
 *     The seller's debtors and the buyer's creditors are reduced. If the two
 *     sides differ, the difference is shown on its own line
 *     ("Intercompany difference — investigate") so the group still balances.
 *   MANUAL — balanced elimination journals (migration 199): 'pl' in the
 *     period containing their month; 'bs' for balance dates in their range.
 *
 * Minority (non-controlling) interest, full-consolidation style:
 *   P&L:   Σ (100% − ownership) × the subsidiary's own net profit
 *   Equity: Σ (100% − ownership) × the subsidiary's own net assets
 * (no unrealised-profit or goodwill adjustments — the page says so).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');
const { accountSums } = require('./financeData');
const { classifyAccountBalance, buildProfitLossTotals, monthRangeLabels } = require('../../accounting/services/profitLossService');
const lib = require('./kpiLibrary');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const pad = n => String(n).padStart(2, '0');
const dateStr = d => (d instanceof Date ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : String(d).slice(0, 10));

const PL_LINES = [
  ['operatingIncome', 'Revenue'], ['costOfSales', 'Cost of sales'], ['grossProfit', 'Gross profit', true],
  ['otherIncome', 'Other income'], ['operatingExpenses', 'Operating expenses'], ['depreciation', 'Depreciation & amortisation'],
  ['operatingProfit', 'Operating profit', true], ['financeCosts', 'Finance costs'], ['netProfit', 'Net profit', true],
];

const BS_SECTIONS = [
  { key: 'assets', label: 'Assets', lines: [['ppe', 'Property, plant & equipment'], ['other_non_current_assets', 'Other non-current assets'],
    ['cash', 'Cash and bank'], ['debtors', 'Debtors'], ['inventory', 'Inventory'], ['other_current_assets', 'Other current assets']] },
  { key: 'liabilities', label: 'Liabilities', lines: [['long_term_loans', 'Long-term loans'], ['other_liabilities', 'Other liabilities'],
    ['overdraft', 'Bank overdraft'], ['creditors', 'Creditors'], ['short_term_loans', 'Short-term loans'],
    ['other_current_liabilities', 'Other current liabilities (VAT, PAYE, accruals, tax)'], ['intercompany_difference', 'Intercompany difference — investigate']] },
  { key: 'equity', label: 'Equity', lines: [['share_capital', 'Share capital'], ['reserves', 'Retained earnings & other reserves'], ['profit_to_date', 'Profit to date (not yet closed off)']] },
];
const CURRENT_ASSET_LINES = ['cash', 'debtors', 'inventory', 'other_current_assets'];
const CURRENT_LIABILITY_LINES = ['overdraft', 'creditors', 'short_term_loans', 'other_current_liabilities'];

// ─── Pure helpers ────────────────────────────────────────────────────────────

/**
 * Balance-sheet line of an account and the signed effect of a debit/credit on
 * that line (positive = increases the line). bank_cash is decided per account
 * by the sign of its balance: positive → cash, negative → overdraft.
 */
function bsLineOf(account, debit, credit, { movement = false } = {}) {
  const g = account.reporting_group;
  const dc = (Number(debit) || 0) - (Number(credit) || 0);
  // A balance decides cash vs overdraft by its sign; an elimination MOVEMENT on a bank account changes cash.
  if (g === 'bank_cash') return movement || dc >= 0 ? { line: 'cash', amount: dc } : { line: 'overdraft', amount: -dc };
  if (account.type === 'asset') {
    const amount = dc;
    if (g === 'debtors') return { line: 'debtors', amount };
    if (g === 'inventory') return { line: 'inventory', amount };
    if (['prepayments', 'other_current_asset', 'other_current_assets', 'vat_asset'].includes(g)) return { line: 'other_current_assets', amount };
    if (['fixed_assets', 'accumulated_depreciation'].includes(g)) return { line: 'ppe', amount };
    return { line: 'other_non_current_assets', amount };
  }
  const amount = -dc;   // liabilities and equity are credit-normal
  if (account.type === 'liability') {
    if (g === 'creditors') return { line: 'creditors', amount };
    if (g === 'short_term_loans') return { line: 'short_term_loans', amount };
    if (g === 'long_term_loans') return { line: 'long_term_loans', amount };
    if (['accruals', 'paye_payable', 'tax_payable', 'vat_liability'].includes(g)) return { line: 'other_current_liabilities', amount };
    return { line: 'other_liabilities', amount };
  }
  if (g === 'share_capital') return { line: 'share_capital', amount };
  return { line: 'reserves', amount };
}

function emptyBs() {
  const o = {};
  for (const s of BS_SECTIONS) for (const [k] of s.lines) o[k] = 0;
  return o;
}

/** Pure: balance-sheet lines of one company from aggregated lines + profit to date. */
function balanceSheetOf(bsAccounts, bsAgg, profitToDate) {
  const lines = emptyBs();
  for (const a of bsAccounts) {
    const agg = bsAgg[a.id];
    if (!agg) continue;
    const { line, amount } = bsLineOf(a, agg.debit, agg.credit);
    lines[line] += amount;
  }
  lines.profit_to_date += profitToDate;
  for (const k of Object.keys(lines)) lines[k] = r2(lines[k]);
  return lines;
}

function bsTotals(lines) {
  const sum = key => r2(BS_SECTIONS.find(s => s.key === key).lines.reduce((t, [k]) => t + (lines[k] || 0), 0));
  const assets = sum('assets'), liabilities = sum('liabilities'), equity = sum('equity');
  return { assets, liabilities, equity, balanced: Math.abs(assets - liabilities - equity) < 0.05 };
}

/** Pure: P&L totals of a set of accounts from aggregated debit/credit. */
function plTotals(accounts, agg) {
  const t = buildProfitLossTotals(accounts.map(a => classifyAccountBalance(a, agg[a.id]))).totals;
  const out = {};
  for (const [k] of PL_LINES) out[k] = r2(t[k]);
  return out;
}

/** Pure: reverse lines into an aggregation map (used for eliminations). */
function addReversed(map, accountId, debit, credit) {
  if (!map[accountId]) map[accountId] = { debit: 0, credit: 0 };
  map[accountId].debit += Number(credit) || 0;
  map[accountId].credit += Number(debit) || 0;
}
function addAsIs(map, accountId, debit, credit) {
  if (!map[accountId]) map[accountId] = { debit: 0, credit: 0 };
  map[accountId].debit += Number(debit) || 0;
  map[accountId].credit += Number(credit) || 0;
}

/** Pure: does a manual elimination apply? */
function manualApplies(e, from, to) {
  const df = dateStr(e.date_from);
  if (e.kind === 'pl') {
    const monthEnd = `${df.slice(0, 7)}-${pad(new Date(Date.UTC(+df.slice(0, 4), +df.slice(5, 7), 0)).getUTCDate())}`;
    return monthEnd >= from && df <= to;   // its month overlaps the period
  }
  if (df > to) return false;
  if (!e.date_to) return true;
  const dt = dateStr(e.date_to);
  const end = `${dt.slice(0, 7)}-${pad(new Date(Date.UTC(+dt.slice(0, 4), +dt.slice(5, 7), 0)).getUTCDate())}`;
  return to <= end;
}

/** Pure: minority share of a value for one member. */
function minorityShare(value, ownershipPct, isParent) {
  if (isParent || ownershipPct >= 100) return 0;
  return r2(value * (1 - ownershipPct / 100));
}

// ─── Data ────────────────────────────────────────────────────────────────────

/**
 * One member's own books. Phase 7 (speed): the database sums debit / credit per
 * account (financeData.accountSums — same journal rules as fetchAccountBalances)
 * instead of three fetches of every line; Leo's classification is unchanged.
 */
async function memberBooks(companyId, from, to, windowFrom) {
  const { accounts, sums, months } = await accountSums(companyId, { period: { from, to }, upto: { to } }, { from: windowFrom, to });
  const plAccounts = accounts.filter(a => a.type === 'income' || a.type === 'expense');
  const bsAccounts = accounts.filter(a => a.type === 'asset' || a.type === 'liability' || a.type === 'equity');
  const monthly = {};
  for (const [m, agg] of Object.entries(months)) monthly[m] = plTotals(plAccounts, agg);
  const profitToDate = plTotals(plAccounts, sums.upto).netProfit;
  const bsLines = balanceSheetOf(bsAccounts, sums.upto, profitToDate);
  return {
    plAccounts, bsAccounts,
    pl: plTotals(plAccounts, sums.period), monthly, bs: bsLines, bsTotals: bsTotals(bsLines),
    hasLedger: Object.keys(sums.upto).length > 0,
  };
}

/** Runs async tasks at most `limit` at a time (keeps Leo's shared pg pool calm). */
async function limited(tasks, limit = 2) {
  const out = new Array(tasks.length);
  let next = 0;
  const worker = async () => { while (next < tasks.length) { const i = next++; out[i] = await tasks[i](); } };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}

async function linkedParties(memberIds) {
  const [cust, supp] = await Promise.all([
    supabase.from('customers').select('id, company_id, name, linked_company_id').in('company_id', memberIds).in('linked_company_id', memberIds),
    supabase.from('suppliers').select('id, company_id, name, supplier_name, linked_company_id').in('company_id', memberIds).in('linked_company_id', memberIds),
  ]);
  if (cust.error) throw cust.error;
  if (supp.error) throw supp.error;
  return {
    customers: (cust.data || []).filter(c => c.linked_company_id !== c.company_id),
    suppliers: (supp.data || []).filter(s => s.linked_company_id !== s.company_id),
  };
}

/** Journal ids of intercompany documents → { journalId: { companyId, counterparty, side } } */
async function intercompanyJournals(parties) {
  const map = new Map();
  const custBy = new Map(parties.customers.map(c => [c.id, c]));
  const suppBy = new Map(parties.suppliers.map(s => [s.id, s]));
  const put = (journalId, companyId, counterparty, side) => { if (journalId) map.set(Number(journalId), { companyId, counterparty, side }); };
  if (custBy.size) {
    const ids = [...custBy.keys()];
    const [inv, cn, pay] = await Promise.all([
      supabase.from('customer_invoices').select('company_id, customer_id, journal_id').in('customer_id', ids).not('journal_id', 'is', null),
      supabase.from('customer_credit_notes').select('company_id, customer_id, posted_journal_id').in('customer_id', ids).not('posted_journal_id', 'is', null),
      supabase.from('customer_payments').select('company_id, customer_id, journal_id, reversal_journal_id').in('customer_id', ids).not('journal_id', 'is', null),
    ]);
    if (inv.error) throw inv.error;
    if (cn.error) throw cn.error;
    if (pay.error) throw pay.error;
    for (const r of pay.data || []) { const c = custBy.get(r.customer_id); if (c && c.company_id === r.company_id) { put(r.journal_id, r.company_id, c.linked_company_id, 'seller'); put(r.reversal_journal_id, r.company_id, c.linked_company_id, 'seller'); } }
    for (const r of inv.data || []) { const c = custBy.get(r.customer_id); if (c && c.company_id === r.company_id) map.set(r.journal_id, { companyId: r.company_id, counterparty: c.linked_company_id, side: 'seller' }); }
    for (const r of cn.data || []) { const c = custBy.get(r.customer_id); if (c && c.company_id === r.company_id) map.set(r.posted_journal_id, { companyId: r.company_id, counterparty: c.linked_company_id, side: 'seller' }); }
  }
  if (suppBy.size) {
    const ids = [...suppBy.keys()];
    const [inv, pay] = await Promise.all([
      supabase.from('supplier_invoices').select('company_id, supplier_id, journal_id').in('supplier_id', ids).not('journal_id', 'is', null),
      supabase.from('supplier_payments').select('company_id, supplier_id, journal_id, reversal_journal_id').in('supplier_id', ids).not('journal_id', 'is', null),
    ]);
    if (inv.error) throw inv.error;
    if (pay.error) throw pay.error;
    for (const r of inv.data || []) { const s = suppBy.get(r.supplier_id); if (s && s.company_id === r.company_id) put(r.journal_id, r.company_id, s.linked_company_id, 'buyer'); }
    for (const r of pay.data || []) { const s = suppBy.get(r.supplier_id); if (s && s.company_id === r.company_id) { put(r.journal_id, r.company_id, s.linked_company_id, 'buyer'); put(r.reversal_journal_id, r.company_id, s.linked_company_id, 'buyer'); } }
  }
  return map;
}

/** P&L lines of those journals (and their reversals) in the window, posted or reversed (as Leo's reports). */
async function intercompanyLines(journalMap, windowFrom, to) {
  const ids = [...journalMap.keys()];
  if (!ids.length) return [];
  const { rows } = await db.query(
    `SELECT j.id AS journal_id, j.company_id, j.date, j.reversal_of_journal_id, jl.account_id, jl.debit, jl.credit
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id
       JOIN accounts a ON a.id = jl.account_id
      WHERE (j.id = ANY($1::int[]) OR j.reversal_of_journal_id = ANY($1::int[]))
        AND j.status IN ('posted','reversed')
        AND j.date >= $2 AND j.date <= $3
        AND a.type IN ('income','expense')`, [ids, windowFrom, to]);
  return rows.map(r => ({ ...r, origin: journalMap.get(r.journal_id) || journalMap.get(r.reversal_of_journal_id) })).filter(r => r.origin);
}

/**
 * Intercompany receivable (seller) / payable (buyer) at `to` from the GL:
 * debtors / creditors control lines of the intercompany journals and their
 * reversals, posted or reversed (as Leo's balance sheet), dated up to `to`.
 */
async function intercompanyBalances(journalMap, to) {
  const ids = [...journalMap.keys()];
  if (!ids.length) return [];
  const { rows } = await db.query(
    `SELECT j.id AS journal_id, j.company_id, j.reversal_of_journal_id, a.reporting_group, jl.debit, jl.credit
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id
       JOIN accounts a ON a.id = jl.account_id
      WHERE (j.id = ANY($1::int[]) OR j.reversal_of_journal_id = ANY($1::int[]))
        AND j.status IN ('posted','reversed')
        AND j.date <= $2
        AND a.reporting_group IN ('debtors','creditors')`, [ids, to]);
  const out = [];
  for (const r of rows) {
    const o = journalMap.get(r.journal_id) || journalMap.get(r.reversal_of_journal_id);
    if (!o) continue;
    const dc = (Number(r.debit) || 0) - (Number(r.credit) || 0);
    if (o.side === 'seller' && r.reporting_group === 'debtors') out.push({ companyId: r.company_id, counterparty: o.counterparty, side: 'seller', amount: dc });
    if (o.side === 'buyer' && r.reporting_group === 'creditors') out.push({ companyId: r.company_id, counterparty: o.counterparty, side: 'buyer', amount: -dc });
  }
  return out;
}

async function manualEliminations(groupId) {
  const { rows: heads } = await db.query(
    `SELECT id, kind, description, date_from, date_to, created_by_name, created_at
       FROM insights_group_eliminations WHERE group_id = $1 AND status = 'active' ORDER BY date_from, id`, [groupId]);
  if (!heads.length) return [];
  const { rows: lines } = await db.query(
    `SELECT l.elimination_id, l.company_id, l.account_id, l.debit, l.credit, l.description, a.code, a.name, a.type, a.sub_type, a.reporting_group, a.parent_id
       FROM insights_group_elimination_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.elimination_id = ANY($1::int[]) ORDER BY l.id`, [heads.map(h => h.id)]);
  return heads.map(h => ({ ...h, date_from: dateStr(h.date_from), date_to: h.date_to ? dateStr(h.date_to) : null,
    lines: lines.filter(l => l.elimination_id === h.id).map(l => ({ ...l, debit: Number(l.debit), credit: Number(l.credit) })) }));
}

async function loadGroup(groupId) {
  const { rows: [group] } = await db.query('SELECT id, name, parent_company_id, notes, is_active FROM insights_groups WHERE id = $1', [groupId]);
  if (!group) return null;
  const { rows: members } = await db.query(
    `SELECT m.company_id, m.ownership_pct, COALESCE(c.trading_name, c.company_name) AS name
       FROM insights_group_members m JOIN companies c ON c.id = m.company_id WHERE m.group_id = $1 ORDER BY (m.company_id = $2) DESC, name`,
    [groupId, group.parent_company_id]);
  group.members = members.map(m => ({ companyId: m.company_id, name: m.name || `Company ${m.company_id}`, ownershipPct: Number(m.ownership_pct), isParent: m.company_id === group.parent_company_id }));
  return group;
}

/**
 * Phase 7: total intercompany receivable / payable of a group at a date — the same
 * GL control lines the consolidation eliminates (used by the group 3-way forecast).
 */
async function intercompanyBalancesAt(group, date) {
  const memberIds = group.members.map(m => m.companyId);
  const journalMap = await intercompanyJournals(await linkedParties(memberIds));
  let receivable = 0, payable = 0;
  for (const x of await intercompanyBalances(journalMap, date)) {
    if (x.side === 'seller') receivable += x.amount; else payable += x.amount;
  }
  return { receivable: r2(receivable), payable: r2(payable) };
}

// ─── Consolidation ───────────────────────────────────────────────────────────

/**
 * @param {object} group  loadGroup() result
 * @param {string} from, to  'YYYY-MM-DD' — P&L period; balance sheet as at `to`
 */
async function consolidate(group, from, to) {
  const members = group.members;
  const memberIds = members.map(m => m.companyId);
  const trendTo = new Date(Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 12, 1));
  const trendFrom = `${trendTo.getUTCFullYear()}-${pad(trendTo.getUTCMonth() + 1)}-01`;
  const windowFrom = trendFrom < from ? trendFrom : from;
  const trendMonths = monthRangeLabels(trendFrom, to);
  const warnings = [];

  // 1. Each member's own books (two at a time — each is 3 requests; Leo's pg pool is shared)
  const books = new Map();
  const loaded = await limited(members.map(m => () => memberBooks(m.companyId, from, to, windowFrom)));
  members.forEach((m, i) => books.set(m.companyId, loaded[i]));
  for (const m of members) {
    const b = books.get(m.companyId);
    if (!b.hasLedger) warnings.push(`${m.name} has no posted entries in Ledger Leo yet — its column is zero.`);
    if (!b.bsTotals.balanced) warnings.push(`${m.name}'s own balance sheet does not balance in Leo (difference ${r2(b.bsTotals.assets - b.bsTotals.liabilities - b.bsTotals.equity)}). Check its opening balances.`);
  }
  const accountsOf = id => books.get(id).plAccounts;

  // 2. Automatic eliminations
  const parties = await linkedParties(memberIds);
  const journalMap = await intercompanyJournals(parties);
  const icLines = await intercompanyLines(journalMap, windowFrom, to);
  const elimPeriodAgg = new Map(), elimMonthAgg = new Map();   // companyId → agg ; companyId|month → agg
  const pairs = new Map();
  const pairKey = (seller, buyer) => `${seller}>${buyer}`;
  const pair = (seller, buyer) => {
    const k = pairKey(seller, buyer);
    if (!pairs.has(k)) pairs.set(k, { seller, buyer, sellerPl: 0, buyerPl: 0, receivable: 0, payable: 0 });
    return pairs.get(k);
  };
  for (const l of icLines) {
    const d = dateStr(l.date), month = d.slice(0, 7);
    const mk = `${l.company_id}|${month}`;
    if (!elimMonthAgg.has(mk)) elimMonthAgg.set(mk, {});
    addReversed(elimMonthAgg.get(mk), l.account_id, l.debit, l.credit);
    if (d < from) continue;
    if (!elimPeriodAgg.has(l.company_id)) elimPeriodAgg.set(l.company_id, {});
    addReversed(elimPeriodAgg.get(l.company_id), l.account_id, l.debit, l.credit);
    const o = l.origin;
    const effect = (Number(l.credit) || 0) - (Number(l.debit) || 0);   // + = income / − = expense on the P&L
    if (o.side === 'seller') pair(l.company_id, o.counterparty).sellerPl += effect;
    else pair(o.counterparty, l.company_id).buyerPl += -effect;
  }

  // balances as at the period end, from the GL control lines of those same documents
  const bsElim = new Map();   // companyId → { line: amount }
  const bsAdd = (cid, line, amount) => { if (!bsElim.has(cid)) bsElim.set(cid, {}); const o = bsElim.get(cid); o[line] = (o[line] || 0) + amount; };
  for (const b of await intercompanyBalances(journalMap, to)) {
    if (b.side === 'seller') { pair(b.companyId, b.counterparty).receivable += b.amount; bsAdd(b.companyId, 'debtors', -b.amount); }
    else { pair(b.counterparty, b.companyId).payable += b.amount; bsAdd(b.companyId, 'creditors', -b.amount); }
  }

  // 3. Manual eliminations
  const manual = await manualEliminations(group.id);
  const manualApplied = [];
  for (const e of manual) {
    if (!manualApplies(e, from, to)) continue;
    const skipped = e.lines.filter(l => !memberIds.includes(l.company_id));
    if (skipped.length) warnings.push(`Manual elimination "${e.description}" uses a company that is no longer in the group — those lines are left out.`);
    for (const l of e.lines.filter(x => memberIds.includes(x.company_id))) {
      if (e.kind === 'pl') {
        if (!elimPeriodAgg.has(l.company_id)) elimPeriodAgg.set(l.company_id, {});
        addAsIs(elimPeriodAgg.get(l.company_id), l.account_id, l.debit, l.credit);
      } else {
        const { line, amount } = bsLineOf(l, l.debit, l.credit, { movement: true });
        bsAdd(l.company_id, line, amount);
      }
    }
    manualApplied.push({ id: e.id, kind: e.kind, description: e.description, dateFrom: e.date_from, dateTo: e.date_to,
      total: r2(e.lines.reduce((s, l) => s + l.debit, 0)) });
  }
  // manual P&L eliminations also go into their month for the trend
  for (const e of manual.filter(x => x.kind === 'pl')) {
    const month = e.date_from.slice(0, 7);
    if (!trendMonths.includes(month)) continue;
    for (const l of e.lines.filter(x => memberIds.includes(x.company_id))) {
      const mk = `${l.company_id}|${month}`;
      if (!elimMonthAgg.has(mk)) elimMonthAgg.set(mk, {});
      addAsIs(elimMonthAgg.get(mk), l.account_id, l.debit, l.credit);
    }
  }

  // 4. P&L
  const plCols = {};
  for (const m of members) plCols[m.companyId] = books.get(m.companyId).pl;
  const elimPl = Object.fromEntries(PL_LINES.map(([k]) => [k, 0]));
  for (const [cid, agg] of elimPeriodAgg) {
    const t = plTotals(accountsOf(cid), agg);
    for (const [k] of PL_LINES) elimPl[k] += t[k];
  }
  const plLines = PL_LINES.map(([key, label, strong]) => {
    const values = {};
    let own = 0;
    for (const m of members) { values[m.companyId] = plCols[m.companyId][key]; own += values[m.companyId]; }
    return { key, label, strong: !!strong, values, own: r2(own), elim: r2(elimPl[key]), group: r2(own + elimPl[key]) };
  });
  const groupNet = plLines.find(l => l.key === 'netProfit').group;
  const nciPl = r2(members.reduce((s, m) => s + minorityShare(plCols[m.companyId].netProfit, m.ownershipPct, m.isParent), 0));

  // 5. Balance sheet
  const elimBs = emptyBs();
  for (const o of bsElim.values()) for (const [k, v] of Object.entries(o)) elimBs[k] += v;
  // the gap left by unequal intercompany balances keeps the group balanced on its own line
  const assetsElim = BS_SECTIONS[0].lines.reduce((s, [k]) => s + elimBs[k], 0);
  const liabElim = BS_SECTIONS[1].lines.reduce((s, [k]) => s + elimBs[k], 0);
  const eqElim = BS_SECTIONS[2].lines.reduce((s, [k]) => s + elimBs[k], 0);
  elimBs.intercompany_difference = r2(assetsElim - liabElim - eqElim);
  const bsSections = BS_SECTIONS.map(s => {
    const lines = s.lines.map(([key, label]) => {
      const values = {};
      let own = 0;
      for (const m of members) { values[m.companyId] = books.get(m.companyId).bs[key]; own += values[m.companyId]; }
      return { key, label, values, own: r2(own), elim: r2(elimBs[key]), group: r2(own + elimBs[key]) };
    }).filter(l => l.own !== 0 || l.elim !== 0);
    const total = { values: {}, own: 0, elim: 0, group: 0 };
    for (const m of members) total.values[m.companyId] = r2(lines.reduce((t, l) => t + l.values[m.companyId], 0));
    for (const k of ['own', 'elim', 'group']) total[k] = r2(lines.reduce((t, l) => t + l[k], 0));
    return { key: s.key, label: s.label, lines, total };
  });
  const tot = k => bsSections.find(s => s.key === k).total.group;
  const nciEquity = r2(members.reduce((s, m) => {
    const t = books.get(m.companyId).bsTotals;
    return s + minorityShare(t.assets - t.liabilities, m.ownershipPct, m.isParent);
  }, 0));
  const groupBalanced = Math.abs(tot('assets') - tot('liabilities') - tot('equity')) < 0.05;

  // 6. Intercompany report + warnings
  const nameOf = id => (members.find(m => m.companyId === id) || {}).name || `Company ${id}`;
  const pairRows = [...pairs.values()].map(p => ({
    seller: p.seller, sellerName: nameOf(p.seller), buyer: p.buyer, buyerName: nameOf(p.buyer),
    sellerPl: r2(p.sellerPl), buyerPl: r2(p.buyerPl), plDifference: r2(p.sellerPl - p.buyerPl),
    receivable: r2(p.receivable), payable: r2(p.payable), bsDifference: r2(p.receivable - p.payable),
  })).sort((a, b) => a.sellerName.localeCompare(b.sellerName) || a.buyerName.localeCompare(b.buyerName));
  for (const p of pairRows) {
    if (Math.abs(p.plDifference) >= 0.01) warnings.push(`Intercompany sales ${p.sellerName} → ${p.buyerName} do not match: seller ${p.sellerPl.toFixed(2)}, buyer ${p.buyerPl.toFixed(2)}. Check both sides capture the same invoices.`);
    if (Math.abs(p.bsDifference) >= 0.01) warnings.push(`Intercompany balance ${p.sellerName} → ${p.buyerName} does not match: receivable ${p.receivable.toFixed(2)}, payable ${p.payable.toFixed(2)}.`);
  }
  if (!parties.customers.length && !parties.suppliers.length) {
    warnings.push('No customers or suppliers in these companies are linked to another group company, so nothing was eliminated automatically. Link them in Ledger Leo (customer/supplier → linked company) or add manual eliminations.');
  }
  if (members.some(m => !m.isParent) && !manual.some(e => e.kind === 'bs')) {
    warnings.push("The parent's investment in its subsidiaries (and the subsidiaries' share capital it bought) is not eliminated automatically. Add a manual balance-sheet elimination for it.");
  }
  if (!groupBalanced) warnings.push('The consolidated balance sheet does not balance — see the warnings above.');

  // 7. Group dashboard + key ratios
  const trend = trendMonths.map(month => {
    let rev = 0, np = 0;
    for (const m of members) {
      const t = books.get(m.companyId).monthly[month];
      if (t) { rev += t.operatingIncome; np += t.netProfit; }
      const ea = elimMonthAgg.get(`${m.companyId}|${month}`);
      if (ea) { const e = plTotals(accountsOf(m.companyId), ea); rev += e.operatingIncome; np += e.netProfit; }
    }
    return { month, revenue: r2(rev), netProfit: r2(np) };
  });
  const groupLine = (sec, key) => { const s = bsSections.find(x => x.key === sec); const l = s.lines.find(x => x.key === key); return l ? l.group : 0; };
  const groupPl = Object.fromEntries(plLines.map(l => [l.key, l.group]));
  const cashNet = r2(groupLine('assets', 'cash') - groupLine('liabilities', 'overdraft'));
  const bal = {
    cash: cashNet, debtors: groupLine('assets', 'debtors'), creditors: groupLine('liabilities', 'creditors'), inventory: groupLine('assets', 'inventory'),
    currentAssets: r2(CURRENT_ASSET_LINES.reduce((s, k) => s + groupLine('assets', k), 0)),
    currentLiabilities: r2(CURRENT_LIABILITY_LINES.reduce((s, k) => s + groupLine('liabilities', k), 0)),
  };
  const days = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
  const ratios = lib.computeAll({ days, pl: groupPl, prevPl: null, bal }, { finance: true }).map(({ def, value }) => ({
    key: def.key, label: def.label, pack: def.pack, unit: def.unit, direction: def.direction, how: def.how, value, status: value == null ? 'na' : 'none',
  })).filter(r => r.key !== 'revenue_growth_pct');

  return {
    group: { id: group.id, name: group.name, parentCompanyId: group.parent_company_id },
    period: { from, to },
    generatedAt: new Date().toISOString(),
    members: members.map(m => ({ ...m, hasLedger: books.get(m.companyId).hasLedger })),
    pl: { lines: plLines, nci: nciPl, parentShare: r2(groupNet - nciPl) },
    bs: { sections: bsSections, nciEquity, parentEquity: r2(tot('equity') - nciEquity), balanced: groupBalanced,
      totals: { assets: tot('assets'), liabilities: tot('liabilities'), equity: tot('equity') } },
    intercompany: { pairs: pairRows, linkedCustomers: parties.customers.length, linkedSuppliers: parties.suppliers.length },
    eliminations: { manual: manualApplied, automaticLines: icLines.length },
    dashboard: {
      revenue: groupPl.operatingIncome, grossProfit: groupPl.grossProfit, netProfit: groupPl.netProfit,
      netProfitParent: r2(groupNet - nciPl), nci: nciPl, cash: cashNet, debtors: bal.debtors, creditors: bal.creditors,
      trend,
    },
    ratios,
    // Phase 7: the inputs of the ratios, so group targets / revenue growth can be applied on top
    kpiInput: { days, pl: groupPl, bal },
    warnings,
    notes: [
      'Full consolidation: 100% of each company, with the part owned by minority shareholders shown separately.',
      'Not adjusted for unrealised profit on stock sold between group companies, or for goodwill.',
      'All companies report in ZAR; no currency translation is applied.',
    ],
  };
}

module.exports = {
  loadGroup,
  consolidate,
  intercompanyBalancesAt,
  PL_LINES, BS_SECTIONS,
  _internal: { bsLineOf, balanceSheetOf, bsTotals, plTotals, addReversed, addAsIs, manualApplies, minorityShare, emptyBs },
};
