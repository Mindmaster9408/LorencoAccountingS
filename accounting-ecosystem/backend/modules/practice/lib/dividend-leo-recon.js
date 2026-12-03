'use strict';

/**
 * ============================================================================
 * Firmflow dividend ↔ Ledger Leo check (Phase 2, 2026-12-03) — READ-ONLY
 * ============================================================================
 * Ruan: "dit kan sink met die wat in Leo lê met wat betaal is, die tax en die
 * dividend betaling — net vir recon, maar nie dat daar werklik iets moet gebeur nie."
 *
 * For one Firmflow dividend, look in the CLIENT's own Leo books (eco_clients.client_company_id)
 * and answer three questions. Nothing is written anywhere.
 *
 *   1. Declared   — non-bank journals around the declaration date that credit
 *                   Dividends Payable (+ Dividends Tax Payable)   → expect the dividend total
 *   2. Paid       — bank journals around the payment date that debit Dividends Payable;
 *                   money out of the bank                          → expect the NET to shareholders
 *   3. Tax paid   — bank journals after payment that debit Dividends Tax Payable;
 *                   money out of the bank                          → expect the Dividends Tax
 *
 * Accounts come from Leo account ROLES (dividends_payable / dividends_tax_payable,
 * migration 208). If a role is not set, checks 2 and 3 fall back to bank lines whose
 * description mentions dividends (shown as "possible", never as a match).
 * Reversed entries count net (an entry reversed in the window drops out).
 *
 * Access follows the invitation rule (shared/services/clientAccess.js): super users and the
 * practice owner see every client's books; other practice staff only clients they are invited to.
 * ============================================================================
 */

const TOL = 0.01;
const r2 = v => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const STEP_ORDER = ['declared', 'resolution_signed', 'paid_to_shareholders', 'return_submitted', 'tax_paid', 'completed'];
const reached = (status, step) => STEP_ORDER.indexOf(status) >= STEP_ORDER.indexOf(step);

const DIV_PAY_RE = /divid/i;
const DIV_TAX_RE = /(dividend|dividende)\s*-?\s*(withholding\s*)?(tax|belasting)|\bdwt\b|\bdtr0?1\b/i;

/** The windows each check looks in (pure). */
function windows(div) {
  const paidRef = div.paid_date || div.payment_date;
  return {
    declared: { from: addDays(div.declaration_date, -31), to: addDays(div.declaration_date, 31) },
    paid: { from: addDays(paidRef, -15), to: addDays(paidRef, 31) },
    tax: { from: addDays(paidRef, -15), to: addDays(div.due_date, 31) },
  };
}

/**
 * Per journal: totals on the accounts that matter. Reversal pairs that are both present drop out.
 * @param {Array} rows  journal lines: { id, date, reference, description, status, reversal_of_journal_id, account_id, debit, credit }
 */
function summariseJournals(rows, ids) {
  const byId = new Map();
  for (const r of rows) {
    let j = byId.get(r.id);
    if (!j) {
      j = { id: r.id, date: String(r.date).slice(0, 10), reference: r.reference || '', description: r.description || '',
        status: r.status, reversal_of: r.reversal_of_journal_id || null, isBank: false, pay: 0, dt: 0, bankOut: 0 };
      byId.set(r.id, j);
    }
    const net = (Number(r.credit) || 0) - (Number(r.debit) || 0);       // credit − debit
    const acc = Number(r.account_id);
    if (ids.payableId && acc === Number(ids.payableId)) j.pay += net;
    if (ids.dtId && acc === Number(ids.dtId)) j.dt += net;
    if (ids.bankIds.has(acc)) { j.isBank = true; j.bankOut += net; }
  }
  const list = [...byId.values()];
  const drop = new Set();
  for (const j of list) {
    const orig = j.reversal_of && byId.get(Number(j.reversal_of));
    if (orig && orig.status === 'reversed') { drop.add(j.id); drop.add(orig.id); }
  }
  return list.filter(j => !drop.has(j.id)).map(j => ({ ...j, pay: r2(j.pay), dt: r2(j.dt), bankOut: r2(j.bankOut) }));
}

const inWin = (j, w) => j.date >= w.from && j.date <= w.to;
const jRef = (j, amount) => ({ journal_id: j.id, date: j.date, reference: j.reference, description: j.description, amount: r2(amount) });

function verdict(found, expected, entries, stepReached, extra) {
  const diff = r2(found - expected);
  let status;
  if (!entries.length) status = stepReached ? 'missing' : 'waiting';
  else status = Math.abs(diff) < TOL ? 'match' : 'difference';
  return { status, expected: r2(expected), found: r2(found), difference: entries.length ? diff : null, entries, ...(extra || {}) };
}

/**
 * Pure: the three checks.
 * @param {object} div       Firmflow dividend (dates YYYY-MM-DD, amounts numbers)
 * @param {Array}  journals  output of summariseJournals (role-based)
 * @param {Array}  fallback  output of summariseJournals for bank journals found by description
 * @param {{payableId, dtId}} ids
 */
function evaluate(div, journals, fallback, ids) {
  const w = windows(div);
  const totalTax = Number(div.total_tax) || 0;
  const taxExpected = div.tax_paid_amount != null ? Number(div.tax_paid_amount) : totalTax;

  // 1. declared
  let declared;
  if (!ids.payableId) {
    declared = { status: 'not_set_up', expected: r2(div.total_amount), found: null, difference: null, entries: [],
      message: 'Leo has no Dividends Payable account set for this client (Chart of Accounts → Account roles).' };
  } else {
    const es = journals.filter(j => !j.isBank && inWin(j, w.declared) && Math.abs(j.pay + j.dt) >= TOL);
    declared = verdict(es.reduce((s, j) => s + j.pay + j.dt, 0), Number(div.total_amount), es.map(j => jRef(j, j.pay + j.dt)), true);
  }

  // 2. paid to shareholders (net)
  let paid;
  const paidReached = reached(div.status, 'paid_to_shareholders');
  if (ids.payableId) {
    const es = journals.filter(j => j.isBank && inWin(j, w.paid) && j.pay <= -TOL);
    paid = verdict(es.reduce((s, j) => s + j.bankOut, 0), Number(div.total_net), es.map(j => jRef(j, j.bankOut)), paidReached);
  } else {
    const es = fallback.filter(j => j.isBank && inWin(j, w.paid) && j.bankOut >= TOL && DIV_PAY_RE.test(j.description) && !DIV_TAX_RE.test(j.description));
    paid = verdict(es.reduce((s, j) => s + j.bankOut, 0), Number(div.total_net), es.map(j => jRef(j, j.bankOut)), paidReached,
      { by_description: true });
    if (paid.status === 'match' || paid.status === 'difference') paid.status = 'possible';
  }

  // 3. Dividends Tax paid to SARS
  let taxPaid;
  const taxReached = reached(div.status, 'tax_paid');
  if (totalTax < TOL && taxExpected < TOL) {
    taxPaid = { status: 'not_needed', expected: 0, found: null, difference: null, entries: [], message: 'No Dividends Tax on this dividend (all shareholders exempt).' };
  } else if (ids.dtId) {
    const es = journals.filter(j => j.isBank && inWin(j, w.tax) && j.dt <= -TOL);
    taxPaid = verdict(es.reduce((s, j) => s + j.bankOut, 0), taxExpected, es.map(j => jRef(j, j.bankOut)), taxReached);
  } else {
    const es = fallback.filter(j => j.isBank && inWin(j, w.tax) && j.bankOut >= TOL && DIV_TAX_RE.test(j.description));
    taxPaid = verdict(es.reduce((s, j) => s + j.bankOut, 0), taxExpected, es.map(j => jRef(j, j.bankOut)), taxReached,
      { by_description: true });
    if (taxPaid.status === 'match' || taxPaid.status === 'difference') taxPaid.status = 'possible';
  }

  const all = [declared, paid, taxPaid];
  const overall = all.some(c => c.status === 'missing' || c.status === 'difference') ? 'attention'
    : all.every(c => ['match', 'not_needed'].includes(c.status)) ? 'reconciled'
    : 'partial';
  return { overall, windows: w, checks: { declared, paid, tax_paid: taxPaid } };
}

// ── database part ────────────────────────────────────────────────────────────

/** Is this user allowed to read the client's books through this practice? */
async function canReadClientBooks(supabase, user, practiceId, ecoClientId) {
  if (user && (user.isSuperAdmin || user.isGlobalAdmin)) return true;
  const { isOwnerRole } = require('../../../shared/services/clientAccess');
  const uid = user && (user.userId || user.id);
  if (!uid) return false;
  const { data: m } = await supabase.from('user_company_access').select('role')
    .eq('user_id', uid).eq('company_id', practiceId).eq('is_active', true).maybeSingle();
  if (!m) return false;
  if (isOwnerRole(m.role)) return true;
  const { data: inv } = await supabase.from('user_client_access').select('id')
    .eq('user_id', uid).eq('company_id', practiceId).eq('eco_client_id', ecoClientId).limit(1);
  return !!(inv && inv.length);
}

/**
 * Run the check for one dividend.
 * @returns {{ linked:boolean, status?, message?, leo_company_id?, roles?, overall?, checks? }}
 */
async function reconcile({ db, supabase, user, practiceId, dividend, ecoClientId }) {
  if (!ecoClientId) {
    return { linked: false, status: 'not_linked', message: 'This client is not on Ledger Leo (Firmflow-only client) — there are no books to check.' };
  }
  const { data: link } = await supabase.from('eco_clients').select('id, company_id, client_company_id, is_active')
    .eq('id', ecoClientId).maybeSingle();
  if (!link || !link.client_company_id || Number(link.company_id) !== Number(practiceId) || link.is_active === false) {
    return { linked: false, status: 'not_linked', message: 'This client has no active Ledger Leo company linked to this practice.' };
  }
  if (!(await canReadClientBooks(supabase, user, practiceId, link.id))) {
    return { linked: true, status: 'no_access', message: 'You have not been invited to this client — the practice owner can invite you (ECO Hub → Users → client access).' };
  }
  const leoId = Number(link.client_company_id);

  const { getAccountRoles } = require('../../accounting/services/accountRoles');
  const { roles } = await getAccountRoles(leoId);
  const payable = roles.dividends_payable || null;
  const dtAcc = roles.dividends_tax_payable || null;
  const { rows: banks } = await db.query(
    'SELECT DISTINCT ledger_account_id FROM bank_accounts WHERE company_id = $1 AND ledger_account_id IS NOT NULL', [leoId]);
  const bankIds = new Set(banks.map(b => Number(b.ledger_account_id)));
  const ids = { payableId: payable ? payable.id : null, dtId: dtAcc ? dtAcc.id : null, bankIds };

  const w = windows(dividend);
  const from = [w.declared.from, w.paid.from, w.tax.from].sort()[0];
  const to = [w.declared.to, w.paid.to, w.tax.to].sort().slice(-1)[0];
  const lineCols = `j.id, j.date::text AS date, j.reference, j.description, j.status, j.reversal_of_journal_id,
                    jl.account_id, jl.debit, jl.credit`;

  let journals = [];
  const roleIds = [ids.payableId, ids.dtId].filter(Boolean);
  if (roleIds.length) {
    const { rows } = await db.query(
      `SELECT ${lineCols} FROM journals j JOIN journal_lines jl ON jl.journal_id = j.id
        WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date BETWEEN $2 AND $3
          AND j.id IN (SELECT jl2.journal_id FROM journal_lines jl2 WHERE jl2.account_id = ANY($4::int[]))
        ORDER BY j.date, j.id`, [leoId, from, to, roleIds]);
    journals = summariseJournals(rows, ids);
  }
  let fallback = [];
  if ((!ids.payableId || !ids.dtId) && bankIds.size) {
    const { rows } = await db.query(
      `SELECT ${lineCols} FROM journals j JOIN journal_lines jl ON jl.journal_id = j.id
        WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date BETWEEN $2 AND $3
          AND (j.description ~* 'divid|\\mdwt\\M|dtr0?1' OR j.reference ~* 'divid|\\mdwt\\M')
          AND j.id IN (SELECT jl2.journal_id FROM journal_lines jl2 WHERE jl2.account_id = ANY($4::int[]))
        ORDER BY j.date, j.id
        LIMIT 2000`, [leoId, from, to, [...bankIds]]);
    fallback = summariseJournals(rows, ids);
  }

  const result = evaluate(dividend, journals, fallback, ids);
  return {
    linked: true, status: 'checked', leo_company_id: leoId,
    roles: {
      dividends_payable: payable ? { code: payable.code, name: payable.name } : null,
      dividends_tax_payable: dtAcc ? { code: dtAcc.code, name: dtAcc.name } : null,
    },
    ...result,
  };
}

module.exports = { windows, summariseJournals, evaluate, canReadClientBooks, reconcile, DIV_TAX_RE, DIV_PAY_RE };
