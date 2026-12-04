'use strict';
/**
 * South African banks + universal (EFT) branch codes — one list for Ledger Leo
 * (company Banking Details form, invoice/quote/statement PDFs). 2026-12-04.
 *
 * `value` is what is stored in companies.bank_name. The first seven values are
 * the ones the Company page always stored (absa, fnb, …) — never rename them.
 * Paytime / ECO Hub let people TYPE a bank name, so stored values can also be
 * free text ("Capitec Business"): find() matches a value or a label, and
 * label() prints free text unchanged.
 *
 * Codes checked 2026-12-04:
 *  - accounter.co.za "South African Bank Branch Codes (Universal)" (updated
 *    2026-11-04; each code read on the bank's own site/documents): Absa, Capitec,
 *    FNB, Nedbank, Standard Bank, Discovery Bank.
 *  - Peach Payments "List Of Universal Branch Codes - SA" (2024-06-12): all of
 *    the above agree, plus Capitec Business (450105 — NOT Capitec's 470010; the
 *    former Mercantile Bank), Investec, African Bank, TymeBank, Bidvest, Bank Zero,
 *    Access Bank, Sasfin, Grindrod.
 * A branch code the user typed that is not a universal code (an older branch-
 * specific code on their own account) is theirs and is never overwritten.
 */

const BANKS = [
  { value: 'absa',             label: 'ABSA',                      code: '632005' },
  { value: 'fnb',              label: 'FNB (First National Bank)', code: '250655' },
  { value: 'nedbank',          label: 'Nedbank',                   code: '198765' },
  { value: 'standard',         label: 'Standard Bank',             code: '051001' },
  { value: 'capitec',          label: 'Capitec',                   code: '470010' },
  { value: 'capitec_business', label: 'Capitec Business',          code: '450105', accountType: 'business' },
  { value: 'investec',         label: 'Investec',                  code: '580105' },
  { value: 'african',          label: 'African Bank',              code: '430000' },
  { value: 'discovery',        label: 'Discovery Bank',            code: '679000' },
  { value: 'tymebank',         label: 'TymeBank',                  code: '678910' },
  { value: 'bidvest',          label: 'Bidvest Bank',              code: '462005' },
  { value: 'bank_zero',        label: 'Bank Zero',                 code: '888000' },
  { value: 'access',           label: 'Access Bank',               code: '410105' },
  { value: 'sasfin',           label: 'Sasfin Bank',               code: '683000' },
  { value: 'grindrod',         label: 'Grindrod Bank',             code: '584000' },
  { value: 'other',            label: 'Other',                     code: null },
];

const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** The bank for a stored value or a typed name ("Capitec Business", "FNB"), or null. */
function find(v) {
  const n = norm(v);
  if (!n) return null;
  return BANKS.find(b => norm(b.value) === n || norm(b.label) === n) ||
    BANKS.find(b => b.value !== 'other' && norm(b.label.replace(/\s*\(.*\)$/, '')) === n) || null;
}

/** What prints on an invoice: the bank's name, free text as typed, '' for nothing / "other". */
function label(v) {
  if (v == null || String(v).trim() === '') return '';
  const b = find(v);
  if (!b) return String(v).trim();
  return b.value === 'other' ? '' : b.label;
}

const UNIVERSAL = new Set(BANKS.filter(b => b.code).map(b => b.code));
const isUniversalCode = code => UNIVERSAL.has(String(code || '').trim());

/**
 * Banking details print on invoices only with a bank AND an account number.
 * @returns {string|null} why they will not print, or null when complete / fully empty
 */
function incompleteWarning(bankName, accountNumber) {
  const hasBank = !!label(bankName) || norm(bankName) === 'other';
  const hasAcc = String(accountNumber || '').trim() !== '';
  if (hasBank === hasAcc) return null;
  return hasBank
    ? 'Add the account number — banking details only print on invoices when the bank and the account number are both filled in.'
    : 'Choose the bank — banking details only print on invoices when the bank and the account number are both filled in.';
}

module.exports = { BANKS, find, label, isUniversalCode, incompleteWarning };
