/**
 * ============================================================================
 * Party statement — one itemized subledger statement for customers and suppliers
 * ============================================================================
 * Shared by customer-statements.js and supplier-statements.js (audit R8,
 * 2026-11-30). Before this, both routes duplicated "invoices minus payments"
 * and left out posted credit notes, so a customer's statement overstated what
 * they owed; the supplier side also counted VOIDED supplier invoices.
 *
 * Movements:
 *   invoice      +  (customer: not draft/void/cancelled; supplier: same)
 *   credit_note  −  (status 'posted' — a voided credit note's GL is reversed, a
 *                    draft never posted; supplier credit notes since migration 203)
 *   payment      −  (not reversed — a reversed payment never happened)
 *
 *   historical   ± (migration 209, services/historicalPartyDocs.js): old invoices /
 *                  receipts / credit notes / adjustments imported for a client that
 *                  moved to Leo — sub-ledger history only, never in the GL (the TB
 *                  opening carries the total). Own lines, flagged historical: true;
 *                  a historical receipt shows as 'payment'.
 *
 * Not included (tracked follow-ups, see SESSION_HANDOFF_2026-11-30-r8-r9.md):
 *   - manual journals on the AR/AP control account (write-offs etc.): journal
 *     lines carry no customer/supplier, so they cannot be itemized per party.
 *     The control-account reconciliation (reports.js) shows that difference.
 * ============================================================================
 */
const { supabase } = require('../../../config/database');
const { loadActiveDocs } = require('./historicalPartyDocs');

const round2 = (n) => Math.round(n * 100) / 100;
const EXCLUDED_INVOICE_STATUSES = '("draft","void","cancelled")';

const PARTY = {
  customer: {
    partyTable: 'customers', partyColumn: 'customer_id',
    invoiceTable: 'customer_invoices', paymentTable: 'customer_payments',
    creditNoteTable: 'customer_credit_notes',
  },
  supplier: {
    partyTable: 'suppliers', partyColumn: 'supplier_id',
    invoiceTable: 'supplier_invoices', paymentTable: 'supplier_payments',
    creditNoteTable: 'supplier_credit_notes', // migration 203
  },
};

async function rows(query) {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data || [];
}

/**
 * Pure: turn documents into { openingBalance, movements, closingBalance }.
 * Exported for tests.
 */
const HISTORICAL_TYPE = { invoice: 'invoice', receipt: 'payment', credit_note: 'credit_note', adjustment: 'adjustment' };

function assembleStatement({ invoices, creditNotes, payments, historical }, periodStart, periodEnd) {
  const docs = [];
  for (const h of historical || []) {
    docs.push({ date: h.date, type: HISTORICAL_TYPE[h.type] || 'adjustment', reference: h.reference || h.description || 'Historical',
      amount: parseFloat(h.amount) || 0, historical: true });
  }
  for (const inv of invoices || []) {
    docs.push({ date: inv.date, type: 'invoice', reference: inv.invoice_number, amount: parseFloat(inv.total_amount) || 0 });
  }
  for (const cn of creditNotes || []) {
    docs.push({ date: cn.credit_note_date, type: 'credit_note', reference: cn.credit_note_number || `Credit note #${cn.id}`, amount: -(parseFloat(cn.total_inc_vat) || 0) });
  }
  for (const p of payments || []) {
    docs.push({ date: p.payment_date, type: 'payment', reference: p.reference || `Payment #${p.id}`, amount: -(parseFloat(p.amount) || 0) });
  }

  let openingBalance = 0;
  const events = [];
  for (const d of docs) {
    if (!d.date) continue;
    const date = String(d.date).slice(0, 10);
    if (date < periodStart) openingBalance += d.amount;
    else if (date <= periodEnd) events.push({ ...d, date });
  }
  openingBalance = round2(openingBalance);

  // Same day: invoices first, then adjustments, credit notes, payments — stable reading order.
  const order = { invoice: 0, adjustment: 1, credit_note: 2, payment: 3 };
  events.sort((a, b) => a.date.localeCompare(b.date) || order[a.type] - order[b.type]);

  let running = openingBalance;
  const movements = events.map(e => {
    running = round2(running + e.amount);
    return { ...e, runningBalance: running };
  });

  return { openingBalance, movements, closingBalance: movements.length ? running : openingBalance };
}

/**
 * Build the statement for one party. Returns null when the party is not found
 * in this company (tenant guard).
 * @param {'customer'|'supplier'} kind
 */
async function buildPartyStatement(kind, companyId, partyId, periodStart, periodEnd) {
  const cfg = PARTY[kind];
  if (!cfg) throw new Error(`Unknown statement party: ${kind}`);

  const { data: party, error: partyErr } = await supabase
    .from(cfg.partyTable)
    .select('id, name, email, vat_number')
    .eq('id', partyId)
    .eq('company_id', companyId)
    .maybeSingle();
  if (partyErr) throw new Error(partyErr.message);
  if (!party) return null;

  const [invoices, payments, creditNotes, historical] = await Promise.all([
    rows(supabase.from(cfg.invoiceTable)
      .select('id, invoice_number, date, total_amount, status')
      .eq('company_id', companyId)
      .eq(cfg.partyColumn, partyId)
      .not('status', 'in', EXCLUDED_INVOICE_STATUSES)),
    rows(supabase.from(cfg.paymentTable)
      .select('id, payment_date, amount, reference, is_reversed')
      .eq('company_id', companyId)
      .eq(cfg.partyColumn, partyId)
      .neq('is_reversed', true)),
    cfg.creditNoteTable
      ? rows(supabase.from(cfg.creditNoteTable)
          .select('id, credit_note_number, credit_note_date, total_inc_vat, status')
          .eq('company_id', companyId)
          .eq(cfg.partyColumn, partyId)
          .eq('status', 'posted'))
      : Promise.resolve([]),
    loadActiveDocs(companyId, kind, partyId),
  ]);

  return { party, ...assembleStatement({ invoices, creditNotes, payments, historical }, periodStart, periodEnd) };
}

/** Label for a movement type — used by the statement PDF. */
function movementLabel(type) {
  return type === 'invoice' ? 'Invoice' : type === 'credit_note' ? 'Credit Note' : type === 'adjustment' ? 'Adjustment' : 'Payment';
}

module.exports = { buildPartyStatement, assembleStatement, movementLabel };
