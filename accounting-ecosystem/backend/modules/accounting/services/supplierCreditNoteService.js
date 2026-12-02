'use strict';

/**
 * ============================================================================
 * Supplier credit notes (Ledger Leo) — migration 203
 * ============================================================================
 * Sellable blocker (CLAUDE.md Part J, 2026-12-01). The supplier-side mirror of
 * customer credit notes (routes/credit-notes.js), with one deliberate addition:
 * a credit note linked to a supplier invoice is APPLIED to it.
 *
 *   draft  → editable; no GL.
 *   posted → GL: DR creditors control (total) / CR each line's account (ex VAT)
 *            / CR VAT input (VAT). If linked to an invoice, applied_amount =
 *            min(total, what is still owed on it) is added to the invoice's
 *            amount_paid ("settled"), so its outstanding drops everywhere
 *            (payment screen, aged creditors, status). The rest is unapplied
 *            credit on the supplier's account (statement, aged creditors,
 *            supplier balance, AP reconciliation).
 *   apply  → (migration 204) unapplied credit of a posted note can be applied to any
 *            open invoice of the same supplier. Every application is a row in
 *            supplier_credit_note_allocations; applied_amount is their sum.
 *   void   → draft: just void. Posted: the applied amount is taken off the
 *            invoice again and the journal is reversed (not deleted).
 *
 * Integrity:
 *   - posted credit notes linked to one invoice may never exceed its total;
 *   - the invoice row is locked (FOR UPDATE) while a credit is applied/removed;
 *   - posting: the journal is posted first (JournalService), then the note +
 *     invoice are updated in ONE transaction; if that fails the journal is
 *     reversed at once (same pattern as customer credit notes);
 *   - void: note + invoice in ONE transaction first, then the reversal; if the
 *     reversal fails, the transaction's changes are put back.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../config/database');
const JournalService = require('./journalService');
const { getRoleAccount, missingRoleMessage } = require('./accountRoles');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const httpError = (status, message, code) => Object.assign(new Error(message), { statusCode: status, code });
const OPEN_INVOICE_STATUSES = ['unpaid', 'part_paid', 'paid'];

// ─── Pure helpers (exported for tests) ───────────────────────────────────────

/** Same VAT maths as supplier invoices (routes/suppliers.js calcLineVAT). */
function calcLineVAT(quantity, unitPrice, vatRate, vatInclusive) {
  const qty = parseFloat(quantity) || 1;
  const price = parseFloat(unitPrice) || 0;
  const parsed = parseFloat(vatRate);
  const rate = isNaN(parsed) ? 15 : parsed;
  const entered = Math.round(qty * price * 10000) / 10000;
  let subtotalExVat, vatAmount, totalIncVat;
  if (vatInclusive) {
    totalIncVat = r2(entered);
    subtotalExVat = r2(entered / (1 + rate / 100));
    vatAmount = r2(totalIncVat - subtotalExVat);
  } else {
    subtotalExVat = r2(entered);
    vatAmount = r2(entered * rate / 100);
    totalIncVat = r2(subtotalExVat + vatAmount);
  }
  return { subtotalExVat, vatAmount, totalIncVat };
}

/** Validate + normalise input lines. Throws 400 on bad input. */
function normaliseLines(lines, vatInclusive) {
  if (!Array.isArray(lines) || lines.length === 0) throw httpError(400, 'At least one line is required');
  if (lines.length > 200) throw httpError(400, 'Too many lines (max 200)');
  const out = lines.map((l, i) => {
    const quantity = l.quantity === undefined || l.quantity === '' ? 1 : parseFloat(l.quantity);
    const unitPrice = parseFloat(l.unitPrice);
    const vatRate = l.vatRate === undefined || l.vatRate === null || l.vatRate === '' ? 15 : parseFloat(l.vatRate);
    if (!Number.isFinite(quantity) || quantity <= 0) throw httpError(400, `Line ${i + 1}: quantity must be more than 0`);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw httpError(400, `Line ${i + 1}: amount must be 0 or more`);
    if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) throw httpError(400, `Line ${i + 1}: VAT rate must be between 0 and 100`);
    const accountId = l.accountId === undefined || l.accountId === null || l.accountId === '' ? null : parseInt(l.accountId, 10);
    if (accountId !== null && !Number.isInteger(accountId)) throw httpError(400, `Line ${i + 1}: invalid account`);
    const v = calcLineVAT(quantity, unitPrice, vatRate, vatInclusive === true);
    return {
      sortOrder: i, accountId,
      description: String(l.description || '').slice(0, 500),
      quantity, unitPrice, vatRate,
      subtotalExVat: v.subtotalExVat, vatAmount: v.vatAmount, totalIncVat: v.totalIncVat,
    };
  });
  const totals = out.reduce((t, l) => ({
    subtotalExVat: r2(t.subtotalExVat + l.subtotalExVat),
    vatAmount: r2(t.vatAmount + l.vatAmount),
    totalIncVat: r2(t.totalIncVat + l.totalIncVat),
  }), { subtotalExVat: 0, vatAmount: 0, totalIncVat: 0 });
  return { lines: out, totals };
}

/**
 * How much of a credit note is applied to its invoice.
 * @param {number} invoiceTotal           invoice total_amount
 * @param {number} invoiceAmountPaid      invoice amount_paid (payments + credits already applied)
 * @param {number} otherPostedCredits     total of OTHER posted credit notes linked to this invoice
 * @param {number} creditTotal            this credit note's total
 * @returns {{ applied: number, unapplied: number }}  throws 422 if credits would exceed the invoice
 */
function computeApplication(invoiceTotal, invoiceAmountPaid, otherPostedCredits, creditTotal) {
  const total = r2(invoiceTotal);
  if (r2(otherPostedCredits + creditTotal) > total + 0.005) {
    const room = r2(Math.max(0, total - otherPostedCredits));
    throw httpError(422, `Credit notes on this invoice would exceed the invoice total of ${total.toFixed(2)}. ` +
      `At most ${room.toFixed(2)} can still be credited against it.`, 'CREDIT_EXCEEDS_INVOICE');
  }
  const owed = r2(Math.max(0, total - invoiceAmountPaid));
  const applied = r2(Math.min(creditTotal, owed));
  return { applied, unapplied: r2(creditTotal - applied) };
}

/** Invoice status from total and settled amount (same rule as supplier payments). */
function invoiceStatus(totalIncVat, amountPaid) {
  const balance = parseFloat(totalIncVat) - parseFloat(amountPaid);
  if (balance <= 0.005) return 'paid';
  if (parseFloat(amountPaid) > 0.005) return 'part_paid';
  return 'unpaid';
}

/** GL lines for posting: DR AP total, CR each line ex VAT, CR VAT input. */
function buildGlLines(note, lines, apAccountId, vatInputAccountId, supplierName) {
  const gl = [{ accountId: apAccountId, debit: r2(note.total_inc_vat), credit: 0,
    description: `Supplier credit note ${note.credit_note_number}: ${supplierName}` }];
  for (const l of lines) {
    if (r2(l.subtotal_ex_vat) > 0) {
      gl.push({ accountId: l.account_id, debit: 0, credit: r2(l.subtotal_ex_vat), description: `Credit: ${l.description || 'Supplier credit'}` });
    }
  }
  if (r2(note.vat_amount) > 0) {
    gl.push({ accountId: vatInputAccountId, debit: 0, credit: r2(note.vat_amount), description: 'Credit: VAT Input' });
  }
  return gl;
}

// ─── Data helpers ────────────────────────────────────────────────────────────

async function loadSupplier(companyId, supplierId) {
  const id = parseInt(supplierId, 10);
  if (!Number.isInteger(id)) throw httpError(400, 'Supplier is required');
  const { data, error } = await supabase.from('suppliers').select('id, name').eq('id', id).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw httpError(400, 'Supplier not found for this company');
  return data;
}

async function loadInvoice(companyId, invoiceId) {
  const id = parseInt(invoiceId, 10);
  if (!Number.isInteger(id)) throw httpError(400, 'Invalid supplier invoice');
  const { data, error } = await supabase.from('supplier_invoices')
    .select('id, supplier_id, invoice_number, date, total_amount, amount_paid, status')
    .eq('id', id).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw httpError(404, 'Supplier invoice not found');
  return data;
}

async function checkAccounts(companyId, lines) {
  const ids = [...new Set(lines.map(l => l.accountId).filter(Boolean))];
  if (!ids.length) return;
  const { data, error } = await supabase.from('accounts').select('id, is_active').eq('company_id', companyId).in('id', ids);
  if (error) throw new Error(error.message);
  const ok = new Set((data || []).filter(a => a.is_active !== false).map(a => a.id));
  const bad = ids.filter(id => !ok.has(id));
  if (bad.length) throw httpError(400, `Account(s) not found or inactive in this company: ${bad.join(', ')}`);
}

async function validateHeader(companyId, body, existingId = null) {
  const supplier = await loadSupplier(companyId, body.supplierId);
  const number = String(body.creditNoteNumber || '').trim();
  if (!number) throw httpError(400, "The supplier's credit note number is required");
  if (number.length > 60) throw httpError(400, 'Credit note number is too long (max 60)');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.creditNoteDate || ''))) throw httpError(400, 'Credit note date (YYYY-MM-DD) is required');

  let invoice = null;
  if (body.sourceInvoiceId) {
    invoice = await loadInvoice(companyId, body.sourceInvoiceId);
    if (invoice.supplier_id !== supplier.id) throw httpError(400, 'That invoice belongs to another supplier');
    if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) throw httpError(400, `Cannot credit an invoice that is ${invoice.status}`);
  }

  let dupQ = supabase.from('supplier_credit_notes').select('id')
    .eq('company_id', companyId).eq('supplier_id', supplier.id).ilike('credit_note_number', number.replace(/[%_\\]/g, m => '\\' + m)).neq('status', 'void');
  if (existingId) dupQ = dupQ.neq('id', existingId);
  const { data: dup, error: dupErr } = await dupQ;
  if (dupErr) throw new Error(dupErr.message);
  if ((dup || []).length) throw httpError(409, `Credit note ${number} already exists for this supplier`, 'DUPLICATE_CREDIT_NOTE');

  return { supplier, invoice, number };
}

async function fetchNote(companyId, id) {
  const noteId = parseInt(id, 10);
  if (!Number.isInteger(noteId)) throw httpError(400, 'Invalid credit note id');
  const { data, error } = await supabase.from('supplier_credit_notes')
    .select('*, suppliers!supplier_id(name), supplier_invoices!source_invoice_id(invoice_number, date, total_amount, amount_paid, status)')
    .eq('id', noteId).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw httpError(404, 'Supplier credit note not found');
  const { data: lines, error: lErr } = await supabase.from('supplier_credit_note_lines')
    .select('*, accounts!account_id(code, name)').eq('credit_note_id', noteId).order('sort_order');
  if (lErr) throw new Error(lErr.message);
  const { data: allocs, error: aErr } = await supabase.from('supplier_credit_note_allocations')
    .select('id, invoice_id, amount, created_at, supplier_invoices!invoice_id(invoice_number)').eq('credit_note_id', noteId).order('id');
  if (aErr) throw new Error(aErr.message);
  const { suppliers: sup, supplier_invoices: inv, ...rest } = data;
  return {
    allocations: (allocs || []).map(({ supplier_invoices: ai, ...a }) => ({ ...a, invoice_number: ai ? ai.invoice_number : null })),
    ...rest,
    supplier_name: sup ? sup.name : null,
    source_invoice: inv || null,
    unapplied_amount: r2(rest.status === 'posted' ? rest.total_inc_vat - rest.applied_amount : 0),
    lines: (lines || []).map(({ accounts: a, ...l }) => ({ ...l, account_code: a ? a.code : null, account_name: a ? a.name : null })),
  };
}

async function writeLines(client, noteId, lines) {
  await client.query('DELETE FROM supplier_credit_note_lines WHERE credit_note_id = $1', [noteId]);
  for (const l of lines) {
    await client.query(
      `INSERT INTO supplier_credit_note_lines
         (credit_note_id, sort_order, account_id, description, quantity, unit_price, vat_rate, subtotal_ex_vat, vat_amount, total_inc_vat)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [noteId, l.sortOrder, l.accountId, l.description, l.quantity, l.unitPrice, l.vatRate, l.subtotalExVat, l.vatAmount, l.totalIncVat]);
  }
}

async function inTransaction(fn) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

async function list(companyId, { supplierId, status, sourceInvoiceId } = {}) {
  let q = supabase.from('supplier_credit_notes')
    .select('id, supplier_id, credit_note_number, reference, credit_note_date, source_invoice_id, reason, subtotal_ex_vat, vat_amount, total_inc_vat, applied_amount, status, posted_journal_id, created_at, suppliers!supplier_id(name), supplier_invoices!source_invoice_id(invoice_number)')
    .eq('company_id', companyId)
    .order('credit_note_date', { ascending: false })
    .order('id', { ascending: false });
  if (supplierId) q = q.eq('supplier_id', parseInt(supplierId, 10));
  if (status) q = q.eq('status', status);
  if (sourceInvoiceId) q = q.eq('source_invoice_id', parseInt(sourceInvoiceId, 10));
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data || []).map(({ suppliers: s, supplier_invoices: i, ...n }) => ({
    ...n, supplier_name: s ? s.name : null, source_invoice_number: i ? i.invoice_number : null,
    unapplied_amount: r2(n.status === 'posted' ? n.total_inc_vat - n.applied_amount : 0),
  }));
}

async function createDraft(companyId, userId, body) {
  const { supplier, invoice, number } = await validateHeader(companyId, body);
  const { lines, totals } = normaliseLines(body.lines, body.vatInclusive === true);
  await checkAccounts(companyId, lines);
  const id = await inTransaction(async client => {
    const { rows } = await client.query(
      `INSERT INTO supplier_credit_notes
         (company_id, supplier_id, credit_note_number, reference, credit_note_date, source_invoice_id, reason,
          subtotal_ex_vat, vat_amount, total_inc_vat, status, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11) RETURNING id`,
      [companyId, supplier.id, number, body.reference ? String(body.reference).slice(0, 120) : null, body.creditNoteDate,
        invoice ? invoice.id : null, body.reason ? String(body.reason).slice(0, 1000) : null,
        totals.subtotalExVat, totals.vatAmount, totals.totalIncVat, userId || null]);
    await writeLines(client, rows[0].id, lines);
    return rows[0].id;
  });
  return fetchNote(companyId, id);
}

/** A full-credit draft pre-filled from a supplier invoice's lines (the user edits before posting). */
async function draftFromInvoice(companyId, invoiceId) {
  const invoice = await loadInvoice(companyId, invoiceId);
  if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) throw httpError(400, `Cannot credit an invoice that is ${invoice.status}`);
  const { data: lines, error } = await supabase.from('supplier_invoice_lines')
    .select('description, account_id, quantity, unit_price, vat_rate, line_total').eq('invoice_id', invoice.id).order('id');
  if (error) throw new Error(error.message);
  const { data: credited, error: cErr } = await supabase.from('supplier_credit_notes')
    .select('total_inc_vat').eq('company_id', companyId).eq('source_invoice_id', invoice.id).eq('status', 'posted');
  if (cErr) throw new Error(cErr.message);
  const alreadyCredited = r2((credited || []).reduce((s, c) => s + Number(c.total_inc_vat), 0));
  return {
    supplierId: invoice.supplier_id,
    sourceInvoiceId: invoice.id,
    invoiceNumber: invoice.invoice_number,
    invoiceTotal: r2(invoice.total_amount),
    alreadyCredited,
    canStillCredit: r2(Math.max(0, invoice.total_amount - alreadyCredited)),
    vatInclusive: false,
    lines: (lines || []).map(l => ({
      description: l.description, accountId: l.account_id,
      quantity: 1, unitPrice: r2(l.line_total), vatRate: Number(l.vat_rate) || 0,
    })),
  };
}

async function updateDraft(companyId, id, body) {
  const note = await fetchNote(companyId, id);
  if (note.status !== 'draft') throw httpError(409, `Only a draft can be changed — this credit note is ${note.status}`);
  const { supplier, invoice, number } = await validateHeader(companyId, body, note.id);
  const { lines, totals } = normaliseLines(body.lines, body.vatInclusive === true);
  await checkAccounts(companyId, lines);
  await inTransaction(async client => {
    const { rowCount } = await client.query(
      `UPDATE supplier_credit_notes SET supplier_id = $3, credit_note_number = $4, reference = $5, credit_note_date = $6,
              source_invoice_id = $7, reason = $8, subtotal_ex_vat = $9, vat_amount = $10, total_inc_vat = $11, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = 'draft'`,
      [note.id, companyId, supplier.id, number, body.reference ? String(body.reference).slice(0, 120) : null, body.creditNoteDate,
        invoice ? invoice.id : null, body.reason ? String(body.reason).slice(0, 1000) : null,
        totals.subtotalExVat, totals.vatAmount, totals.totalIncVat]);
    if (!rowCount) throw httpError(409, 'The credit note is no longer a draft');
    await writeLines(client, note.id, lines);
  });
  return fetchNote(companyId, note.id);
}

async function post(companyId, userId, id) {
  const note = await fetchNote(companyId, id);
  if (note.status !== 'draft') throw httpError(409, `Credit note is already ${note.status}`);
  if (note.posted_journal_id) throw httpError(409, 'Credit note already has a journal');
  if (!note.lines.length) throw httpError(422, 'The credit note has no lines');
  if (r2(note.total_inc_vat) <= 0) throw httpError(422, 'The credit note total must be more than 0');
  const noAccount = note.lines.findIndex(l => r2(l.subtotal_ex_vat) > 0 && !l.account_id);
  if (noAccount >= 0) throw httpError(422, `Line ${noAccount + 1} has no account — choose the account the original cost was booked to`);

  const ap = await getRoleAccount(companyId, 'ap_control');
  if (!ap) throw httpError(422, missingRoleMessage('ap_control'));
  let vatInput = null;
  if (r2(note.vat_amount) > 0) {
    vatInput = await getRoleAccount(companyId, 'vat_input');
    if (!vatInput) throw httpError(422, missingRoleMessage('vat_input'));
  }

  // Early check (the authoritative one runs again under a row lock below)
  if (note.source_invoice_id) {
    const inv = await loadInvoice(companyId, note.source_invoice_id);
    if (!OPEN_INVOICE_STATUSES.includes(inv.status)) throw httpError(422, `The linked invoice is ${inv.status} — it cannot be credited`);
    const { data: others, error } = await supabase.from('supplier_credit_notes').select('total_inc_vat')
      .eq('company_id', companyId).eq('source_invoice_id', inv.id).eq('status', 'posted');
    if (error) throw new Error(error.message);
    computeApplication(inv.total_amount, inv.amount_paid, (others || []).reduce((s, o) => s + Number(o.total_inc_vat), 0), note.total_inc_vat);
  }

  // 1. Journal (JournalService checks the period lock and assigns the VAT period)
  const journal = await JournalService.createDraftJournal({
    companyId,
    date: String(note.credit_note_date).slice(0, 10),
    reference: note.credit_note_number,
    description: `AP Credit Note: ${note.supplier_name} ${note.credit_note_number}`,
    sourceType: 'supplier_credit_note',
    createdByUserId: userId,
    lines: buildGlLines(note, note.lines, ap.id, vatInput && vatInput.id, note.supplier_name),
  });
  await JournalService.postJournal(journal.id, companyId, userId);

  // 2. Note + invoice in one transaction; on failure the journal is reversed at once
  let application = { applied: 0, unapplied: r2(note.total_inc_vat) };
  try {
    await inTransaction(async client => {
      const { rows: lockedNote } = await client.query(
        `SELECT id, status, total_inc_vat, source_invoice_id FROM supplier_credit_notes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [note.id, companyId]);
      if (!lockedNote.length || lockedNote[0].status !== 'draft') throw httpError(409, 'The credit note was changed or posted at the same time — nothing was posted');

      if (note.source_invoice_id) {
        const { rows: inv } = await client.query(
          `SELECT id, total_amount, amount_paid, status FROM supplier_invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [note.source_invoice_id, companyId]);
        if (!inv.length || !OPEN_INVOICE_STATUSES.includes(inv[0].status)) throw httpError(422, 'The linked invoice can no longer be credited');
        const { rows: others } = await client.query(
          `SELECT COALESCE(SUM(total_inc_vat), 0)::numeric AS s FROM supplier_credit_notes
            WHERE company_id = $1 AND source_invoice_id = $2 AND status = 'posted' AND id <> $3`,
          [companyId, note.source_invoice_id, note.id]);
        application = computeApplication(inv[0].total_amount, inv[0].amount_paid, Number(others[0].s), note.total_inc_vat);
        if (application.applied > 0) {
          const newPaid = r2(Number(inv[0].amount_paid) + application.applied);
          await client.query(
            `UPDATE supplier_invoices SET amount_paid = $1, status = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
            [newPaid, invoiceStatus(inv[0].total_amount, newPaid), note.source_invoice_id, companyId]);
          await client.query(
            `INSERT INTO supplier_credit_note_allocations (company_id, credit_note_id, invoice_id, amount, created_by_user_id)
             VALUES ($1, $2, $3, $4, $5)`,
            [companyId, note.id, note.source_invoice_id, application.applied, userId || null]);
        }
      }
      await client.query(
        `UPDATE supplier_credit_notes SET status = 'posted', posted_journal_id = $3, applied_amount = $4,
                posted_at = NOW(), posted_by_user_id = $5, updated_at = NOW()
          WHERE id = $1 AND company_id = $2`,
        [note.id, companyId, journal.id, application.applied, userId || null]);
    });
  } catch (err) {
    try {
      await JournalService.reverseJournal(journal.id, companyId, userId, `Auto-reversal: supplier credit note ${note.id} could not be completed`);
    } catch (revErr) {
      console.error(`[supplier-credit-notes] CRITICAL: journal ${journal.id} posted for credit note ${note.id}, update AND reversal failed:`, revErr.message);
      throw httpError(500, `Posting failed and the journal (${journal.id}) could not be reversed automatically — contact support.`);
    }
    throw err;
  }
  return { note: await fetchNote(companyId, note.id), journalId: journal.id, application };
}

async function voidNote(companyId, userId, id, reason) {
  const note = await fetchNote(companyId, id);
  if (note.status === 'void') throw httpError(409, 'Credit note is already void');
  const cleanReason = reason ? String(reason).slice(0, 1000) : null;

  if (note.status === 'draft') {
    const { error } = await supabase.from('supplier_credit_notes')
      .update({ status: 'void', voided_at: new Date().toISOString(), voided_by_user_id: userId || null, void_reason: cleanReason, updated_at: new Date().toISOString() })
      .eq('id', note.id).eq('company_id', companyId).eq('status', 'draft');
    if (error) throw new Error(error.message);
    return { note: await fetchNote(companyId, note.id), reversed: false };
  }

  const vatLock = await JournalService.isVatPeriodLocked(note.posted_journal_id);
  if (vatLock.locked) throw httpError(403, `Cannot void this credit note — it is included in locked VAT period ${vatLock.periodKey}.`, 'VAT_PERIOD_LOCKED');

  // 1. Note + every invoice it was applied to, first (one transaction)
  let restore = null; // { invoices: [{id, amount_paid, status}], allocations: [...] }
  await inTransaction(async client => {
    const { rows: n } = await client.query(
      `SELECT status FROM supplier_credit_notes WHERE id = $1 AND company_id = $2 FOR UPDATE`, [note.id, companyId]);
    if (!n.length || n[0].status !== 'posted') throw httpError(409, 'The credit note was changed at the same time — nothing was voided');
    const { rows: allocs } = await client.query(
      `SELECT id, invoice_id, amount, created_by_user_id, created_at FROM supplier_credit_note_allocations
        WHERE credit_note_id = $1 AND company_id = $2 ORDER BY id`, [note.id, companyId]);
    const invoices = [];
    const byInvoice = new Map();
    for (const a of allocs) byInvoice.set(a.invoice_id, r2((byInvoice.get(a.invoice_id) || 0) + Number(a.amount)));
    for (const [invoiceId, amount] of [...byInvoice.entries()].sort((x, y) => x[0] - y[0])) {
      const { rows: inv } = await client.query(
        `SELECT id, total_amount, amount_paid, status FROM supplier_invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`, [invoiceId, companyId]);
      if (!inv.length) continue;
      invoices.push({ id: inv[0].id, amount_paid: inv[0].amount_paid, status: inv[0].status });
      const newPaid = r2(Math.max(0, Number(inv[0].amount_paid) - amount));
      const status = ['void', 'cancelled', 'draft'].includes(inv[0].status) ? inv[0].status : invoiceStatus(inv[0].total_amount, newPaid);
      await client.query(`UPDATE supplier_invoices SET amount_paid = $1, status = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
        [newPaid, status, inv[0].id, companyId]);
    }
    await client.query('DELETE FROM supplier_credit_note_allocations WHERE credit_note_id = $1 AND company_id = $2', [note.id, companyId]);
    await client.query(
      `UPDATE supplier_credit_notes SET status = 'void', applied_amount = 0, voided_at = NOW(), voided_by_user_id = $3, void_reason = $4, updated_at = NOW()
        WHERE id = $1 AND company_id = $2`, [note.id, companyId, userId || null, cleanReason]);
    restore = { invoices, allocations: allocs, applied: r2(allocs.reduce((t, a) => t + Number(a.amount), 0)) };
  });

  // 2. Reverse the journal; if that fails, put the note, its allocations and the invoices back
  try {
    await JournalService.reverseJournal(note.posted_journal_id, companyId, userId, `Reversal: supplier credit note ${note.credit_note_number} voided`);
  } catch (err) {
    try {
      await inTransaction(async client => {
        await client.query(
          `UPDATE supplier_credit_notes SET status = 'posted', applied_amount = $3, voided_at = NULL, voided_by_user_id = NULL, void_reason = NULL, updated_at = NOW()
            WHERE id = $1 AND company_id = $2`, [note.id, companyId, restore.applied]);
        for (const inv of restore.invoices) {
          await client.query(`UPDATE supplier_invoices SET amount_paid = $1, status = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
            [inv.amount_paid, inv.status, inv.id, companyId]);
        }
        for (const a of restore.allocations) {
          await client.query(
            `INSERT INTO supplier_credit_note_allocations (company_id, credit_note_id, invoice_id, amount, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)`, [companyId, note.id, a.invoice_id, a.amount, a.created_by_user_id, a.created_at]);
        }
      });
    } catch (restoreErr) {
      console.error(`[supplier-credit-notes] CRITICAL: void of credit note ${note.id} — reversal failed AND restore failed:`, restoreErr.message);
    }
    throw httpError(500, `Journal reversal failed — the credit note was left posted: ${err.message}`);
  }
  return { note: await fetchNote(companyId, note.id), reversed: true, invoiceRestored: restore.invoices.length > 0 };
}

/**
 * Apply (part of) a posted credit note's unapplied credit to an open invoice of
 * the same supplier. amount defaults to min(unapplied, what is still owed).
 * Credit note + invoice rows are locked; one transaction.
 */
async function applyCredit(companyId, userId, id, invoiceId, amount) {
  const noteId = parseInt(id, 10);
  const invId = parseInt(invoiceId, 10);
  if (!Number.isInteger(noteId) || !Number.isInteger(invId)) throw httpError(400, 'Credit note and invoice are required');
  const wanted = amount === undefined || amount === null || amount === '' ? null : r2(amount);
  if (wanted !== null && !(wanted > 0)) throw httpError(400, 'Amount must be more than 0');

  const result = await inTransaction(async client => {
    const { rows: n } = await client.query(
      `SELECT id, supplier_id, status, total_inc_vat, applied_amount FROM supplier_credit_notes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [noteId, companyId]);
    if (!n.length) throw httpError(404, 'Supplier credit note not found');
    if (n[0].status !== 'posted') throw httpError(409, 'Only a posted credit note can be applied');
    const unapplied = r2(Number(n[0].total_inc_vat) - Number(n[0].applied_amount));
    if (unapplied <= 0) throw httpError(409, 'This credit note has no unapplied credit left');

    const { rows: inv } = await client.query(
      `SELECT id, supplier_id, total_amount, amount_paid, status, invoice_number FROM supplier_invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [invId, companyId]);
    if (!inv.length) throw httpError(404, 'Supplier invoice not found');
    if (inv[0].supplier_id !== n[0].supplier_id) throw httpError(400, 'That invoice belongs to another supplier');
    if (!['unpaid', 'part_paid'].includes(inv[0].status)) throw httpError(409, `Invoice ${inv[0].invoice_number || invId} is ${inv[0].status} — nothing to apply credit to`);
    const owed = r2(Number(inv[0].total_amount) - Number(inv[0].amount_paid));
    if (owed <= 0) throw httpError(409, 'Nothing is owed on that invoice');

    const apply = wanted === null ? r2(Math.min(unapplied, owed)) : wanted;
    if (apply > unapplied + 0.005) throw httpError(422, `Only ${unapplied.toFixed(2)} credit is left on this credit note`);
    if (apply > owed + 0.005) throw httpError(422, `Only ${owed.toFixed(2)} is still owed on that invoice`);

    const newPaid = r2(Number(inv[0].amount_paid) + apply);
    await client.query(`UPDATE supplier_invoices SET amount_paid = $1, status = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4`,
      [newPaid, invoiceStatus(inv[0].total_amount, newPaid), invId, companyId]);
    await client.query(
      `INSERT INTO supplier_credit_note_allocations (company_id, credit_note_id, invoice_id, amount, created_by_user_id) VALUES ($1, $2, $3, $4, $5)`,
      [companyId, noteId, invId, apply, userId || null]);
    await client.query(`UPDATE supplier_credit_notes SET applied_amount = applied_amount + $3, updated_at = NOW() WHERE id = $1 AND company_id = $2`,
      [noteId, companyId, apply]);
    return { applied: apply, unappliedLeft: r2(unapplied - apply), invoiceOwing: r2(owed - apply) };
  });
  return { ...result, note: await fetchNote(companyId, noteId) };
}

/**
 * Unapplied credit per supplier (posted credit notes: total − applied), optionally
 * as at a date. Used by supplier balances, aged creditors and the AP reconciliation.
 * @returns {Promise<Map<number, number>>}
 */
async function unappliedCreditBySupplier(companyId, { supplierId = null, asAt = null } = {}) {
  const params = [companyId];
  let where = `company_id = $1 AND status = 'posted' AND total_inc_vat - applied_amount > 0.005`;
  if (supplierId) { params.push(parseInt(supplierId, 10)); where += ` AND supplier_id = $${params.length}`; }
  if (asAt) { params.push(asAt); where += ` AND credit_note_date <= $${params.length}`; }
  const { rows } = await db.query(
    `SELECT supplier_id, SUM(total_inc_vat - applied_amount)::numeric AS unapplied FROM supplier_credit_notes WHERE ${where} GROUP BY supplier_id`, params);
  return new Map(rows.map(r => [Number(r.supplier_id), r2(r.unapplied)]));
}

module.exports = {
  // pure
  calcLineVAT, normaliseLines, computeApplication, invoiceStatus, buildGlLines,
  // data
  list, fetchNote, createDraft, draftFromInvoice, updateDraft, post, voidNote, applyCredit, unappliedCreditBySupplier,
};
