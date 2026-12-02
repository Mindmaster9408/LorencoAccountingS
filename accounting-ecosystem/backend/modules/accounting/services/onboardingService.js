'use strict';

/**
 * ============================================================================
 * Ledger Leo — guided setup ("Getting started")
 * ============================================================================
 * Sellable blocker (CLAUDE.md Part J, 2026-12-01): a new client must be able to
 * get Leo ready alone. Six steps, in the order a bookkeeper would do them:
 *
 *   1. company           company name, financial year end, contact e-mail
 *   2. vat               registered (VAT number + cycle + VAT rates) — or a
 *                        conscious "we are not VAT registered"
 *   3. chart             a chart of accounts + all four account roles resolved
 *                        (debtors/creditors control, VAT input/output)
 *   4. bank              at least one bank account linked to a ledger account
 *   5. opening_balances  a finalised opening-balance batch — or "new business"
 *   6. invoicing         address, e-mail and banking details that print on
 *                        invoices — or "we do not invoice from Leo"
 *
 * Progress is NEVER stored: every status is computed from the real data, so it
 * cannot drift. Only a conscious "does not apply" answer is stored
 * (leo_setup_decisions, migration 200). A read error makes the whole status
 * call fail — a step is never shown as "done" on a guess.
 * ============================================================================
 */

const db = () => require('../../../config/database').supabase;
const { getAccountRoles } = require('./accountRoles');

// step → the "does not apply" answers it accepts (mirrors the migration CHECK)
const DECISIONS = Object.freeze({
  vat: Object.freeze({ not_registered: 'We are not VAT registered' }),
  opening_balances: Object.freeze({
    new_business: 'New business — nothing to bring over',
    entered_by_journal: 'Already entered with a journal',
  }),
  invoicing: Object.freeze({ not_used: 'We do not send invoices from Leo' }),
});

/** The answer buttons for a step: [{ value, label, chosen }] */
function decisionOptions(step, decisions) {
  const chosen = decisions[step] && decisions[step].decision;
  return Object.entries(DECISIONS[step]).map(([value, label]) => ({ value, label, chosen: chosen === value }));
}

const STEP_ORDER = ['company', 'vat', 'chart', 'bank', 'opening_balances', 'invoicing'];

const blank = v => v === null || v === undefined || String(v).trim() === '';

function isMissingTable(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42P01' || error.code === 'PGRST205' || (/leo_setup_decisions/.test(msg) && /does not exist|schema cache/i.test(msg));
}

/**
 * Pure: decide every step from the collected facts. Exported for tests.
 * @param {object} f facts (see collectFacts)
 * @returns {{ steps: object[], summary: { done:number, total:number, complete:boolean, nextStep:string|null } }}
 */
function decideSteps(f) {
  const c = f.company || {};
  const decisions = f.decisions || {};
  const steps = [];

  // 1. Company details ────────────────────────────────────────────────────────
  {
    const missing = [];
    if (blank(c.company_name)) missing.push('Company name');
    if (blank(c.financial_year_end)) missing.push('Financial year end');
    if (blank(c.contact_email) && blank(c.email)) missing.push('Contact e-mail');
    const recommended = [];
    if (blank(c.registration_number)) recommended.push('Registration number (if registered with CIPC)');
    steps.push({
      key: 'company',
      title: 'Company details',
      why: 'Your financial year end drives every report and the year-end close; your name and e-mail appear on everything you send.',
      status: missing.length ? 'todo' : 'done',
      missing, recommended,
      link: '/accounting/company.html',
      action: 'Open company details',
    });
  }

  // 2. VAT ─────────────────────────────────────────────────────────────────────
  {
    const missing = [];
    let status;
    let detail = null;
    if (c.is_vat_registered) {
      if (blank(c.vat_number)) missing.push('VAT number');
      if (blank(c.vat_period)) missing.push('VAT cycle (monthly / bi-monthly …)');
      if (!f.vatRateCount) missing.push('VAT rates (one click: "Set up VAT rates")');
      status = missing.length ? 'todo' : 'done';
      if (!missing.length) detail = `VAT registered — ${c.vat_number}, ${c.vat_period}.`;
    } else if (decisions.vat) {
      status = 'skipped';
      detail = 'Not VAT registered (confirmed). If you register later, switch VAT on under company details.';
    } else {
      status = 'todo';
      missing.push('Tell Leo whether the company is VAT registered');
    }
    steps.push({
      key: 'vat',
      title: 'VAT',
      why: 'Decides whether invoices and bank allocations carry VAT and whether Leo prepares your VAT201.',
      status, missing, detail,
      link: '/accounting/company.html',
      action: 'Set VAT details',
      decisions: c.is_vat_registered ? [] : decisionOptions('vat', decisions),
      canSeedVatRates: !!c.is_vat_registered && !f.vatRateCount,
    });
  }

  // 3. Chart of accounts ───────────────────────────────────────────────────────
  {
    const missing = [];
    if (!f.accountCount) {
      missing.push('Choose a chart of accounts');
    } else {
      for (const w of (f.roleWarnings || [])) missing.push(w);
    }
    steps.push({
      key: 'chart',
      title: 'Chart of accounts',
      why: 'Every transaction is posted to an account. Start from the standard chart and add your own accounts later.',
      status: missing.length ? 'todo' : 'done',
      missing,
      detail: f.accountCount ? `${f.accountCount} accounts.` : null,
      link: '/accounting/accounts.html',
      action: f.accountCount ? 'Open chart of accounts' : 'Choose a chart',
      canProvisionDefault: !f.accountCount,
    });
  }

  // 4. Bank account ────────────────────────────────────────────────────────────
  {
    const missing = [];
    if (!f.bankAccountCount) missing.push('Add your business bank account');
    else if (!f.linkedBankAccountCount) missing.push('Link your bank account to a ledger account (edit it on the Bank page)');
    steps.push({
      key: 'bank',
      title: 'Bank account',
      why: 'Import bank statements and allocate them — that is where most of your bookkeeping happens.',
      status: missing.length ? 'todo' : 'done',
      missing,
      detail: f.bankAccountCount ? `${f.bankAccountCount} bank account(s).` : null,
      link: f.bankAccountCount ? '/accounting/bank.html' : '/accounting/bank.html?setup=add-bank-account',
      action: f.bankAccountCount ? 'Open bank' : 'Add bank account',
      blockedBy: f.accountCount ? null : 'chart',
    });
  }

  // 5. Opening balances ────────────────────────────────────────────────────────
  {
    const missing = [];
    let status;
    let detail = null;
    if (f.openingFinalizedCount) {
      status = 'done';
      detail = 'Opening balances finalised.';
    } else if (f.openingOpenCount) {
      status = 'in_progress';
      missing.push('Finish and finalise the opening-balance batch you started');
    } else if (decisions.opening_balances) {
      status = 'skipped';
      detail = decisions.opening_balances.decision === 'entered_by_journal'
        ? 'Opening balances were entered with a journal (confirmed).'
        : 'New business — no opening balances (confirmed).';
    } else {
      status = 'todo';
      missing.push('Enter the balances from your previous system or accountant (trial balance at your start date)');
    }
    steps.push({
      key: 'opening_balances',
      title: 'Opening balances',
      why: 'Brings over what the business owned and owed on the day you start in Leo, so your balance sheet is right.',
      status, missing, detail,
      link: '/accounting/opening-balances.html',
      action: f.openingOpenCount ? 'Continue opening balances' : 'Enter opening balances',
      decisions: (f.openingFinalizedCount || f.openingOpenCount) ? [] : decisionOptions('opening_balances', decisions),
      blockedBy: f.accountCount ? null : 'chart',
    });
  }

  // 6. Invoice details ─────────────────────────────────────────────────────────
  {
    const missing = [];
    if (blank(c.address_street) || blank(c.address_city)) missing.push('Business address (street + city)');
    if (blank(c.contact_email) && blank(c.email)) missing.push('Contact e-mail');
    if (blank(c.bank_name) || blank(c.bank_account_number)) missing.push('Banking details for customers to pay into');
    const ready = missing.length === 0;
    let status;
    let detail = null;
    if (ready) status = 'done';
    else if (decisions.invoicing) { status = 'skipped'; detail = 'Not invoicing from Leo (confirmed).'; }
    else status = 'todo';
    steps.push({
      key: 'invoicing',
      title: 'Invoice details',
      why: 'Your address, e-mail and banking details print on every invoice, quote and statement, so customers know where to pay.',
      status, missing: status === 'skipped' ? [] : missing, detail,
      link: '/accounting/company.html',
      action: 'Add invoice details',
      decisions: ready ? [] : decisionOptions('invoicing', decisions),
    });
  }

  const finished = s => s.status === 'done' || s.status === 'skipped';
  const done = steps.filter(finished).length;
  const next = steps.find(s => !finished(s));
  return {
    steps,
    summary: { done, total: steps.length, complete: done === steps.length, nextStep: next ? next.key : null },
  };
}

/** Collect the facts for one company. Throws on any real DB error (fail closed). */
async function collectFacts(companyId) {
  if (!companyId) throw new Error('No company selected');
  const supabase = db();
  const count = (table, build) => build(supabase.from(table).select('id', { count: 'exact', head: true }).eq('company_id', companyId));

  const [company, accounts, vatRates, banks, linkedBanks, obDone, obOpen, decisions] = await Promise.all([
    supabase.from('companies')
      .select('id, company_name, financial_year_end, contact_email, email, registration_number, is_vat_registered, vat_number, vat_period, address_street, address_city, bank_name, bank_account_number')
      .eq('id', companyId).maybeSingle(),
    count('accounts', q => q.eq('is_active', true)),
    count('vat_settings', q => q.eq('is_active', true)),
    count('bank_accounts', q => q.eq('is_active', true)),
    count('bank_accounts', q => q.eq('is_active', true).not('ledger_account_id', 'is', null)),
    count('opening_balance_batches', q => q.eq('status', 'finalized')),
    count('opening_balance_batches', q => q.in('status', ['draft', 'validated'])),
    supabase.from('leo_setup_decisions').select('step, decision, reason, decided_at').eq('company_id', companyId),
  ]);

  for (const r of [company, accounts, vatRates, banks, linkedBanks, obDone, obOpen]) {
    if (r.error) throw new Error(r.error.message);
  }
  if (!company.data) throw new Error('Company not found');
  // Migration 200 not run yet → no decisions, never a crash
  if (decisions.error && !isMissingTable(decisions.error)) throw new Error(decisions.error.message);

  let roleWarnings = [];
  if (accounts.count) roleWarnings = (await getAccountRoles(companyId)).warnings;

  const decisionMap = {};
  for (const d of (decisions.error ? [] : decisions.data || [])) decisionMap[d.step] = d;

  return {
    company: company.data,
    accountCount: accounts.count || 0,
    roleWarnings,
    vatRateCount: vatRates.count || 0,
    bankAccountCount: banks.count || 0,
    linkedBankAccountCount: linkedBanks.count || 0,
    openingFinalizedCount: obDone.count || 0,
    openingOpenCount: obOpen.count || 0,
    decisions: decisionMap,
    decisionsAvailable: !decisions.error,
  };
}

async function getStatus(companyId) {
  const facts = await collectFacts(companyId);
  const result = decideSteps(facts);
  return { ...result, decisionsAvailable: facts.decisionsAvailable };
}

function validateDecision(step, decision) {
  if (!Object.prototype.hasOwnProperty.call(DECISIONS, step)) {
    const e = new Error(`Step "${step}" cannot be marked as not applicable.`); e.statusCode = 400; throw e;
  }
  if (typeof decision !== 'string' || !Object.prototype.hasOwnProperty.call(DECISIONS[step], decision)) {
    const e = new Error(`Invalid answer for step "${step}".`); e.statusCode = 400; throw e;
  }
}

async function setDecision(companyId, userId, step, decision, reason) {
  validateDecision(step, decision);
  const cleanReason = blank(reason) ? null : String(reason).trim().slice(0, 500);
  const { data, error } = await db().from('leo_setup_decisions')
    .upsert({ company_id: companyId, step, decision, reason: cleanReason, decided_by_user_id: userId || null, decided_at: new Date().toISOString() },
      { onConflict: 'company_id,step' })
    .select().single();
  if (error) throw new Error(error.message);
  return data;
}

async function clearDecision(companyId, step) {
  if (!Object.prototype.hasOwnProperty.call(DECISIONS, step)) {
    const e = new Error(`Unknown step "${step}".`); e.statusCode = 400; throw e;
  }
  const { data, error } = await db().from('leo_setup_decisions')
    .delete().eq('company_id', companyId).eq('step', step).select();
  if (error) throw new Error(error.message);
  return (data || [])[0] || null;
}

module.exports = { DECISIONS, STEP_ORDER, decideSteps, collectFacts, getStatus, setDecision, clearDecision, validateDecision };
