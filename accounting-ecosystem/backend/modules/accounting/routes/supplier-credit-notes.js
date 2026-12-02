'use strict';

/**
 * Supplier credit notes — /api/accounting/suppliers/credit-notes (migration 203)
 * Mounted in modules/accounting/index.js BEFORE /suppliers (whose GET /:id would shadow it).
 *
 *   GET  /                          list (?supplierId, ?status, ?invoiceId)
 *   GET  /from-invoice/:invoiceId   a pre-filled draft body from an invoice (nothing saved)
 *   GET  /:id                       detail with lines
 *   POST /                          create draft
 *   PUT  /:id                       update draft
 *   POST /:id/post                  post (GL + apply to the linked invoice)
 *   POST /:id/void                  void (draft: just void; posted: un-apply + reverse journal)
 *   POST /:id/apply                 { invoiceId, amount? } apply unapplied credit to an open invoice (migration 204)
 *
 * Rules and GL: services/supplierCreditNoteService.js.
 */
const express = require('express');
const router = express.Router();
const { authenticate, hasPermission } = require('../middleware/auth');
const AuditLogger = require('../services/auditLogger');
const svc = require('../services/supplierCreditNoteService');

const userIdOf = req => (req.user && (req.user.userId || req.user.id)) || null;

function companyOf(req, res) {
  const companyId = req.companyId || (req.user && req.user.companyId);
  if (!companyId) { res.status(400).json({ error: 'No company context — please select a company and try again' }); return null; }
  return companyId;
}

function sendError(res, err, fallback) {
  let status = err.statusCode || 500;
  let message = err.message;
  if (err.code === '23505') { status = 409; message = 'A credit note with this number already exists for this supplier'; }
  if (status >= 500) console.error(`[supplier-credit-notes] ${fallback}:`, err.message);
  res.status(status).json({ error: status >= 500 && !err.statusCode ? `${fallback}: ${message}` : message, code: err.code && err.code !== '23505' ? err.code : undefined });
}

async function audit(req, action, id, before, after, reason) {
  await AuditLogger.logUserAction(req, action, 'SUPPLIER_CREDIT_NOTE', id, before, after, reason);
}

router.get('/', authenticate, hasPermission('ap.credit_note.view'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const creditNotes = await svc.list(companyId, { supplierId: req.query.supplierId, status: req.query.status, sourceInvoiceId: req.query.invoiceId });
    res.json({ creditNotes });
  } catch (err) { sendError(res, err, 'Could not load supplier credit notes'); }
});

router.get('/from-invoice/:invoiceId', authenticate, hasPermission('ap.credit_note.create'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try { res.json({ draft: await svc.draftFromInvoice(companyId, req.params.invoiceId) }); }
  catch (err) { sendError(res, err, 'Could not prepare a credit note from that invoice'); }
});

router.get('/:id', authenticate, hasPermission('ap.credit_note.view'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try { res.json({ creditNote: await svc.fetchNote(companyId, req.params.id) }); }
  catch (err) { sendError(res, err, 'Could not load the credit note'); }
});

router.post('/', authenticate, hasPermission('ap.credit_note.create'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const note = await svc.createDraft(companyId, userIdOf(req), req.body || {});
    await audit(req, 'SUPPLIER_CREDIT_NOTE_CREATED', note.id, null,
      { supplierId: note.supplier_id, number: note.credit_note_number, total: note.total_inc_vat, sourceInvoiceId: note.source_invoice_id },
      'Supplier credit note draft created');
    res.status(201).json({ creditNote: note });
  } catch (err) { sendError(res, err, 'Could not create the credit note'); }
});

router.put('/:id', authenticate, hasPermission('ap.credit_note.create'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const note = await svc.updateDraft(companyId, req.params.id, req.body || {});
    await audit(req, 'SUPPLIER_CREDIT_NOTE_UPDATED', note.id, null, { number: note.credit_note_number, total: note.total_inc_vat }, 'Supplier credit note draft updated');
    res.json({ creditNote: note });
  } catch (err) { sendError(res, err, 'Could not update the credit note'); }
});

router.post('/:id/post', authenticate, hasPermission('ap.credit_note.post'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const r = await svc.post(companyId, userIdOf(req), req.params.id);
    await audit(req, 'SUPPLIER_CREDIT_NOTE_POSTED', r.note.id, { status: 'draft' },
      { status: 'posted', journalId: r.journalId, total: r.note.total_inc_vat, applied: r.application.applied, unapplied: r.application.unapplied, sourceInvoiceId: r.note.source_invoice_id },
      'Supplier credit note posted to the General Ledger');
    res.json({ message: 'Credit note posted', creditNote: r.note, journalId: r.journalId, applied: r.application.applied, unapplied: r.application.unapplied });
  } catch (err) { sendError(res, err, 'Could not post the credit note'); }
});

router.post('/:id/void', authenticate, hasPermission('ap.credit_note.void'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const before = await svc.fetchNote(companyId, req.params.id);
    const r = await svc.voidNote(companyId, userIdOf(req), req.params.id, req.body && req.body.reason);
    await audit(req, 'SUPPLIER_CREDIT_NOTE_VOIDED', r.note.id,
      { status: before.status, journalId: before.posted_journal_id, applied: before.applied_amount },
      { status: 'void', journalReversed: r.reversed, invoiceRestored: !!r.invoiceRestored },
      (req.body && req.body.reason) || 'Supplier credit note voided');
    res.json({ message: 'Credit note voided', creditNote: r.note, journalReversed: r.reversed });
  } catch (err) { sendError(res, err, 'Could not void the credit note'); }
});

router.post('/:id/apply', authenticate, hasPermission('ap.credit_note.post'), async (req, res) => {
  const companyId = companyOf(req, res); if (!companyId) return;
  try {
    const { invoiceId, amount } = req.body || {};
    const r = await svc.applyCredit(companyId, userIdOf(req), req.params.id, invoiceId, amount);
    await audit(req, 'SUPPLIER_CREDIT_NOTE_APPLIED', r.note.id, null,
      { invoiceId: parseInt(invoiceId, 10), applied: r.applied, unappliedLeft: r.unappliedLeft, invoiceOwing: r.invoiceOwing },
      'Supplier credit applied to an invoice');
    res.json({ message: 'Credit applied', creditNote: r.note, applied: r.applied, unappliedLeft: r.unappliedLeft, invoiceOwing: r.invoiceOwing });
  } catch (err) { sendError(res, err, 'Could not apply the credit'); }
});

module.exports = router;
