'use strict';

/**
 * ============================================================================
 * Bank line ↔ supplier payment / customer receipt link (2026-12-09)
 * ============================================================================
 * Ruan: "bou die knoppie" — a bank line can be recorded as a supplier payment or a customer
 * receipt from the Bank screen. Before this there was no correct way:
 *   - Suppliers/Customers → Record Payment settled the invoices but left the bank line
 *     unmatched (allocating it later credited the bank twice);
 *   - Bank → allocate to the control account matched the line but settled no invoice
 *     (control account ≠ sub-ledger).
 *
 * The link reuses the existing bank model: the line is 'matched' with
 * matched_entity_type = 'JOURNAL' and matched_entity_id = the payment's own GL journal
 * (DR AP / CR Bank, or DR Bank / CR AR). So the bank recon, the Reviewed tab and the
 * unallocated report keep working unchanged, and no new column is needed.
 *
 * Rules kept here so every caller applies the same ones:
 *   - only an UNMATCHED line of this company, with the right direction (supplier = money out,
 *     customer = money in), the same amount, and the payment posts to that bank account's ledger;
 *   - a line linked to a payment may not be unallocated / deleted on the Bank screen — the payment
 *     must be voided (that reverses its journal AND settles the invoices back);
 *   - voiding the payment frees the line again (unless the line is reconciled — then unreconcile first).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function fail(status, error, errorCode) {
  const e = new Error(error); e.statusCode = status; e.errorCode = errorCode; return e;
}

/**
 * Check a bank line can carry this payment. Throws (statusCode set) when it cannot.
 * @param {'supplier'|'customer'} kind
 * @returns {Promise<{id, date, amount, description, ledgerAccountId}>}
 */
async function checkBankLine(companyId, bankTransactionId, { kind, amount, bankLedgerAccountId }) {
  const id = parseInt(bankTransactionId, 10);
  if (!id) throw fail(400, 'Invalid bank transaction', 'BANK_LINE_INVALID');
  const { data: txn, error } = await supabase
    .from('bank_transactions')
    .select('id, date, amount, description, status, bank_accounts!bank_account_id(ledger_account_id)')
    .eq('id', id).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!txn) throw fail(404, 'Bank transaction not found', 'BANK_LINE_NOT_FOUND');
  if (txn.status !== 'unmatched') throw fail(409, 'This bank line is already allocated', 'BANK_LINE_ALREADY_ALLOCATED');
  const amt = Number(txn.amount);
  if (kind === 'supplier' && !(amt < 0)) throw fail(422, 'A supplier payment needs a money-out bank line', 'BANK_LINE_DIRECTION');
  if (kind === 'customer' && !(amt > 0)) throw fail(422, 'A customer receipt needs a money-in bank line', 'BANK_LINE_DIRECTION');
  if (Math.abs(r2(Math.abs(amt)) - r2(amount)) > 0.005) {
    throw fail(422, `The payment amount (${r2(amount).toFixed(2)}) must equal the bank line (${r2(Math.abs(amt)).toFixed(2)})`, 'BANK_LINE_AMOUNT');
  }
  const ledger = txn.bank_accounts && txn.bank_accounts.ledger_account_id;
  if (!ledger) throw fail(422, 'This bank account has no linked ledger account (Bank Accounts → edit)', 'BANK_LINE_NO_LEDGER');
  if (parseInt(bankLedgerAccountId, 10) !== Number(ledger)) {
    throw fail(422, 'The payment must be paid from / into the same bank account as the bank line', 'BANK_LINE_LEDGER');
  }
  return { id: txn.id, date: txn.date, amount: amt, description: txn.description, ledgerAccountId: Number(ledger) };
}

/**
 * Mark the line matched to the payment's journal. Conditional on the line still being
 * unmatched, so two people cannot both settle the same line.
 * @returns {Promise<boolean>} false when someone else took the line in the meantime
 */
async function linkBankLine(companyId, bankTransactionId, journalId, userId, { kind, controlAccountId, controlAccountName }) {
  const now = new Date().toISOString();
  const { data, error } = await supabase.from('bank_transactions').update({
    status: 'matched',
    matched_entity_type: 'JOURNAL',
    matched_entity_id: journalId,
    matched_by_user_id: userId || null,
    matched_at: now,
    updated_at: now,
    allocated_account_id: controlAccountId || null,
    allocation_type: kind === 'supplier' ? 'supplier' : 'customer',
    allocated_account_name: controlAccountName || null,
    vat_setting_id: null,
    allocation_source: 'manual'
  }).eq('id', parseInt(bankTransactionId, 10)).eq('company_id', companyId).eq('status', 'unmatched').select('id');
  if (error) throw new Error(error.message);
  return !!(data && data.length);
}

/** The live (not reversed) supplier payment or customer receipt that owns this journal, if any. */
async function partyPaymentForJournal(companyId, journalId) {
  if (!journalId) return null;
  const [sp, cp] = await Promise.all([
    supabase.from('supplier_payments').select('id, is_reversed').eq('company_id', companyId).eq('journal_id', journalId).maybeSingle(),
    supabase.from('customer_payments').select('id, is_reversed').eq('company_id', companyId).eq('journal_id', journalId).maybeSingle()
  ]);
  if (sp.data && !sp.data.is_reversed) return { kind: 'supplier', id: sp.data.id };
  if (cp.data && !cp.data.is_reversed) return { kind: 'customer', id: cp.data.id };
  return null;
}

/** Message used wherever the Bank screen would otherwise reverse a payment's journal. */
function linkedPaymentMessage(p) {
  return p.kind === 'supplier'
    ? `This bank line is supplier payment #${p.id}. Void the payment on the Suppliers page instead — that also settles the invoices back and frees this line.`
    : `This bank line is customer receipt #${p.id}. Void the receipt on the Customers page instead — that also re-opens the invoices and frees this line.`;
}

/** Bank line linked to a journal (for the void routes). */
async function bankLineForJournal(companyId, journalId) {
  if (!journalId) return null;
  const { data, error } = await supabase.from('bank_transactions')
    .select('id, status').eq('company_id', companyId).eq('matched_entity_type', 'JOURNAL').eq('matched_entity_id', journalId).maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}

/** After a payment is voided (its journal reversed): put its bank line back to unmatched. */
async function freeBankLine(companyId, bankTransactionId) {
  const { error } = await supabase.from('bank_transactions').update({
    status: 'unmatched', matched_entity_type: null, matched_entity_id: null, matched_by_user_id: null,
    reconciled_at: null, allocated_account_id: null, allocation_type: null, allocated_account_name: null,
    allocation_source: null, vat_setting_id: null, updated_at: new Date().toISOString()
  }).eq('id', bankTransactionId).eq('company_id', companyId).eq('status', 'matched');
  if (error) throw new Error(error.message);
}

module.exports = { checkBankLine, linkBankLine, partyPaymentForJournal, linkedPaymentMessage, bankLineForJournal, freeBankLine };
