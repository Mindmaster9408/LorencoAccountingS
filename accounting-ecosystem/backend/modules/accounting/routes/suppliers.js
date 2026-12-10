/**
 * ============================================================================
 * Suppliers / Accounts Payable Routes
 * ============================================================================
 * Mounted at /api/accounting/suppliers
 * All routes are company-scoped via req.companyId (set by auth middleware).
 *
 * VAT Logic:
 *   vat_inclusive=false (EX VAT): entered amount is base; VAT added on top
 *   vat_inclusive=true  (INC VAT): entered amount is gross; VAT extracted
 * ============================================================================
 */

const express = require('express');
const multer  = require('multer');
const path    = require('path');
const router  = express.Router();
const { supabase }       = require('../../../config/database');
const { getRoleAccount, missingRoleMessage } = require('../services/accountRoles'); // audit R9: account roles, no hard-coded codes
const db                 = require('../config/database');
const JournalService     = require('../services/journalService');
const InvoiceOcrService  = require('../../../sean/invoice-ocr-service');
const { authenticate, hasPermission } = require('../middleware/auth');
const AuditLogger        = require('../services/auditLogger');
const { generateAgingPdf, generateAnalysisPdf } = require('../services/reportPdfService');
// Supplier credit notes (migration 203): unapplied credit reduces what is owed to a supplier
const { unappliedCreditBySupplier } = require('../services/supplierCreditNoteService');
// Historical supplier documents (migration 209): sub-ledger history, never in the GL
const { historicalOpenItemsByParty, ageBucket } = require('../services/historicalPartyDocs');
const { toIdempotencyUuid } = require('../services/idempotencyKey');
const BankPartyLink = require('../services/bankPartyLink');

// ── Multer: in-memory file upload for OCR invoice scanning ────────────────────
const invoiceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
  fileFilter: (req, file, cb) => {
    if (InvoiceOcrService.isAllowedFile(file.mimetype, file.originalname)) {
      return cb(null, true);
    }
    cb(new Error('Only JPG, PNG, WEBP images and PDF files are accepted for invoice OCR'));
  },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────


/**
 * Company-link "they paid" note (2026-08-21).
 *
 * Deliberately NOT an automatic cross-company payment reconciliation —
 * Ruan's explicit call: "ons kan nie laat dit outomaties gebeur nie" (no
 * automatic posting/matching of the money itself). This only appends a
 * plain, human-readable note onto the SENDING company's original
 * customer_invoice once their pulled-through supplier invoice is fully
 * paid, so that company's bookkeeper knows to expect / look out for the
 * actual proof of payment (bank statement, EFT confirmation) rather than
 * hearing nothing until they happen to check. It never touches amount_paid,
 * status, or any GL entry on the sending side.
 *
 * Only fires for a supplier_invoice that genuinely originated from a
 * company-link draft (supplier_invoice_ocr_drafts.source='company_link') —
 * an ordinary, unrelated supplier invoice reaching 'paid' never triggers
 * this at all. Best-effort: any failure here must never affect the
 * payment that already committed successfully.
 */
async function notifyLinkedCustomerOfPayment({ companyId, supplierInvoiceId }) {
  const { data: draft } = await supabase
    .from('supplier_invoice_ocr_drafts')
    .select('source_customer_invoice_id, source_company_id')
    .eq('converted_supplier_invoice_id', supplierInvoiceId)
    .eq('source', 'company_link')
    .maybeSingle();
  if (!draft || !draft.source_customer_invoice_id || !draft.source_company_id) return;

  const { data: payingCompany } = await supabase
    .from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  const payingName = (payingCompany && (payingCompany.trading_name || payingCompany.company_name)) || `Company ${companyId}`;

  const { data: sourceInvoice } = await supabase
    .from('customer_invoices').select('id, notes')
    .eq('id', draft.source_customer_invoice_id).eq('company_id', draft.source_company_id).maybeSingle();
  if (!sourceInvoice) return; // original invoice gone/inaccessible — nothing to note

  const marker = `[Company Link] ${payingName} marked this invoice as paid`;
  if ((sourceInvoice.notes || '').includes(marker)) return; // already noted once — never duplicate

  const dateStr = new Date().toISOString().substring(0, 10);
  const newNote = `${marker} on ${dateStr}. Check for proof of payment (bank statement / EFT confirmation) — this is informational only, no payment was automatically recorded.`;
  const updatedNotes = sourceInvoice.notes ? `${sourceInvoice.notes}\n${newNote}` : newNote;

  await supabase
    .from('customer_invoices')
    .update({ notes: updatedNotes, updated_at: new Date().toISOString() })
    .eq('id', draft.source_customer_invoice_id).eq('company_id', draft.source_company_id);
}

/**
 * Calculate line-item VAT amounts for a given mode.
 * Returns { subtotalExVat, vatAmount, totalIncVat } — all rounded to 2dp.
 */
function calcLineVAT(quantity, unitPrice, vatRate, vatInclusive) {
  const qty      = parseFloat(quantity)  || 1;
  const price    = parseFloat(unitPrice) || 0;
  const _parsed  = parseFloat(vatRate);
  const rate     = isNaN(_parsed) ? 15 : _parsed; // 0% is valid; only default on null/undefined/NaN
  const entered  = Math.round(qty * price * 10000) / 10000; // preserve 4dp during calc

  let subtotalExVat, vatAmount, totalIncVat;

  if (vatInclusive) {
    // INC VAT: entered amount already includes VAT — extract it
    totalIncVat   = Math.round(entered * 100) / 100;
    subtotalExVat = Math.round((entered / (1 + rate / 100)) * 100) / 100;
    vatAmount     = Math.round((totalIncVat - subtotalExVat) * 100) / 100;
  } else {
    // EX VAT: entered amount excludes VAT — add it
    subtotalExVat = Math.round(entered * 100) / 100;
    vatAmount     = Math.round((entered * rate / 100) * 100) / 100;
    totalIncVat   = Math.round((subtotalExVat + vatAmount) * 100) / 100;
  }

  return { subtotalExVat, vatAmount, totalIncVat };
}

/** Sum line totals for an invoice/PO header. */
function sumLines(lines) {
  return lines.reduce((acc, l) => ({
    subtotalExVat: acc.subtotalExVat + (parseFloat(l.line_subtotal_ex_vat) || 0),
    vatAmount:     acc.vatAmount     + (parseFloat(l.vat_amount) || 0),
    totalIncVat:   acc.totalIncVat   + (parseFloat(l.line_total_inc_vat) || 0),
  }), { subtotalExVat: 0, vatAmount: 0, totalIncVat: 0 });
}

/** Determine effective invoice balance status. */
function invoiceStatus(totalIncVat, amountPaid) {
  const balance = parseFloat(totalIncVat) - parseFloat(amountPaid);
  if (balance <= 0)               return 'paid';
  if (parseFloat(amountPaid) > 0) return 'part_paid';
  return 'unpaid';
}

// ─── Dashboard Stats ──────────────────────────────────────────────────────────

router.get('/stats', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  try {
    const today = new Date().toISOString().split('T')[0];
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
    const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString().split('T')[0];

    const [
      suppliersActive,
      invoicesResult,
      paymentsResult,
    ] = await Promise.all([
      supabase
        .from('suppliers')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('is_active', true),
      supabase
        .from('supplier_invoices')
        .select('total_amount, amount_paid, due_date, status')
        .eq('company_id', companyId)
        .neq('status', 'cancelled')
        .neq('status', 'void')      // audit R8: a voided invoice is not owed (amounts are kept on void)
        .neq('status', 'draft'),
      supabase
        .from('supplier_payments')
        .select('amount')
        .eq('company_id', companyId)
        .gte('payment_date', startOfMonth)
        .lt('payment_date', startOfNextMonth),
    ]);

    // Aggregate invoice stats client-side
    let totalPayable = 0;
    let overdue = 0;
    let overdueCount = 0;
    for (const inv of invoicesResult.data || []) {
      const balance = parseFloat(inv.total_amount) - parseFloat(inv.amount_paid);
      totalPayable += balance;
      if (inv.due_date < today && inv.status !== 'paid' && inv.status !== 'cancelled') {
        overdue += balance;
        overdueCount++;
      }
    }

    // Unapplied supplier credit (credit notes not absorbed by an invoice) reduces the payable
    const unapplied = await unappliedCreditBySupplier(companyId);
    for (const v of unapplied.values()) totalPayable -= v;

    const monthPayments = (paymentsResult.data || []).reduce(
      (sum, p) => sum + (parseFloat(p.amount) || 0), 0
    );

    res.json({
      totalSuppliers: suppliersActive.count || 0,
      totalPayable:   Math.round(totalPayable * 100) / 100,
      overdue:        Math.round(overdue * 100) / 100,
      overdueCount,
      monthPayments:  Math.round(monthPayments * 100) / 100,
    });
  } catch (err) {
    console.error('GET /suppliers/stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Suppliers CRUD ───────────────────────────────────────────────────────────

router.get('/', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const { search, status } = req.query;
  try {
    // Build supplier query with optional filters
    let query = supabase
      .from('suppliers')
      .select('*')
      .eq('company_id', companyId);

    if (status === 'active')   query = query.eq('is_active', true);
    if (status === 'inactive') query = query.eq('is_active', false);
    if (search) {
      query = query.or(
        `name.ilike.%${search}%,supplier_code.ilike.%${search}%,email.ilike.%${search}%`
      );
    }
    query = query.order('name');

    const { data: suppliers, error: supErr } = await query;
    if (supErr) throw new Error(supErr.message);

    // Fetch outstanding invoice balances for the company to compute balance_owing per supplier
    const { data: balanceRows, error: balErr } = await supabase
      .from('supplier_invoices')
      .select('supplier_id, total_amount, amount_paid')
      .eq('company_id', companyId)
      .neq('status', 'paid')
      .neq('status', 'cancelled')
      .neq('status', 'void')      // audit R8: a voided invoice is not owed (amounts are kept on void)
      .neq('status', 'draft');
    if (balErr) throw new Error(balErr.message);

    const balanceMap = {};
    for (const row of balanceRows || []) {
      const b = parseFloat(row.total_amount) - parseFloat(row.amount_paid);
      balanceMap[row.supplier_id] = (balanceMap[row.supplier_id] || 0) + b;
    }

    // Unapplied supplier credit notes (migration 203) reduce the balance owed
    const unapplied = await unappliedCreditBySupplier(companyId);
    const result = (suppliers || []).map(s => ({
      ...s,
      balance_owing: Math.round(((balanceMap[s.id] || 0) - (unapplied.get(s.id) || 0)) * 100) / 100,
    }));

    res.json({ suppliers: result });
  } catch (err) {
    console.error('GET /suppliers error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 2026-12-10 (Ruan): users with Leo access "customers & suppliers only"
// (Leo role 'arap_clerk', services/leoUserAccess.js) may capture suppliers but
// may NOT set or change a supplier's bank details — changing a payee's bank
// account is the classic payment-fraud route. The accountant does that.
const BANK_FIELD_LOCK_MSG = 'Supplier bank details can only be captured or changed by your accountant.';
function _bankVal(v) { return String(v == null ? '' : v).trim(); }

router.post('/', authenticate, hasPermission('ap.invoice.create'), async (req, res) => {
  const companyId = req.companyId;
  const {
    code, name, type, contactName, email, phone,
    vatNumber, registrationNumber, address, city, postalCode,
    paymentTerms, defaultAccountId: _defaultAccountId, bankName, bankAccountNumber, bankBranchCode, notes,
  } = req.body;

  if (!name || !name.trim()) return res.status(400).json({ error: 'Supplier name is required' });
  if (req.user.role === 'arap_clerk' && [bankName, bankAccountNumber, bankBranchCode].some(v => _bankVal(v) !== '')) {
    return res.status(403).json({ error: BANK_FIELD_LOCK_MSG, code: 'SUPPLIER_BANK_LOCKED' });
  }

  try {
    // Auto-generate code if not provided
    // 2026-12-02: the next code is the highest existing SUPnnn + 1. It used to be
    // (number of suppliers) + 1, which collides as soon as codes have a gap (a
    // supplier removed, or codes typed in by hand): found live in the sandbox —
    // 6 suppliers, SUP007 already taken, so no new supplier could be added.
    const autoCode = !(code && code.trim());
    let supplierCode = autoCode ? null : code.trim();
    const nextSupplierCode = async () => {
      const { data: codes, error: codeErr } = await supabase
        .from('suppliers')
        .select('supplier_code')
        .eq('company_id', companyId)
        .like('supplier_code', 'SUP%');
      if (codeErr) throw new Error(codeErr.message);
      let max = 0;
      for (const r of codes || []) {
        const m = /^SUP(\d+)$/.exec(String(r.supplier_code || ''));
        if (m) max = Math.max(max, parseInt(m[1], 10));
      }
      return `SUP${String(max + 1).padStart(3, '0')}`;
    };
    if (autoCode) supplierCode = await nextSupplierCode();

    // NOTE: default_account_id is accepted from the request body but not
    // persisted — no frontend page sends it (confirmed via repo-wide search,
    // 2026-08-24) and the suppliers table has no matching column.
    //
    // supplier_name is a legacy NOT NULL column no longer read anywhere in
    // this codebase (name is the live column everything else reads/writes),
    // but Postgres still rejects the insert without it — mirror name into it
    // rather than dropping the constraint, since that's a schema decision
    // beyond the scope of this audit.
    const insertSupplier = () => supabase
      .from('suppliers')
      .insert({
        company_id:           companyId,
        supplier_code:        supplierCode,
        name:                 name.trim(),
        supplier_name:        name.trim(),
        type:                 type || 'company',
        contact_name:         contactName || null,
        email:                email || null,
        phone:                phone || null,
        vat_number:           vatNumber || null,
        registration_number:  registrationNumber || null,
        address:              address || null,
        city:                 city || null,
        postal_code:          postalCode || null,
        payment_terms:        paymentTerms != null ? parseInt(paymentTerms) : 30,
        bank_name:            bankName || null,
        bank_account:         bankAccountNumber || null,
        bank_branch_code:     bankBranchCode || null,
        notes:                notes || null,
      })
      .select()
      .single();
    let { data: supplier, error: insErr } = await insertSupplier();
    // Two suppliers added at the same moment can pick the same code — take the next one.
    for (let attempt = 0; autoCode && insErr && insErr.code === '23505' && /supplier_code/.test(insErr.message || '') && attempt < 5; attempt++) {
      supplierCode = await nextSupplierCode();
      ({ data: supplier, error: insErr } = await insertSupplier());
    }
    if (insErr) {
      if (insErr.code === '23505' && /supplier_code/.test(insErr.message || '')) {
        return res.status(409).json({ error: `Supplier code ${supplierCode} is already in use — choose another code.` });
      }
      throw new Error(insErr.message);
    }

    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: req.user && req.user.id ? req.user.id : null,
      actionType: 'SUPPLIER_CREATED',
      entityType: 'SUPPLIER',
      entityId: supplier.id,
      beforeJson: null,
      afterJson: { code: supplier.supplier_code, name: supplier.name, vatNumber: vatNumber || null },
      reason: 'Supplier created',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.status(201).json({ supplier });
  } catch (err) {
    console.error('POST /suppliers error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Supplier Invoices ────────────────────────────────────────────────────────

router.get('/invoices', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const { supplierId, status, fromDate, toDate } = req.query;
  try {
    let query = supabase
      .from('supplier_invoices')
      .select('*, suppliers!supplier_id(name, supplier_code)')
      .eq('company_id', companyId);

    if (supplierId) query = query.eq('supplier_id', parseInt(supplierId));
    if (status)     query = query.eq('status', status);
    if (fromDate)   query = query.gte('date', fromDate);
    if (toDate)     query = query.lte('date', toDate);

    query = query
      .order('date', { ascending: false })
      .order('id', { ascending: false });

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    // Flatten nested supplier relation to match original response shape
    const invoices = (data || []).map(row => {
      const { suppliers: sup, ...rest } = row;
      return { ...rest, supplier_name: sup?.name || null, supplier_code: sup?.supplier_code || null };
    });

    res.json({ invoices });
  } catch (err) {
    console.error('GET /suppliers/invoices error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/invoices', authenticate, hasPermission('ap.invoice.create'), async (req, res) => {
  const companyId = req.companyId;
  const {
    supplierId, invoiceNumber, reference, invoiceDate, dueDate,
    vatInclusive, lines, notes,
  } = req.body;

  if (!supplierId)  return res.status(400).json({ error: 'Supplier is required' });
  if (!invoiceDate) return res.status(400).json({ error: 'Invoice date is required' });
  if (!lines || !lines.length) return res.status(400).json({ error: 'At least one line item is required' });

  try {
    // Verify supplier belongs to company
    const { data: supRow, error: supErr } = await supabase
      .from('suppliers')
      .select('id, name')
      .eq('id', parseInt(supplierId))
      .eq('company_id', companyId)
      .maybeSingle();
    if (supErr) throw new Error(supErr.message);
    if (!supRow) return res.status(400).json({ error: 'Supplier not found for this company' });
    const supplierName = supRow.name;

    // ── Duplicate invoice guard ────────────────────────────────────────────────
    // If an explicit invoice number is provided, reject a second creation for the
    // same supplier + invoice number. This prevents double-submission of the same
    // supplier invoice (e.g. double-click or retry with identical data).
    if (invoiceNumber && invoiceNumber.trim()) {
      const { data: dup } = await supabase
        .from('supplier_invoices')
        .select('id')
        .eq('company_id', companyId)
        .eq('supplier_id', parseInt(supplierId))
        .eq('invoice_number', invoiceNumber.trim())
        .neq('status', 'cancelled')
        .maybeSingle();
      if (dup) {
        return res.status(409).json({
          error: `Invoice number '${invoiceNumber.trim()}' already exists for this supplier`,
          errorCode: 'DUPLICATE_INVOICE',
          existingInvoiceId: dup.id,
        });
      }
    }
    // ── End duplicate guard ────────────────────────────────────────────────────

    // Calculate line totals
    const processedLines = lines.map((l, i) => {
      const { subtotalExVat, vatAmount, totalIncVat } = calcLineVAT(
        l.quantity, l.unitPrice, l.vatRate != null ? l.vatRate : 15, vatInclusive === true
      );
      return {
        description:       l.description || '',
        accountId:         l.accountId ? parseInt(l.accountId) : null,
        quantity:          parseFloat(l.quantity) || 1,
        unitPrice:         parseFloat(l.unitPrice) || 0,
        lineSubtotalExVat: subtotalExVat,
        vatRate:           l.vatRate != null ? parseFloat(l.vatRate) : 15,
        vatAmount,
        lineTotalIncVat:   totalIncVat,
        sortOrder:         i,
      };
    });

    const totals = processedLines.reduce(
      (acc, l) => ({
        subtotalExVat: acc.subtotalExVat + l.lineSubtotalExVat,
        vatAmount:     acc.vatAmount     + l.vatAmount,
        totalIncVat:   acc.totalIncVat   + l.lineTotalIncVat,
      }),
      { subtotalExVat: 0, vatAmount: 0, totalIncVat: 0 }
    );

    const userId = req.user && req.user.userId ? req.user.userId : null;

    // ── Pre-creation GL account validation ────────────────────────────────────
    // Supplier invoice immediately posts to GL on creation (no draft stage).
    // If the required accounts are absent the invoice must not be created —
    // a live invoice with journal_id=null is a silent balance sheet gap.
    if (totals.totalIncVat > 0) {
      const apCheck = await getRoleAccount(companyId, 'ap_control');
      if (!apCheck) {
        return res.status(422).json({
          error: missingRoleMessage('ap_control')
        });
      }
    }
    if (totals.vatAmount > 0) {
      const vatCheck = await getRoleAccount(companyId, 'vat_input');
      if (!vatCheck) {
        return res.status(422).json({
          error: missingRoleMessage('vat_input')
        });
      }
    }

    // ── Atomic create: header + lines in a single pg transaction ─────────────
    // Both inserts succeed or both are rolled back. No orphan header rows.
    // GL posting happens AFTER commit — JournalService must not run inside
    // the pg transaction (it issues its own DB operations on separate connections).
    const dbClient = await db.getClient();
    let invoice;
    try {
      await dbClient.query('BEGIN');

      // Column names verified against the live PostgREST schema (2026-08-24) —
      // supplier_invoices uses date/subtotal/total_amount/created_by/supplier_ref
      // (same convention as customer_invoices), not invoice_date/subtotal_ex_vat/
      // total_inc_vat/created_by_user_id/reference. There is no vat_inclusive
      // column — it only affects how the entered amount was interpreted during
      // calcLineVAT() above; the resulting subtotal/vat_amount/total_amount are
      // stored regardless of entry method, so nothing is lost by not persisting it.
      const hdrResult = await dbClient.query(
        `INSERT INTO supplier_invoices
           (company_id, supplier_id, invoice_number, supplier_ref, date,
            due_date, subtotal, vat_amount, total_amount,
            amount_paid, status, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          companyId,
          parseInt(supplierId),
          invoiceNumber || null,
          reference || null,
          invoiceDate,
          dueDate || null,
          totals.subtotalExVat,
          totals.vatAmount,
          totals.totalIncVat,
          0,
          'unpaid',
          notes || null,
          userId,
        ]
      );
      invoice = hdrResult.rows[0];

      // Bulk-insert all lines in one statement. supplier_invoice_lines only has
      // a single line_total column (no per-line VAT breakdown, no sort_order) —
      // stored ex-VAT, consistent with the header's subtotal.
      const lineVals = [];
      const lineParams = [];
      let p = 1;
      for (const l of processedLines) {
        lineVals.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
        lineParams.push(
          invoice.id,
          l.description,
          l.accountId || null,
          l.quantity,
          l.unitPrice,
          l.vatRate,
          l.lineSubtotalExVat
        );
      }
      await dbClient.query(
        `INSERT INTO supplier_invoice_lines
           (invoice_id, description, account_id, quantity, unit_price,
            vat_rate, line_total)
         VALUES ${lineVals.join(',')}`,
        lineParams
      );

      await dbClient.query('COMMIT');
    } catch (txErr) {
      await dbClient.query('ROLLBACK');
      throw txErr;
    } finally {
      dbClient.release();
    }
    // ── End atomic create ─────────────────────────────────────────────────────

    // ── GL Posting (AP) ───────────────────────────────────────────────────
    // Attempt to post journal atomically with the invoice.
    // Skip gracefully if required accounts are absent from the company's COA.
    const apAccount = await getRoleAccount(companyId, 'ap_control');
    if (apAccount) {
      const glLines = [];

      // DR each expense account line
      for (const l of processedLines) {
        if (l.accountId && l.lineSubtotalExVat > 0) {
          glLines.push({
            accountId:   l.accountId,
            debit:       l.lineSubtotalExVat,
            credit:      0,
            description: l.description || 'Supplier Invoice line',
          });
        }
      }

      // DR VAT Input (code 1400) for total VAT if applicable
      if (totals.vatAmount > 0) {
        const vatInputAccount = await getRoleAccount(companyId, 'vat_input');
        if (vatInputAccount) {
          glLines.push({
            accountId:   vatInputAccount.id,
            debit:       totals.vatAmount,
            credit:      0,
            description: 'VAT Input (Claimable)',
          });
        }
      }

      // CR Accounts Payable
      glLines.push({
        accountId:   apAccount.id,
        debit:       0,
        credit:      totals.totalIncVat,
        description: `Supplier: ${supplierName}`,
      });

      // Only post if we have at least one real DR line (debit lines + AP credit)
      const hasDebits = glLines.some(l => l.debit > 0);
      if (hasDebits) {
        const glJournal = await JournalService.createDraftJournal({
          companyId,
          date: invoiceDate,
          reference: invoiceNumber || null,
          description: `AP Invoice: ${supplierName}${invoiceNumber ? ' ' + invoiceNumber : ''}`,
          sourceType: 'supplier_invoice',
          createdByUserId: userId,
          lines: glLines,
        });
        await JournalService.postJournal(glJournal.id, companyId, userId);

        const { error: jidErr } = await supabase
          .from('supplier_invoices')
          .update({ journal_id: glJournal.id })
          .eq('id', invoice.id)
          .eq('company_id', companyId);

        if (jidErr) {
          // GL posted but journal_id link failed.
          // Reverse the journal immediately and cancel the newly-created invoice so
          // it does not appear as a valid unpaid invoice without GL backing.
          let reversalResult = 'not_attempted';
          let reversalError = null;
          try {
            await JournalService.reverseJournal(
              glJournal.id, companyId, userId,
              `Auto-reversal: supplier invoice ${invoice.id} journal_id link failed after GL post`
            );
            reversalResult = 'reversed';
          } catch (revErr) {
            reversalResult = 'reversal_failed';
            reversalError = revErr.message;
            console.error(`[Suppliers] CRITICAL: journal ${glJournal.id} posted but invoice ${invoice.id} journal_id link failed AND reversal failed:`, revErr.message);
          }

          await supabase
            .from('supplier_invoices')
            .update({ status: 'cancelled', updated_at: new Date().toISOString() })
            .eq('id', invoice.id)
            .eq('company_id', companyId)
            .catch(cErr => console.error(`[Suppliers] Failed to cancel invoice ${invoice.id} during cleanup:`, cErr.message));

          await AuditLogger.log({
            companyId,
            actorType: 'SYSTEM',
            actorId: userId,
            actionType: reversalResult === 'reversed'
              ? 'SUPPLIER_INVOICE_POST_FAILED_REVERSED'
              : 'SUPPLIER_INVOICE_POST_FAILED_REVERSAL_FAILED',
            entityType: 'SUPPLIER_INVOICE',
            entityId: invoice.id,
            beforeJson: null,
            afterJson: {
              invoiceId: invoice.id,
              journalId: glJournal.id,
              jidUpdateError: jidErr.message,
              reversalResult,
              reversalError,
              invoiceCancelled: true,
            },
            reason: reversalResult === 'reversed'
              ? `Supplier invoice GL journal_id link failed after GL post. Journal ${glJournal.id} reversed. Invoice ${invoice.id} cancelled.`
              : `CRITICAL: Supplier invoice GL journal_id link failed AND reversal failed. Journal ${glJournal.id} may be dangling. Invoice ${invoice.id} cancelled. Manual investigation required.`,
            ipAddress: req.ip,
            userAgent: req.get('user-agent'),
          });

          return res.status(500).json({
            error: reversalResult === 'reversed'
              ? 'Invoice posting failed after GL journal creation. The journal was reversed to prevent double posting. Please retry.'
              : 'Invoice posting failed after GL journal creation and automatic reversal failed. Manual investigation required.',
            ...(reversalResult === 'reversal_failed' ? { journalId: glJournal.id } : {}),
          });
        }
      }
    }
    // ── End GL Posting ────────────────────────────────────────────────────

    // Fetch full invoice with supplier name for response
    const { data: fullInv, error: fullErr } = await supabase
      .from('supplier_invoices')
      .select('*, suppliers!supplier_id(name)')
      .eq('id', invoice.id)
      .single();
    if (fullErr) throw new Error(fullErr.message);

    const { data: invLines, error: ilErr } = await supabase
      .from('supplier_invoice_lines')
      .select('*, accounts!account_id(code, name)')
      .eq('invoice_id', invoice.id)
      .order('id');
    if (ilErr) throw new Error(ilErr.message);

    const { suppliers: sup, ...invRest } = fullInv;
    const flatLines = (invLines || []).map(row => {
      const { accounts: acct, ...lineRest } = row;
      return { ...lineRest, account_code: acct?.code || null, account_name: acct?.name || null };
    });

    // Fetch updated journal_id for audit (may have been set above)
    const linkedJournalId = fullInv.journal_id || null;

    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: userId,
      actionType: 'SUPPLIER_INVOICE_CREATED',
      entityType: 'SUPPLIER_INVOICE',
      entityId: invoice.id,
      beforeJson: null,
      afterJson: {
        supplierId: invoice.supplier_id,
        supplierName,
        invoiceNumber: invoice.invoice_number || null,
        invoiceDate: invoice.date,
        subtotalExVat: totals.subtotalExVat,
        vatAmount: totals.vatAmount,
        totalIncVat: totals.totalIncVat,
        journalId: linkedJournalId,
      },
      reason: 'Supplier invoice created',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.status(201).json({
      invoice: { ...invRest, supplier_name: sup?.name || null, lines: flatLines },
    });
  } catch (err) {
    console.error('POST /suppliers/invoices error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/invoices/:id', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const invoiceId = parseInt(req.params.id);
  try {
    const { data: inv, error: invErr } = await supabase
      .from('supplier_invoices')
      .select('*, suppliers!supplier_id(name, supplier_code, vat_number, email)')
      .eq('id', invoiceId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (invErr) throw new Error(invErr.message);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });

    const { data: linesData, error: lErr } = await supabase
      .from('supplier_invoice_lines')
      .select('*, accounts!account_id(code, name)')
      .eq('invoice_id', invoiceId)
      .order('id');
    if (lErr) throw new Error(lErr.message);

    const { suppliers: sup, ...invRest } = inv;
    const flatLines = (linesData || []).map(row => {
      const { accounts: acct, ...lineRest } = row;
      return { ...lineRest, account_code: acct?.code || null, account_name: acct?.name || null };
    });

    res.json({
      invoice: {
        ...invRest,
        supplier_name:  sup?.name          || null,
        supplier_code:  sup?.supplier_code || null,
        supplier_vat:   sup?.vat_number || null,
        supplier_email: sup?.email      || null,
        lines: flatLines,
      },
    });
  } catch (err) {
    console.error('GET /suppliers/invoices/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.put('/invoices/:id', authenticate, hasPermission('ap.invoice.edit'), async (req, res) => {
  const companyId = req.companyId;
  const invoiceId = parseInt(req.params.id);
  const {
    supplierId, invoiceNumber, reference, invoiceDate, dueDate,
    vatInclusive, lines, notes, status,
  } = req.body;

  if (!invoiceDate) return res.status(400).json({ error: 'Invoice date is required' });
  if (!lines || !lines.length) return res.status(400).json({ error: 'At least one line item is required' });

  try {
    // FIX (P4): select includes journal_id and current accounting amounts so that:
    //   (a) the VAT lock guard below actually fires (previously journal_id was not
    //       selected so existing.journal_id was always undefined → guard never ran)
    //   (b) we can detect accounting-impacting changes and trigger GL correction
    const { data: existing, error: chkErr } = await supabase
      .from('supplier_invoices')
      .select('id, status, supplier_id, journal_id, date, subtotal, vat_amount, total_amount')
      .eq('id', invoiceId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (chkErr) throw new Error(chkErr.message);
    if (!existing) return res.status(404).json({ error: 'Invoice not found' });
    if (existing.status === 'paid') {
      await AuditLogger.log({
        companyId,
        actorType: 'USER', actorId: req.user && req.user.id ? req.user.id : (req.user && req.user.userId ? req.user.userId : null),
        actionType: 'SUPPLIER_INVOICE_EDIT_BLOCKED',
        entityType: 'SUPPLIER_INVOICE', entityId: invoiceId,
        beforeJson: null,
        afterJson: { invoiceId, status: existing.status, reasonCode: 'INVOICE_PAID', reasonMessage: 'Cannot edit a paid invoice' },
        reason: 'Supplier invoice edit blocked: invoice is paid',
        ipAddress: req.ip, userAgent: req.get('user-agent'),
      });
      return res.status(400).json({ error: 'Cannot edit a paid invoice' });
    }

    // VAT period lock guard (now works correctly — journal_id is selected above)
    if (existing.journal_id) {
      const vatLock = await JournalService.isVatPeriodLocked(existing.journal_id);
      if (vatLock.locked) {
        await AuditLogger.log({
          companyId,
          actorType: 'USER', actorId: req.user && req.user.id ? req.user.id : (req.user && req.user.userId ? req.user.userId : null),
          actionType: 'SUPPLIER_INVOICE_EDIT_BLOCKED',
          entityType: 'SUPPLIER_INVOICE', entityId: invoiceId,
          beforeJson: null,
          afterJson: { invoiceId, status: existing.status, journalId: existing.journal_id, vatPeriodKey: vatLock.periodKey, reasonCode: 'VAT_PERIOD_LOCKED', reasonMessage: `Invoice is in locked VAT period ${vatLock.periodKey}` },
          reason: `Supplier invoice edit blocked: VAT period ${vatLock.periodKey} is locked`,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        });
        return res.status(403).json({
          error: `Cannot edit this invoice — it is included in locked VAT period ${vatLock.periodKey}. VAT periods that have been locked cannot be changed.`,
        });
      }
    }

    // Calculate new totals from submitted lines (unchanged logic)
    const processedLines = lines.map((l, i) => {
      const { subtotalExVat, vatAmount, totalIncVat } = calcLineVAT(
        l.quantity, l.unitPrice, l.vatRate != null ? l.vatRate : 15, vatInclusive === true
      );
      return {
        description:       l.description || '',
        accountId:         l.accountId ? parseInt(l.accountId) : null,
        quantity:          parseFloat(l.quantity) || 1,
        unitPrice:         parseFloat(l.unitPrice) || 0,
        lineSubtotalExVat: subtotalExVat,
        vatRate:           l.vatRate != null ? parseFloat(l.vatRate) : 15,
        vatAmount,
        lineTotalIncVat:   totalIncVat,
        sortOrder:         i,
      };
    });

    const newTotals = processedLines.reduce(
      (acc, l) => ({
        subtotalExVat: acc.subtotalExVat + l.lineSubtotalExVat,
        vatAmount:     acc.vatAmount     + l.vatAmount,
        totalIncVat:   acc.totalIncVat   + l.lineTotalIncVat,
      }),
      { subtotalExVat: 0, vatAmount: 0, totalIncVat: 0 }
    );

    // ── Detect accounting-impacting changes ───────────────────────────────────
    // Compares header totals, invoice date, and expense account IDs.
    // Any change here means the original posted journal no longer matches the
    // invoice — GL correction (reverse + replace) is required.
    const amountsChanged = (
      Math.abs(parseFloat(existing.subtotal    || 0) - newTotals.subtotalExVat) > 0.005 ||
      Math.abs(parseFloat(existing.vat_amount  || 0) - newTotals.vatAmount)     > 0.005 ||
      Math.abs(parseFloat(existing.total_amount || 0) - newTotals.totalIncVat) > 0.005
    );
    const dateChanged = existing.date !== invoiceDate;

    // Fetch existing line accounts to detect expense account reassignment
    const { data: existingLineRows } = await supabase
      .from('supplier_invoice_lines')
      .select('account_id')
      .eq('invoice_id', invoiceId)
      .order('id');
    const existingAcctIds = (existingLineRows || []).map(l => String(l.account_id || '')).sort().join(',');
    const newAcctIds      = processedLines.map(l => String(l.accountId || '')).sort().join(',');
    const accountsChanged = existingAcctIds !== newAcctIds;

    // GL correction is needed when the invoice has an original journal AND
    // at least one accounting-impacting field has changed.
    const needsGlCorrection = !!(existing.journal_id && (amountsChanged || dateChanged || accountsChanged));

    const userId = req.user && req.user.userId ? req.user.userId : null;

    // ── GL Correction (reverse original + post replacement) ───────────────────
    // Runs BEFORE the invoice row update so that if GL correction fails, the
    // invoice record is left unchanged (safe failure mode).
    //
    // Sequence:
    //   1. Create and post replacement journal   ← if this fails, abort cleanly
    //   2. Reverse the original journal          ← if this fails, undo step 1 and abort
    //   3. Update invoice row with new journal_id
    //   4. Replace invoice lines
    //
    // If no GL correction is needed (no accounting change, or no journal linked),
    // steps 1–2 are skipped and only the invoice record / lines are updated.
    let newJournalId = existing.journal_id; // default: keep existing link unchanged

    if (needsGlCorrection) {
      // Load supplier name for journal description
      const { data: supRow } = await supabase
        .from('suppliers')
        .select('name')
        .eq('id', existing.supplier_id)
        .eq('company_id', companyId)
        .maybeSingle();
      const supplierName = supRow?.name || 'Supplier';

      // AP account is mandatory for GL correction
      const apAccount = await getRoleAccount(companyId, 'ap_control');
      if (!apAccount) {
        return res.status(400).json({
          error: 'GL correction cannot proceed: ' + missingRoleMessage('ap_control'),
        });
      }

      // Build new GL lines from edited invoice data
      const newGlLines = [];
      for (const l of processedLines) {
        if (l.accountId && l.lineSubtotalExVat > 0) {
          newGlLines.push({
            accountId:   l.accountId,
            debit:       l.lineSubtotalExVat,
            credit:      0,
            description: l.description || 'Supplier Invoice line',
          });
        }
      }
      if (newTotals.vatAmount > 0) {
        const vatInputAccount = await getRoleAccount(companyId, 'vat_input');
        if (vatInputAccount) {
          newGlLines.push({
            accountId:   vatInputAccount.id,
            debit:       newTotals.vatAmount,
            credit:      0,
            description: 'VAT Input (Claimable)',
          });
        }
      }
      newGlLines.push({
        accountId:   apAccount.id,
        debit:       0,
        credit:      newTotals.totalIncVat,
        description: `Supplier: ${supplierName}`,
      });

      if (!newGlLines.some(l => l.debit > 0)) {
        return res.status(400).json({
          error: 'GL correction aborted: no debit lines could be built from the edited invoice. Ensure expense accounts are assigned to all line items.',
        });
      }

      // ── Step 1: Create and post replacement journal ───────────────────────
      let replacementJournalId;
      try {
        const replacementDraft = await JournalService.createDraftJournal({
          companyId,
          date:            invoiceDate,
          reference:       invoiceNumber || null,
          description:     `AP Invoice (Corrected): ${supplierName}${invoiceNumber ? ' ' + invoiceNumber : ''}`,
          sourceType:      'supplier_invoice',
          createdByUserId: userId,
          lines:           newGlLines,
          metadata:        { correctedInvoiceId: invoiceId, replacesJournalId: existing.journal_id },
        });
        await JournalService.postJournal(replacementDraft.id, companyId, userId);
        replacementJournalId = replacementDraft.id;
      } catch (replErr) {
        // Replacement failed before any reversal — invoice unchanged, fully safe
        throw new Error(`GL correction failed — replacement journal could not be created or posted: ${replErr.message}. Invoice has not been changed.`);
      }

      // ── Step 2: Reverse the original journal ─────────────────────────────
      try {
        await JournalService.reverseJournal(
          existing.journal_id,
          companyId,
          userId,
          `Invoice #${invoiceId} edited — original posting voided; replaced by journal ${replacementJournalId}`
        );
      } catch (revErr) {
        // Reversal failed after replacement was posted — attempt to undo the
        // replacement by reversing it so we return to a clean slate.
        console.error(`[Suppliers] P4: original journal ${existing.journal_id} reversal failed for invoice ${invoiceId} after replacement ${replacementJournalId} was posted. Attempting cleanup reversal...`);
        try {
          await JournalService.reverseJournal(
            replacementJournalId,
            companyId,
            userId,
            `Cleanup: reversal of failed GL correction for invoice ${invoiceId}`
          );
          // Cleanup succeeded — return error, invoice unchanged
          throw new Error(`GL correction failed — original journal reversal failed and has been rolled back: ${revErr.message}. Invoice has not been changed.`);
        } catch (cleanupErr) {
          if (cleanupErr.message.startsWith('GL correction failed')) throw cleanupErr;
          // Cleanup also failed — this is a critical inconsistent state
          console.error(`[Suppliers] CRITICAL: GL cleanup failed for invoice ${invoiceId}. Replacement journal ${replacementJournalId} is posted AND original journal ${existing.journal_id} is NOT reversed. Manual correction required.`, cleanupErr.message);
          throw new Error(
            `GL correction entered inconsistent state for invoice ${invoiceId}. ` +
            `Replacement journal ${replacementJournalId} was posted but original journal ${existing.journal_id} could not be reversed. ` +
            `Manual correction is required — contact your accountant.`
          );
        }
      }

      newJournalId = replacementJournalId;
    }

    // ── Atomic update: header + lines in a single pg transaction ─────────────
    // GL correction (above) already ran and is committed. Now the invoice record
    // update, line deletion and line re-insertion are wrapped atomically so that
    // a line-insert failure cannot leave the header updated with zero lines.
    const dbClient = await db.getClient();
    try {
      await dbClient.query('BEGIN');

      // Column names verified against the live PostgREST schema (2026-08-24) —
      // same real-column set as POST /invoices above (date/subtotal/total_amount,
      // no vat_inclusive/reference columns).
      await dbClient.query(
        `UPDATE supplier_invoices
         SET supplier_id      = $1,
             invoice_number   = $2,
             supplier_ref     = $3,
             date             = $4,
             due_date         = $5,
             subtotal         = $6,
             vat_amount       = $7,
             total_amount     = $8,
             notes            = $9,
             status           = $10,
             journal_id       = $11,
             updated_at       = $12
         WHERE id = $13 AND company_id = $14`,
        [
          supplierId ? parseInt(supplierId) : existing.supplier_id,
          invoiceNumber || null,
          reference || null,
          invoiceDate,
          dueDate || null,
          newTotals.subtotalExVat,
          newTotals.vatAmount,
          newTotals.totalIncVat,
          notes || null,
          status || existing.status,
          newJournalId,
          new Date().toISOString(),
          invoiceId,
          companyId,
        ]
      );

      // Delete all existing lines then re-insert the new set
      await dbClient.query(
        `DELETE FROM supplier_invoice_lines WHERE invoice_id = $1`,
        [invoiceId]
      );

      const lineVals = [];
      const lineParams = [];
      let p = 1;
      for (const l of processedLines) {
        lineVals.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
        lineParams.push(
          invoiceId,
          l.description,
          l.accountId || null,
          l.quantity,
          l.unitPrice,
          l.vatRate,
          l.lineSubtotalExVat
        );
      }
      await dbClient.query(
        `INSERT INTO supplier_invoice_lines
           (invoice_id, description, account_id, quantity, unit_price,
            vat_rate, line_total)
         VALUES ${lineVals.join(',')}`,
        lineParams
      );

      await dbClient.query('COMMIT');
    } catch (txErr) {
      await dbClient.query('ROLLBACK');
      throw txErr;
    } finally {
      dbClient.release();
    }
    // ── End atomic update ─────────────────────────────────────────────────────

    // Fetch updated invoice with lines for response
    const { data: fullInv, error: fullErr } = await supabase
      .from('supplier_invoices')
      .select('*, suppliers!supplier_id(name)')
      .eq('id', invoiceId)
      .single();
    if (fullErr) throw new Error(fullErr.message);

    const { data: invLines, error: ilErr } = await supabase
      .from('supplier_invoice_lines')
      .select('*, accounts!account_id(code, name)')
      .eq('invoice_id', invoiceId)
      .order('id');
    if (ilErr) throw new Error(ilErr.message);

    const { suppliers: sup, ...invRest } = fullInv;
    const flatLines = (invLines || []).map(row => {
      const { accounts: acct, ...lineRest } = row;
      return { ...lineRest, account_code: acct?.code || null, account_name: acct?.name || null };
    });

    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: userId,
      actionType: needsGlCorrection ? 'SUPPLIER_INVOICE_GL_CORRECTED' : 'SUPPLIER_INVOICE_UPDATED',
      entityType: 'SUPPLIER_INVOICE',
      entityId: invoiceId,
      beforeJson: {
        invoiceDate: existing.date,
        subtotalExVat: parseFloat(existing.subtotal || 0),
        vatAmount: parseFloat(existing.vat_amount || 0),
        totalIncVat: parseFloat(existing.total_amount || 0),
        journalId: existing.journal_id || null,
      },
      afterJson: {
        invoiceDate,
        subtotalExVat: newTotals.subtotalExVat,
        vatAmount: newTotals.vatAmount,
        totalIncVat: newTotals.totalIncVat,
        journalId: newJournalId || null,
        glCorrected: needsGlCorrection,
        originalJournalId: needsGlCorrection ? existing.journal_id : null,
        replacementJournalId: needsGlCorrection ? newJournalId : null,
      },
      reason: needsGlCorrection
        ? `Invoice edited — GL corrected (original journal reversed, replacement posted)`
        : 'Invoice updated (no accounting change)',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({
      invoice:        { ...invRest, supplier_name: sup?.name || null, lines: flatLines },
      journalCorrected: needsGlCorrection, // true when a GL reversal + replacement was performed
    });
  } catch (err) {
    console.error('PUT /suppliers/invoices/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Void Supplier Invoice ────────────────────────────────────────────────────
// POST /invoices/:id/void
//
// Formal void path for supplier invoices — mirrors the customer invoice void
// (POST /api/accounting/customer-invoices/:id/void).
//
// Guards (in order):
//   1. Invoice exists + belongs to company (company-scoped fetch)
//   2. Not already void (INVOICE_ALREADY_VOID → 409)
//   3. No payments applied (INVOICE_HAS_PAYMENTS → 409)
//   4. VAT period not locked (VAT_PERIOD_LOCKED → 409)
//   5. Reverse the GL journal (JournalService — concurrency-safe per ACC-HARDEN-017)
//   6. Conditional UPDATE: mark void only if still not void (rowCount guard)
//   7. Audit log
//
// Permission: ap.invoice.void (admin + accountant only)

router.post('/invoices/:id/void', authenticate, hasPermission('ap.invoice.void'), async (req, res) => {
  const companyId = req.companyId;
  const invoiceId = parseInt(req.params.id);
  const { reason } = req.body;
  const reqUserId  = req.user && req.user.userId ? req.user.userId : null;

  if (isNaN(invoiceId)) {
    return res.status(400).json({ error: 'Invalid invoice ID' });
  }

  try {
    // ── 1. Fetch invoice — company-scoped ────────────────────────────────────
    const { data: invoice, error: fetchErr } = await supabase
      .from('supplier_invoices')
      .select('*')
      .eq('id', invoiceId)
      .eq('company_id', companyId)
      .maybeSingle();

    if (fetchErr) throw new Error(fetchErr.message);
    if (!invoice) {
      return res.status(404).json({ error: 'Supplier invoice not found', errorCode: 'SUPPLIER_INVOICE_NOT_FOUND' });
    }

    // ── 2. Already-void guard ────────────────────────────────────────────────
    if (invoice.status === 'void') {
      await AuditLogger.log({
        companyId,
        actorType: 'USER', actorId: reqUserId,
        actionType: 'SUPPLIER_INVOICE_VOID_BLOCKED',
        entityType: 'SUPPLIER_INVOICE', entityId: invoiceId,
        beforeJson: null,
        afterJson: { invoiceId, status: invoice.status, reasonCode: 'INVOICE_ALREADY_VOID' },
        reason: 'Supplier invoice void blocked: already void',
        ipAddress: req.ip, userAgent: req.get('user-agent'),
      });
      return res.status(409).json({ error: 'Invoice is already void', errorCode: 'INVOICE_ALREADY_VOID' });
    }

    // ── 3. Payments-applied guard ────────────────────────────────────────────
    if (parseFloat(invoice.amount_paid || 0) > 0.005) {
      await AuditLogger.log({
        companyId,
        actorType: 'USER', actorId: reqUserId,
        actionType: 'SUPPLIER_INVOICE_VOID_BLOCKED',
        entityType: 'SUPPLIER_INVOICE', entityId: invoiceId,
        beforeJson: null,
        afterJson: { invoiceId, status: invoice.status, amountPaid: parseFloat(invoice.amount_paid || 0), reasonCode: 'INVOICE_HAS_PAYMENTS' },
        reason: 'Supplier invoice void blocked: payments applied',
        ipAddress: req.ip, userAgent: req.get('user-agent'),
      });
      return res.status(409).json({
        error: 'Cannot void a supplier invoice that has payments or credit notes applied. Reverse the payments and void the credit notes first.',
        errorCode: 'INVOICE_HAS_PAYMENTS',
      });
    }

    // ── 4. VAT period lock guard ──────────────────────────────────────────────
    if (invoice.journal_id) {
      const vatLock = await JournalService.isVatPeriodLocked(invoice.journal_id);
      if (vatLock.locked) {
        await AuditLogger.log({
          companyId,
          actorType: 'USER', actorId: reqUserId,
          actionType: 'SUPPLIER_INVOICE_VOID_BLOCKED',
          entityType: 'SUPPLIER_INVOICE', entityId: invoiceId,
          beforeJson: null,
          afterJson: { invoiceId, journalId: invoice.journal_id, vatPeriodKey: vatLock.periodKey, reasonCode: 'VAT_PERIOD_LOCKED' },
          reason: `Supplier invoice void blocked: VAT period ${vatLock.periodKey} is locked`,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        });
        return res.status(409).json({
          error: `Cannot void this invoice — its VAT has been included in locked VAT period ${vatLock.periodKey}. VAT periods that have been locked cannot be changed.`,
          errorCode: 'VAT_PERIOD_LOCKED',
        });
      }
    }

    // ── 5. Reverse the GL journal ─────────────────────────────────────────────
    // JournalService.reverseJournal is concurrency-safe (ACC-HARDEN-017):
    // conditional UPDATE + unique index prevent double-reversal.
    let reversalJournalId = null;
    if (invoice.journal_id) {
      const reversalJournal = await JournalService.reverseJournal(
        invoice.journal_id,
        companyId,
        reqUserId,
        reason ? `Void: ${reason}` : `Supplier invoice ${invoiceId} voided`
      );
      reversalJournalId = reversalJournal.id;
    }

    // ── 6. Mark invoice as void — conditional UPDATE (concurrency guard) ───────
    // Using native pg client to get rowCount. The WHERE predicate (status != 'void')
    // ensures a concurrent void request that already committed will prevent this
    // update from taking effect (rowCount=0 → throw → 409 for the second request).
    const voidClient = await db.getClient();
    let voidRowCount = 0;
    try {
      const voidResult = await voidClient.query(
        `UPDATE supplier_invoices
            SET status            = 'void',
                voided_at         = NOW(),
                voided_by_user_id = $1,
                void_reason       = $2,
                updated_at        = NOW()
          WHERE id = $3
            AND company_id = $4
            AND status != 'void'`,
        [reqUserId, reason || null, invoiceId, companyId]
      );
      voidRowCount = voidResult.rowCount;
    } finally {
      voidClient.release();
    }

    if (voidRowCount === 0) {
      return res.status(409).json({
        error: 'Invoice was concurrently voided by another request',
        errorCode: 'INVOICE_ALREADY_VOID',
      });
    }

    // ── 7. Audit log ──────────────────────────────────────────────────────────
    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId:   reqUserId,
      actionType: 'SUPPLIER_INVOICE_VOIDED',
      entityType: 'SUPPLIER_INVOICE',
      entityId:   invoiceId,
      beforeJson: {
        status:       invoice.status,
        journalId:    invoice.journal_id || null,
        totalIncVat:  parseFloat(invoice.total_amount),
        amountPaid:   parseFloat(invoice.amount_paid || 0),
      },
      afterJson: {
        status:             'void',
        reversalJournalId,
        voidReason:         reason || null,
        glReversed:         !!reversalJournalId,
      },
      reason:    reason || 'Supplier invoice voided',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({
      message:           'Supplier invoice voided',
      reversalJournalId,
    });
  } catch (err) {
    console.error('POST /suppliers/invoices/:id/void error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Purchase Orders ──────────────────────────────────────────────────────────

router.get('/orders', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const { supplierId, status } = req.query;
  try {
    let query = supabase
      .from('purchase_orders')
      .select('*, suppliers!supplier_id(name, supplier_code)')
      .eq('company_id', companyId);

    if (supplierId) query = query.eq('supplier_id', parseInt(supplierId));
    if (status)     query = query.eq('status', status);
    query = query.order('po_date', { ascending: false }).order('id', { ascending: false });

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    const orders = (data || []).map(row => {
      const { suppliers: sup, ...rest } = row;
      return { ...rest, supplier_name: sup?.name || null, supplier_code: sup?.supplier_code || null };
    });

    res.json({ orders });
  } catch (err) {
    console.error('GET /suppliers/orders error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/orders', authenticate, hasPermission('ap.invoice.create'), async (req, res) => {
  const companyId = req.companyId;
  const { supplierId, poNumber, poDate, expectedDate, vatInclusive, lines, notes } = req.body;

  if (!poDate)  return res.status(400).json({ error: 'PO date is required' });
  if (!lines || !lines.length) return res.status(400).json({ error: 'At least one line item is required' });

  try {
    // Auto-generate PO number if not provided
    let poNum = poNumber && poNumber.trim() ? poNumber.trim() : null;
    if (!poNum) {
      const { count, error: countErr } = await supabase
        .from('purchase_orders')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId);
      if (countErr) throw new Error(countErr.message);
      const n = (count || 0) + 1;
      const yr = new Date().getFullYear();
      poNum = `PO-${yr}-${String(n).padStart(4, '0')}`;
    }

    const processedLines = lines.map((l, i) => {
      const { subtotalExVat, vatAmount, totalIncVat } = calcLineVAT(
        l.quantity, l.unitPrice, l.vatRate != null ? l.vatRate : 15, vatInclusive === true
      );
      return {
        description:       l.description || '',
        quantity:          parseFloat(l.quantity) || 1,
        unitPrice:         parseFloat(l.unitPrice) || 0,
        lineSubtotalExVat: subtotalExVat,
        vatRate:           l.vatRate != null ? parseFloat(l.vatRate) : 15,
        vatAmount,
        lineTotalIncVat:   totalIncVat,
        sortOrder:         i,
      };
    });

    const totals = processedLines.reduce(
      (acc, l) => ({
        subtotalExVat: acc.subtotalExVat + l.lineSubtotalExVat,
        vatAmount:     acc.vatAmount     + l.vatAmount,
        totalIncVat:   acc.totalIncVat   + l.lineTotalIncVat,
      }),
      { subtotalExVat: 0, vatAmount: 0, totalIncVat: 0 }
    );

    const userId = req.user && req.user.userId ? req.user.userId : null;
    const { data: po, error: poErr } = await supabase
      .from('purchase_orders')
      .insert({
        company_id:          companyId,
        supplier_id:         supplierId ? parseInt(supplierId) : null,
        po_number:           poNum,
        po_date:             poDate,
        expected_date:       expectedDate || null,
        vat_inclusive:       vatInclusive === true,
        subtotal_ex_vat:     totals.subtotalExVat,
        vat_amount:          totals.vatAmount,
        total_inc_vat:       totals.totalIncVat,
        status:              'draft',
        notes:               notes || null,
        created_by_user_id:  userId,
      })
      .select()
      .single();
    if (poErr) throw new Error(poErr.message);

    const poLineInserts = processedLines.map(l => ({
      po_id:                po.id,
      description:          l.description,
      quantity:             l.quantity,
      unit_price:           l.unitPrice,
      line_subtotal_ex_vat: l.lineSubtotalExVat,
      vat_rate:             l.vatRate,
      vat_amount:           l.vatAmount,
      line_total_inc_vat:   l.lineTotalIncVat,
      sort_order:           l.sortOrder,
    }));
    const { error: plErr } = await supabase.from('purchase_order_lines').insert(poLineInserts);
    if (plErr) throw new Error(plErr.message);

    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: userId,
      actionType: 'PURCHASE_ORDER_CREATED',
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      beforeJson: null,
      afterJson: {
        poNumber: po.po_number,
        supplierId: supplierId || null,
        poDate,
        totalIncVat: totals.totalIncVat,
      },
      reason: 'Purchase order created',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.status(201).json({ order: po });
  } catch (err) {
    console.error('POST /suppliers/orders error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/orders/:id', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const poId = parseInt(req.params.id);
  try {
    const { data: po, error: poErr } = await supabase
      .from('purchase_orders')
      .select('*, suppliers!supplier_id(name)')
      .eq('id', poId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (poErr) throw new Error(poErr.message);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const { data: linesData, error: lErr } = await supabase
      .from('purchase_order_lines')
      .select('*')
      .eq('po_id', poId)
      .order('sort_order');
    if (lErr) throw new Error(lErr.message);

    const { suppliers: sup, ...poRest } = po;
    res.json({ order: { ...poRest, supplier_name: sup?.name || null, lines: linesData || [] } });
  } catch (err) {
    console.error('GET /suppliers/orders/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.put('/orders/:id/status', authenticate, hasPermission('ap.purchase_order.approve'), async (req, res) => {
  const companyId = req.companyId;
  const poId = parseInt(req.params.id);
  const { status } = req.body;
  const allowed = ['draft', 'approved', 'sent', 'received', 'cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${allowed.join(', ')}` });
  }

  try {
    const { data: po, error } = await supabase
      .from('purchase_orders')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', poId)
      .eq('company_id', companyId)
      .select()
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });

    const userId2 = req.user && req.user.userId ? req.user.userId : null;
    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: userId2,
      actionType: 'PURCHASE_ORDER_STATUS_CHANGED',
      entityType: 'PURCHASE_ORDER',
      entityId: poId,
      beforeJson: null,
      afterJson: { status },
      reason: `Purchase order status changed to ${status}`,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({ order: po });
  } catch (err) {
    console.error('PUT /suppliers/orders/:id/status error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Supplier Payments ────────────────────────────────────────────────────────

router.get('/payments', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const { supplierId, fromDate, toDate } = req.query;
  try {
    let query = supabase
      .from('supplier_payments')
      .select('*, suppliers!supplier_id(name, supplier_code)')
      .eq('company_id', companyId);

    if (supplierId) query = query.eq('supplier_id', parseInt(supplierId));
    if (fromDate)   query = query.gte('payment_date', fromDate);
    if (toDate)     query = query.lte('payment_date', toDate);
    query = query.order('payment_date', { ascending: false }).order('id', { ascending: false });

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    const payments = (data || []).map(row => {
      const { suppliers: sup, ...rest } = row;
      return { ...rest, supplier_name: sup?.name || null, supplier_code: sup?.supplier_code || null };
    });

    res.json({ payments });
  } catch (err) {
    console.error('GET /suppliers/payments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Supplier Payment Detail ──────────────────────────────────────────────────
// GET /payments/:id
//
// Forensic detail view for a single supplier payment (ACC-HARDEN-023).
// Returns: payment header enriched with supplier name/code, bank account
// name/code, created_by and reversed_by user names; all allocations joined
// with supplier invoice data; original GL journal with lines; reversal GL
// journal with lines if the payment has been reversed.
//
// All queries are company-scoped. Cross-company access returns 404.

router.get('/payments/:id', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const paymentId = parseInt(req.params.id);

  if (isNaN(paymentId)) {
    return res.status(400).json({ error: 'Invalid payment ID' });
  }

  try {
    // ── 1. Fetch payment — company-scoped ────────────────────────────────────
    const { data: payment, error: payErr } = await supabase
      .from('supplier_payments')
      .select('*')
      .eq('id', paymentId)
      .eq('company_id', companyId)
      .maybeSingle();

    if (payErr) throw new Error(payErr.message);
    if (!payment) {
      return res.status(404).json({ error: 'Supplier payment not found', errorCode: 'PAYMENT_NOT_FOUND' });
    }

    // ── 2. Parallel enrichment fetches ───────────────────────────────────────
    const [
      allocResult,
      supplierResult,
      bankAcctResult,
      createdByResult,
      reversedByResult,
      journalResult,
      revJournalResult,
    ] = await Promise.all([

      // Allocations — supplier_payment_allocations uses 'amount' (not amount_applied)
      supabase
        .from('supplier_payment_allocations')
        .select('invoice_id, amount')
        .eq('payment_id', paymentId),

      // Supplier name + code
      payment.supplier_id
        ? supabase
            .from('suppliers')
            .select('id, name, supplier_code')
            .eq('id', payment.supplier_id)
            .eq('company_id', companyId)
            .maybeSingle()
        : Promise.resolve({ data: null }),

      // Bank ledger account name + code
      payment.bank_ledger_account_id
        ? supabase
            .from('accounts')
            .select('id, code, name')
            .eq('id', payment.bank_ledger_account_id)
            .eq('company_id', companyId)
            .maybeSingle()
        : Promise.resolve({ data: null }),

      // Created-by user
      payment.created_by_user_id
        ? supabase
            .from('users')
            .select('id, full_name, username, email')
            .eq('id', payment.created_by_user_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),

      // Reversed-by user
      payment.reversed_by_user_id
        ? supabase
            .from('users')
            .select('id, full_name, username, email')
            .eq('id', payment.reversed_by_user_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),

      // Original GL journal header
      payment.journal_id
        ? supabase
            .from('journals')
            .select('id, date, reference, description, status, source_type, created_at')
            .eq('id', payment.journal_id)
            .eq('company_id', companyId)
            .maybeSingle()
        : Promise.resolve({ data: null }),

      // Reversal GL journal header
      payment.reversal_journal_id
        ? supabase
            .from('journals')
            .select('id, date, reference, description, status, source_type, created_at')
            .eq('id', payment.reversal_journal_id)
            .eq('company_id', companyId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (allocResult.error) throw new Error(allocResult.error.message);

    // ── 3. Enrich allocations with supplier invoice data ─────────────────────
    const rawAllocs = allocResult.data || [];
    let allocations = [];

    if (rawAllocs.length > 0) {
      const invoiceIds = [...new Set(rawAllocs.map(a => a.invoice_id))];
      const { data: invoices } = await supabase
        .from('supplier_invoices')
        .select('id, invoice_number, date, due_date, total_amount, amount_paid, status')
        .eq('company_id', companyId)
        .in('id', invoiceIds);

      const invMap = new Map((invoices || []).map(i => [i.id, i]));

      allocations = rawAllocs.map(alloc => {
        const inv     = invMap.get(alloc.invoice_id) || {};
        const total   = parseFloat(inv.total_amount || 0);
        const paid    = parseFloat(inv.amount_paid   || 0);
        const applied = parseFloat(alloc.amount       || 0);
        return {
          invoiceId:          alloc.invoice_id,
          invoiceNumber:      inv.invoice_number     || `#${alloc.invoice_id}`,
          invoiceDate:        inv.date               || null,
          invoiceDueDate:     inv.due_date           || null,
          invoiceTotal:       total,
          invoiceAmountPaid:  paid,
          invoiceOutstanding: Math.max(0, Math.round((total - paid) * 100) / 100),
          invoiceStatus:      inv.status             || null,
          amountApplied:      applied,
        };
      });
    }

    // ── 4. Fetch journal lines with account codes + names ────────────────────
    async function enrichJournalWithLines(journal) {
      if (!journal) return null;
      const { data: lines } = await supabase
        .from('journal_lines')
        .select('id, account_id, line_number, description, debit, credit')
        .eq('journal_id', journal.id)
        .order('line_number', { ascending: true });

      const accountIds = [...new Set((lines || []).map(l => l.account_id).filter(Boolean))];
      let accountMap = {};
      if (accountIds.length > 0) {
        const { data: accts } = await supabase
          .from('accounts')
          .select('id, code, name')
          .eq('company_id', companyId)
          .in('id', accountIds);
        (accts || []).forEach(a => { accountMap[a.id] = a; });
      }

      return {
        ...journal,
        lines: (lines || []).map(l => ({
          ...l,
          accountCode: accountMap[l.account_id]?.code || null,
          accountName: accountMap[l.account_id]?.name || null,
        })),
      };
    }

    const [originalJournal, reversalJournal] = await Promise.all([
      enrichJournalWithLines(journalResult.data   || null),
      enrichJournalWithLines(revJournalResult.data || null),
    ]);

    // ── 5. Build response ────────────────────────────────────────────────────
    const supplier      = supplierResult.data   || null;
    const bankAcct      = bankAcctResult.data   || null;
    const createdByUser  = createdByResult.data  || null;
    const reversedByUser = reversedByResult.data || null;

    res.json({
      payment: {
        ...payment,
        supplierName:          supplier?.name          || null,
        supplierCode:          supplier?.supplier_code || null,
        bankLedgerAccountCode: bankAcct?.code || null,
        bankLedgerAccountName: bankAcct?.name || null,
        createdByUserName:     createdByUser?.full_name  || createdByUser?.username  || null,
        createdByUsername:     createdByUser?.username   || null,
        reversedByUserName:    reversedByUser?.full_name || reversedByUser?.username || null,
        reversedByUsername:    reversedByUser?.username  || null,
      },
      allocations,
      journal:        originalJournal,
      reversalJournal,
    });
  } catch (err) {
    console.error('GET /suppliers/payments/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Reverse / Void Supplier Payment ─────────────────────────────────────────
// POST /payments/:id/void
//
// Formal reversal path for supplier payments.
//
// Execution order (DB-first):
//   1. Fetch payment — company-scoped
//   2. Guard: already reversed  → 409 PAYMENT_ALREADY_REVERSED
//   3. Load allocations for this payment
//   4. Atomic pg transaction (BEGIN/COMMIT/ROLLBACK):
//      a. Lock payment row FOR UPDATE — re-check is_reversed under lock
//      b. For each allocation: lock invoice row FOR UPDATE (ACC-HARDEN-015 pattern)
//      c. Reduce invoice amount_paid + recalculate status
//      d. UPDATE supplier_payment SET is_reversed=true WHERE is_reversed=false
//         (rowCount=0 → concurrent reversal guard → ROLLBACK)
//      e. COMMIT
//   5. Reverse GL journal (JournalService — concurrency-safe per ACC-HARDEN-017)
//      If GL reversal fails: payment is already marked reversed (AP correct),
//      GL requires manual correction. CRITICAL audit event logged.
//   6. Link reversal_journal_id back to payment row
//   7. Audit log — SUPPLIER_PAYMENT_REVERSED
//
// Why DB before GL:
//   If the DB transaction fails → GL untouched → clean state.
//   If DB commits but GL fails → payment is marked reversed, AP/invoices are
//   correct, GL requires manual correction. A retry sees is_reversed=true → 409
//   (no duplicate). Auditable and recoverable.
//
// Permission: ap.payment.void (admin + accountant only)

router.post('/payments/:id/void', authenticate, hasPermission('ap.payment.void'), async (req, res) => {
  const companyId = req.companyId;
  const paymentId = parseInt(req.params.id);
  const { reason } = req.body;
  const reqUserId  = req.user && req.user.userId ? req.user.userId : null;

  if (isNaN(paymentId)) {
    return res.status(400).json({ error: 'Invalid payment ID' });
  }

  try {
    // ── 1. Fetch payment — company-scoped ────────────────────────────────────
    const { data: payment, error: fetchErr } = await supabase
      .from('supplier_payments')
      .select('*')
      .eq('id', paymentId)
      .eq('company_id', companyId)
      .maybeSingle();

    if (fetchErr) throw new Error(fetchErr.message);
    if (!payment) {
      return res.status(404).json({ error: 'Supplier payment not found', errorCode: 'PAYMENT_NOT_FOUND' });
    }

    // ── 2. Already-reversed guard ────────────────────────────────────────────
    if (payment.is_reversed) {
      await AuditLogger.log({
        companyId,
        actorType: 'USER', actorId: reqUserId,
        actionType: 'SUPPLIER_PAYMENT_REVERSAL_BLOCKED',
        entityType: 'SUPPLIER_PAYMENT', entityId: paymentId,
        beforeJson: null,
        afterJson: { paymentId, reasonCode: 'PAYMENT_ALREADY_REVERSED' },
        reason: 'Supplier payment reversal blocked: already reversed',
        ipAddress: req.ip, userAgent: req.get('user-agent'),
      });
      return res.status(409).json({ error: 'Payment has already been reversed', errorCode: 'PAYMENT_ALREADY_REVERSED' });
    }

    // ── 2b. Bank line paid by this payment (Bank screen link, 2026-12-09) ─────
    // A reconciled line is part of a finished bank reconciliation — unreconcile it first.
    const linkedLine = await BankPartyLink.bankLineForJournal(companyId, payment.journal_id);
    if (linkedLine && linkedLine.status === 'reconciled') {
      return res.status(409).json({ error: 'This payment\'s bank line is reconciled. Unreconcile it on the Bank screen first, then void the payment.', errorCode: 'BANK_LINE_RECONCILED' });
    }

    // ── 3. Load allocations for this payment ─────────────────────────────────
    const { data: allocations, error: allocFetchErr } = await supabase
      .from('supplier_payment_allocations')
      .select('invoice_id, amount')
      .eq('payment_id', paymentId);

    if (allocFetchErr) throw new Error(allocFetchErr.message);

    // ── 4. Atomic DB transaction: reverse allocations + mark payment ──────────
    // DB-first: if this fails GL is untouched (clean state).
    // If DB commits but GL fails later: AP/invoice balances are correct;
    // only the GL bank/AP entries require manual correction.
    const revClient = await db.getClient();
    try {
      await revClient.query('BEGIN');

      // Lock the payment row — prevents concurrent reversal from proceeding
      const { rows: payLock } = await revClient.query(
        `SELECT id, is_reversed
           FROM supplier_payments
          WHERE id = $1 AND company_id = $2
          FOR UPDATE`,
        [paymentId, companyId]
      );
      if (!payLock.length || payLock[0].is_reversed) {
        await revClient.query('ROLLBACK');
        return res.status(409).json({ error: 'Payment has already been reversed', errorCode: 'PAYMENT_ALREADY_REVERSED' });
      }

      // For each allocated invoice: lock row, reduce amount_paid, recalculate status
      for (const alloc of (allocations || [])) {
        const allocAmount   = parseFloat(alloc.amount);
        const allocInvId    = parseInt(alloc.invoice_id);

        const { rows: invLock } = await revClient.query(
          `SELECT id, amount_paid, total_amount
             FROM supplier_invoices
            WHERE id = $1 AND company_id = $2
            FOR UPDATE`,
          [allocInvId, companyId]
        );
        if (!invLock.length) continue; // invoice may have been voided/deleted

        const inv              = invLock[0];
        const newAmountPaid    = Math.max(
          0,
          Math.round((parseFloat(inv.amount_paid) - allocAmount) * 100) / 100
        );
        const newStatus        = invoiceStatus(inv.total_amount, newAmountPaid);

        await revClient.query(
          `UPDATE supplier_invoices
              SET amount_paid = $1, status = $2, updated_at = NOW()
            WHERE id = $3 AND company_id = $4`,
          [newAmountPaid, newStatus, allocInvId, companyId]
        );
      }

      // Mark payment as reversed — conditional UPDATE (is_reversed = false predicate)
      // guards against any concurrent request that slipped past guard 2.
      const markResult = await revClient.query(
        `UPDATE supplier_payments
            SET is_reversed         = true,
                reversed_at         = NOW(),
                reversed_by_user_id = $1,
                reversal_reason     = $2,
                updated_at          = NOW()
          WHERE id = $3 AND company_id = $4
            AND is_reversed = false`,
        [reqUserId, reason || null, paymentId, companyId]
      );
      if (markResult.rowCount === 0) {
        await revClient.query('ROLLBACK');
        return res.status(409).json({ error: 'Payment was concurrently reversed by another request', errorCode: 'PAYMENT_ALREADY_REVERSED' });
      }

      await revClient.query('COMMIT');
    } catch (txErr) {
      await revClient.query('ROLLBACK');
      throw txErr;
    } finally {
      revClient.release();
    }

    // ── 5. Reverse GL journal ─────────────────────────────────────────────────
    // JournalService.reverseJournal is concurrency-safe (ACC-HARDEN-017).
    // Runs AFTER the DB commit so that a GL failure leaves a known, auditable
    // state: payment marked reversed (AP + invoice balances correct), GL requires
    // manual correction.
    let reversalJournalId = null;
    if (payment.journal_id) {
      try {
        const reversalJournal = await JournalService.reverseJournal(
          payment.journal_id,
          companyId,
          reqUserId,
          reason ? `Payment reversal: ${reason}` : `Supplier payment ${paymentId} reversed`
        );
        reversalJournalId = reversalJournal.id;

        // Link reversal journal back to the payment record (best-effort)
        await supabase
          .from('supplier_payments')
          .update({ reversal_journal_id: reversalJournalId })
          .eq('id', paymentId)
          .eq('company_id', companyId);

        // The journal is reversed — its bank line is free to be allocated again.
        if (linkedLine) {
          await BankPartyLink.freeBankLine(companyId, linkedLine.id).catch(e =>
            console.error(`[Suppliers] payment ${paymentId} voided but bank line ${linkedLine.id} not freed:`, e.message));
        }

      } catch (glErr) {
        // GL reversal failed after the DB commit. Payment is marked reversed
        // and invoice balances are correct, but the bank/AP GL entries still
        // show the original payment. Manual journal reversal required.
        console.error(`[Suppliers] CRITICAL: payment ${paymentId} marked reversed but GL journal ${payment.journal_id} reversal failed:`, glErr.message);
        await AuditLogger.log({
          companyId,
          actorType: 'SYSTEM', actorId: reqUserId,
          actionType: 'SUPPLIER_PAYMENT_REVERSAL_GL_FAILED',
          entityType: 'SUPPLIER_PAYMENT', entityId: paymentId,
          beforeJson: { journalId: payment.journal_id },
          afterJson: { paymentMarkedReversed: true, glReversalError: glErr.message },
          reason: `CRITICAL: Payment ${paymentId} DB-reversed but GL journal ${payment.journal_id} reversal failed. Manual GL correction required.`,
          ipAddress: req.ip, userAgent: req.get('user-agent'),
        });
        return res.json({
          message: 'Payment reversed. WARNING: GL journal reversal failed — manual correction of journal ' + payment.journal_id + ' is required.',
          reversalJournalId: null,
          glReversalFailed:  true,
          journalId:         payment.journal_id,
        });
      }
    }

    // ── 6. Audit log ──────────────────────────────────────────────────────────
    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId:   reqUserId,
      actionType: 'SUPPLIER_PAYMENT_REVERSED',
      entityType: 'SUPPLIER_PAYMENT',
      entityId:   paymentId,
      beforeJson: {
        is_reversed:      false,
        journalId:        payment.journal_id || null,
        amount:           parseFloat(payment.amount),
        allocationCount:  (allocations || []).length,
      },
      afterJson: {
        is_reversed:      true,
        reversalJournalId,
        reversalReason:   reason || null,
        glReversed:       !!reversalJournalId,
      },
      reason:    reason || 'Supplier payment reversed',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({ message: 'Supplier payment reversed', reversalJournalId });
  } catch (err) {
    console.error('POST /suppliers/payments/:id/void error:', err);
    res.status(500).json({ error: err.message });
  }
});

// STRICT mode: GL journal is created BEFORE payment is inserted.
// If GL posting fails the payment and allocations are never saved.
// bankLedgerAccountId is required — no silent GL skip.
router.post('/payments', authenticate, hasPermission('ap.payment.record'), async (req, res) => {
  const companyId = req.companyId;
  const {
    supplierId, paymentDate, paymentMethod, reference, amount, notes,
    allocations, bankLedgerAccountId, idempotencyKey: rawIdempotencyKey, bankTransactionId,
  } = req.body;
  // Any key → UUID column-safe (bot keys like "xero-pay-…" used to fail after the GL post).
  const idempotencyKey = toIdempotencyUuid(rawIdempotencyKey);

  if (!supplierId)  return res.status(400).json({ error: 'Supplier is required' });
  if (!paymentDate) return res.status(400).json({ error: 'Payment date is required' });
  if (!amount || parseFloat(amount) <= 0) return res.status(400).json({ error: 'Amount must be greater than 0' });
  if (!bankLedgerAccountId) {
    return res.status(422).json({ error: 'Bank ledger account is required before supplier payment can be recorded.' });
  }

  const paymentAmount = parseFloat(amount);
  const reqUserId     = req.user && req.user.userId ? req.user.userId : null;

  try {
    // ── Step 0: Idempotency pre-check ────────────────────────────────────────
    // Fast path: if this key was already committed, return the existing payment
    // without touching GL. Handles sequential retries and slow-network replays.
    if (idempotencyKey) {
      const { data: existingPay } = await supabase
        .from('supplier_payments')
        .select('*')
        .eq('company_id', companyId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (existingPay) {
        return res.status(200).json({ payment: existingPay, idempotentReplay: true });
      }
    }

    // ── Step 1: Verify supplier belongs to company ───────────────────────────
    const { data: supRow, error: supErr } = await supabase
      .from('suppliers')
      .select('id, name')
      .eq('id', parseInt(supplierId))
      .eq('company_id', companyId)
      .maybeSingle();
    if (supErr) throw new Error(supErr.message);
    if (!supRow) return res.status(400).json({ error: 'Supplier not found for this company' });

    // ── Step 2: Validate AP account exists ───────────────────────────────────
    const apAccount = await getRoleAccount(companyId, 'ap_control');
    if (!apAccount) {
      return res.status(422).json({
        error: missingRoleMessage('ap_control')
      });
    }

    // ── Step 3: Validate bank ledger account is active and postable ──────────
    const { data: bankAcct } = await supabase
      .from('accounts')
      .select('id, is_postable, is_active')
      .eq('id', parseInt(bankLedgerAccountId))
      .eq('company_id', companyId)
      .maybeSingle();

    if (!bankAcct || bankAcct.is_active === false) {
      return res.status(422).json({ error: 'Valid bank ledger account is required before supplier payment can be recorded.' });
    }
    if (bankAcct.is_postable === false) {
      return res.status(422).json({ error: 'The selected bank ledger account is a parent/header account and cannot be posted to directly. Select a posting sub-account.' });
    }

    // ── Step 4: Validate allocations ────────────────────────────────────────
    if (allocations && allocations.length > 0) {
      const allocTotal = allocations.reduce((s, a) => s + (parseFloat(a.amount) || 0), 0);
      if (Math.abs(allocTotal - paymentAmount) > 0.01) {
        return res.status(422).json({
          error: `Allocation total (${allocTotal.toFixed(2)}) does not equal payment amount (${paymentAmount.toFixed(2)}). Allocations must sum to the full payment amount.`
        });
      }

      for (const alloc of allocations) {
        if (!alloc.invoiceId || !alloc.amount) continue;
        const allocAmount = parseFloat(alloc.amount);
        const { data: inv } = await supabase
          .from('supplier_invoices')
          .select('amount_paid, total_amount, invoice_number')
          .eq('id', parseInt(alloc.invoiceId))
          .eq('company_id', companyId)
          .maybeSingle();
        if (!inv) {
          return res.status(422).json({ error: `Supplier invoice ${alloc.invoiceId} not found for this company.` });
        }
        const remaining = parseFloat(inv.total_amount) - parseFloat(inv.amount_paid || 0);
        if (allocAmount > remaining + 0.01) {
          return res.status(422).json({
            error: `Allocation of ${allocAmount.toFixed(2)} exceeds outstanding balance of ${remaining.toFixed(2)} on invoice ${inv.invoice_number || alloc.invoiceId}.`
          });
        }
      }
    }

    // ── Step 4b: Paying a specific bank line (Bank screen, 2026-12-09) ───────
    // The line must be unmatched, money out, the same amount and this bank account.
    // Checked BEFORE anything is posted; the link is made after the payment commits.
    if (bankTransactionId) {
      try {
        await BankPartyLink.checkBankLine(companyId, bankTransactionId, { kind: 'supplier', amount: paymentAmount, bankLedgerAccountId });
      } catch (lineErr) {
        if (lineErr.statusCode) return res.status(lineErr.statusCode).json({ error: lineErr.message, errorCode: lineErr.errorCode });
        throw lineErr;
      }
    }

    // ── Step 5: Create and post GL journal BEFORE inserting payment ──────────
    // DR AP (2000) / CR Bank
    const glJournal = await JournalService.createDraftJournal({
      companyId,
      date:            paymentDate,
      reference:       reference || null,
      description:     `AP Payment: ${supRow.name}`,
      sourceType:      'supplier_payment',
      createdByUserId: reqUserId,
      lines: [
        { accountId: apAccount.id,              debit: paymentAmount, credit: 0,             description: 'Accounts Payable cleared' },
        { accountId: parseInt(bankLedgerAccountId), debit: 0,         credit: paymentAmount, description: 'Bank payment out' },
      ],
    });
    await JournalService.postJournal(glJournal.id, companyId, reqUserId);

    // ── Step 6: Insert payment (journal_id already known) ────────────────────
    const { data: payment, error: payErr } = await supabase
      .from('supplier_payments')
      .insert({
        company_id:             companyId,
        supplier_id:            parseInt(supplierId),
        payment_date:           paymentDate,
        payment_method:         paymentMethod || 'bank_transfer',
        reference:              reference || null,
        amount:                 paymentAmount,
        notes:                  notes || null,
        bank_ledger_account_id: parseInt(bankLedgerAccountId),
        created_by_user_id:     reqUserId,
        journal_id:             glJournal.id,
        idempotency_key:        idempotencyKey || null,
      })
      .select()
      .single();

    if (payErr) {
      // Handle idempotency key conflict: a concurrent request already committed
      // this payment. Reverse the duplicate GL journal we just posted and return
      // the winning payment record.
      if (idempotencyKey && payErr.code === '23505') {
        await JournalService.reverseJournal(glJournal.id, companyId, reqUserId,
          `Auto-reversal: duplicate submission of supplier payment (${supRow.name}) — the first submission was kept`).catch(rErr => {
          console.error(`[Suppliers] IDEMPOTENCY: journal ${glJournal.id} reversed for concurrent duplicate key ${idempotencyKey}:`, rErr.message);
        });
        const { data: winnerPay } = await supabase
          .from('supplier_payments')
          .select('*')
          .eq('company_id', companyId)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle();
        if (winnerPay) {
          return res.status(200).json({ payment: winnerPay, idempotentReplay: true });
        }
      }
      // GL posted but payment row failed for a non-idempotency reason — reverse journal.
      // 2026-12-08: the reversal used to carry no reason ("Reason: undefined") and the
      // user only saw the raw DB error, so it was not clear the payment was NOT recorded.
      console.error(`[Suppliers] payment insert failed after GL post (journal ${glJournal.id}):`, payErr.code, payErr.message);
      let reversed = true;
      await JournalService.reverseJournal(glJournal.id, companyId, reqUserId,
        `Auto-reversal: supplier payment to ${supRow.name} could not be saved after posting — ${payErr.message}`).catch(rErr => {
        reversed = false;
        console.error(`[Suppliers] CRITICAL: journal ${glJournal.id} posted but payment insert failed AND reversal failed:`, rErr.message);
      });
      return res.status(500).json({
        error: reversed
          ? `The payment was NOT recorded: it could not be saved (${payErr.message}). The ledger entry was reversed automatically, so nothing changed — please try again.`
          : `The payment was NOT recorded (${payErr.message}) and the automatic reversal of journal ${glJournal.id} also failed — reverse that journal manually before trying again.`,
        errorCode: 'PAYMENT_NOT_SAVED',
        journalId: glJournal.id,
        journalReversed: reversed,
      });
    }

    // ── Step 7: Apply allocations atomically under row-level locks ─────────────
    // Uses SELECT FOR UPDATE to serialize concurrent allocation writes on the
    // same invoice row. All allocations for this payment commit as one unit —
    // no partial states, no stale-read balance corruption.
    //
    // Why here and not in Step 4: Step 4 is a fast pre-check. Step 7 is the
    // authoritative check — the balance is validated inside the lock so two
    // concurrent payments cannot both pass Step 4 and then both over-allocate.
    // Company-link "they paid" note (2026-08-21, Ruan's explicit call: no
    // automatic cross-company payment reconciliation — just enough visibility
    // that the sending company knows to look out for proof of payment).
    // Collected during the loop below, notified best-effort AFTER commit.
    const justPaidInvoiceIds = [];

    if (allocations && allocations.length) {
      const allocClient = await db.getClient();
      try {
        await allocClient.query('BEGIN');

        for (const alloc of allocations) {
          if (!alloc.invoiceId || !alloc.amount) continue;

          const allocAmount    = parseFloat(alloc.amount);
          const allocInvoiceId = parseInt(alloc.invoiceId);

          // Lock the invoice row — no other transaction can update amount_paid
          // for this invoice until this transaction commits or rolls back.
          const { rows: lockRows } = await allocClient.query(
            `SELECT id, amount_paid, total_amount
             FROM supplier_invoices
             WHERE id = $1 AND company_id = $2
             FOR UPDATE`,
            [allocInvoiceId, companyId]
          );
          if (!lockRows.length) {
            await allocClient.query('ROLLBACK');
            return res.status(422).json({ error: `Supplier invoice ${allocInvoiceId} not found — allocation aborted.` });
          }

          const inv               = lockRows[0];
          const currentAmountPaid = parseFloat(inv.amount_paid || 0);
          const newAmountPaid     = Math.round((currentAmountPaid + allocAmount) * 100) / 100;
          const totalIncVat       = parseFloat(inv.total_amount);

          // Authoritative overpayment guard — checked with locked, current data.
          if (newAmountPaid > totalIncVat + 0.015) {
            await allocClient.query('ROLLBACK');
            const remaining = Math.round((totalIncVat - currentAmountPaid) * 100) / 100;
            return res.status(422).json({
              error: `Allocation of ${allocAmount.toFixed(2)} would exceed the outstanding balance of ${remaining.toFixed(2)} on invoice ${allocInvoiceId}. A concurrent payment may have already been applied.`,
              errorCode: 'ALLOCATION_OVERPAYMENT',
            });
          }

          const newStatus = invoiceStatus(totalIncVat, newAmountPaid);
          if (newStatus === 'paid') justPaidInvoiceIds.push(allocInvoiceId);

          await allocClient.query(
            `UPDATE supplier_invoices
             SET amount_paid = $1, status = $2, updated_at = NOW()
             WHERE id = $3 AND company_id = $4`,
            [newAmountPaid, newStatus, allocInvoiceId, companyId]
          );

          // Idempotent insert: ON CONFLICT replaces amount so a replayed
          // request does not create a duplicate allocation row.
          await allocClient.query(
            `INSERT INTO supplier_payment_allocations (payment_id, invoice_id, amount)
             VALUES ($1, $2, $3)
             ON CONFLICT (payment_id, invoice_id) DO UPDATE SET amount = EXCLUDED.amount`,
            [payment.id, allocInvoiceId, allocAmount]
          );
        }

        await allocClient.query('COMMIT');
      } catch (allocTxErr) {
        await allocClient.query('ROLLBACK');
        throw allocTxErr;
      } finally {
        allocClient.release();
      }
    }

    // Company-link "they paid" note — best-effort, never blocks or fails
    // this already-committed payment. See notifyLinkedCustomerOfPayment().
    for (const paidInvoiceId of justPaidInvoiceIds) {
      try {
        await notifyLinkedCustomerOfPayment({ companyId, supplierInvoiceId: paidInvoiceId });
      } catch (noteErr) {
        console.error('[Suppliers] Company-link payment note failed (non-fatal):', noteErr.message);
      }
    }

    // ── Step 7b: Link the bank line to this payment's journal ────────────────
    let bankLinked = null;
    if (bankTransactionId) {
      try {
        bankLinked = await BankPartyLink.linkBankLine(companyId, bankTransactionId, glJournal.id, reqUserId,
          { kind: 'supplier', controlAccountId: apAccount.id, controlAccountName: apAccount.name || 'Accounts Payable' });
      } catch (linkErr) {
        bankLinked = false;
        console.error(`[Suppliers] payment ${payment.id} recorded but bank line ${bankTransactionId} link failed:`, linkErr.message);
      }
    }

    // ── Step 8: Audit log ────────────────────────────────────────────────────
    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId:   reqUserId,
      actionType: 'SUPPLIER_PAYMENT_RECORDED',
      entityType: 'SUPPLIER_PAYMENT',
      entityId:   payment.id,
      beforeJson: null,
      afterJson: {
        supplierId:     parseInt(supplierId),
        paymentDate,
        paymentMethod:  paymentMethod || 'bank_transfer',
        amount:         paymentAmount,
        allocationCount: allocations ? allocations.length : 0,
        journalId:      glJournal.id,
        bankTransactionId: bankTransactionId ? parseInt(bankTransactionId, 10) : null,
        bankLinked,
      },
      reason:    'Supplier payment recorded',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    if (bankLinked === false) {
      // Rare race: the line was allocated by someone else between the check and the link.
      return res.status(201).json({ payment, bankLinked: false,
        warning: 'The payment was recorded, but the bank line was allocated by someone else in the meantime — check that line on the Bank screen so the bank is not counted twice.' });
    }
    res.status(201).json({ payment, bankLinked });
  } catch (err) {
    console.error('POST /suppliers/payments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Purchase Analysis ────────────────────────────────────────────────────────
// Real replacement for the previously 100%-hardcoded purchase-analysis.html.
// Column names verified against the live PostgREST schema (2026-08-24) —
// supplier_invoices actually has date/subtotal/total_amount (same naming as
// customer_invoices), not invoice_date/subtotal_ex_vat as first assumed from
// reading this file's own (also-wrong) raw-SQL insert further up; and
// supplier_invoice_lines only has line_total, not line_subtotal_ex_vat.
// Spend is ex-VAT (subtotal/line_total), matching how expense is recognized.
/**
 * Purchase analysis — ONE computation for the JSON report and the PDF (2026-12-02;
 * the two routes used to carry separate copies). Spend is ex VAT: posted supplier
 * invoices minus POSTED supplier credit notes (migration 203) in the date range,
 * netted per supplier, per month and per account (credit note lines carry the
 * account the cost was reversed from).
 */
async function computePurchaseAnalysis(companyId, fromDate, toDate) {
  const r2 = n => Math.round(n * 100) / 100;
  let q = supabase
    .from('supplier_invoices')
    .select('id, supplier_id, date, subtotal, suppliers!supplier_id(name)')
    .eq('company_id', companyId)
    .not('status', 'in', '("draft","void","cancelled")');
  if (fromDate) q = q.gte('date', fromDate);
  if (toDate)   q = q.lte('date', toDate);
  let cq = supabase
    .from('supplier_credit_notes')
    .select('id, supplier_id, credit_note_date, subtotal_ex_vat, suppliers!supplier_id(name)')
    .eq('company_id', companyId)
    .eq('status', 'posted');
  if (fromDate) cq = cq.gte('credit_note_date', fromDate);
  if (toDate)   cq = cq.lte('credit_note_date', toDate);
  const [{ data: invoices, error }, { data: credits, error: cErr }] = await Promise.all([q, cq]);
  if (error) throw new Error(error.message);
  if (cErr) throw new Error(cErr.message);

  const bySupplierMap = {};
  const byMonthMap = {};
  const supplierEntry = (id, name) => {
    const key = id ? `id:${id}` : 'unknown';
    if (!bySupplierMap[key]) bySupplierMap[key] = { supplierId: id || null, supplierName: name || 'Unknown', invoiceCount: 0, creditNoteCount: 0, spend: 0 };
    return bySupplierMap[key];
  };
  const addMonth = (date, amount) => {
    const monthKey = String(date || '').slice(0, 7);
    if (monthKey) byMonthMap[monthKey] = r2((byMonthMap[monthKey] || 0) + amount);
  };
  for (const inv of invoices || []) {
    const spend = parseFloat(inv.subtotal) || 0;
    const e = supplierEntry(inv.supplier_id, inv.suppliers?.name);
    e.invoiceCount++;
    e.spend = r2(e.spend + spend);
    addMonth(inv.date, spend);
  }
  for (const cn of credits || []) {
    const credit = parseFloat(cn.subtotal_ex_vat) || 0;
    const e = supplierEntry(cn.supplier_id, cn.suppliers?.name);
    e.creditNoteCount++;
    e.spend = r2(e.spend - credit);
    addMonth(cn.credit_note_date, -credit);
  }

  // Spend by account, via the documents' own lines.
  const byAccountMap = {};
  const addAccount = (l, amount) => {
    const key = l.account_id || 'unassigned';
    if (!byAccountMap[key]) byAccountMap[key] = { accountId: l.account_id || null, accountCode: l.accounts?.code || null, accountName: l.accounts?.name || 'Unassigned', spend: 0 };
    byAccountMap[key].spend = r2(byAccountMap[key].spend + amount);
  };
  if ((invoices || []).length) {
    const { data: lines, error: lErr } = await supabase
      .from('supplier_invoice_lines')
      .select('line_total, account_id, accounts!account_id(code, name)')
      .in('invoice_id', invoices.map(i => i.id));
    if (lErr) throw new Error(lErr.message);
    (lines || []).forEach(l => addAccount(l, parseFloat(l.line_total) || 0));
  }
  if ((credits || []).length) {
    const { data: cLines, error: clErr } = await supabase
      .from('supplier_credit_note_lines')
      .select('subtotal_ex_vat, account_id, accounts!account_id(code, name)')
      .in('credit_note_id', credits.map(c => c.id));
    if (clErr) throw new Error(clErr.message);
    (cLines || []).forEach(l => addAccount(l, -(parseFloat(l.subtotal_ex_vat) || 0)));
  }

  const bySupplier = Object.values(bySupplierMap).sort((a, b) => b.spend - a.spend);
  const byAccount = Object.values(byAccountMap).sort((a, b) => b.spend - a.spend);
  const monthlyTrend = Object.entries(byMonthMap).sort(([a], [b]) => a.localeCompare(b)).map(([monthKey, spend]) => ({ monthKey, spend }));
  const totals = {
    invoiceCount: (invoices || []).length,
    creditNoteCount: (credits || []).length,
    spend: r2(bySupplier.reduce((s, c) => s + c.spend, 0)),
  };
  return { bySupplier, byAccount, monthlyTrend, totals };
}

router.get('/purchase-analysis', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Database not available' });
  try {
    const { fromDate, toDate } = req.query;
    res.json(await computePurchaseAnalysis(req.companyId, fromDate, toDate));
  } catch (err) {
    console.error('GET /suppliers/purchase-analysis error:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /purchase-analysis/pdf — the same computePurchaseAnalysis() as above, as a PDF.
 */
router.get('/purchase-analysis/pdf', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Database not available' });
  const companyId = req.companyId;
  const { fromDate, toDate } = req.query;
  try {
    const a = await computePurchaseAnalysis(companyId, fromDate, toDate);
    const byEntity = a.bySupplier.map(s => ({ name: s.supplierName, invoiceCount: s.invoiceCount, amount: s.spend }));
    const byAccount = a.byAccount.map(x => ({ accountCode: x.accountCode, accountName: x.accountName, amount: x.spend }));
    const monthlyTrend = a.monthlyTrend.map(m => ({ monthKey: m.monthKey, amount: m.spend }));
    const totals = { invoiceCount: a.totals.invoiceCount, amount: a.totals.spend };

    const { data: company } = await supabase.from('companies').select('company_name, trading_name, registration_number, vat_number').eq('id', companyId).maybeSingle();
    const pdfBuffer = await generateAnalysisPdf({
      company: company || {}, title: 'PURCHASE ANALYSIS', entityLabel: 'SUPPLIER', amountLabel: 'SPEND (net of credit notes)',
      fromDate: fromDate || '—', toDate: toDate || '—', byEntity, byAccount, monthlyTrend, totals,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="purchase-analysis.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('GET /suppliers/purchase-analysis/pdf error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Supplier Aging Report ────────────────────────────────────────────────────

async function computeAgedCreditors(companyId) {
    // Fetch unpaid / part-paid invoices with supplier details.
    // Column names verified against the live PostgREST schema (2026-08-24) —
    // supplier_invoices has date/total_amount, not invoice_date/total_inc_vat;
    // suppliers has supplier_code, not code. The prior version of this query
    // used the wrong names on both counts and had never actually been hit
    // successfully (0 supplier_invoices rows existed in the whole database).
    const { data: rows, error } = await supabase
      .from('supplier_invoices')
      .select('id, invoice_number, date, due_date, total_amount, amount_paid, supplier_id, suppliers!supplier_id(id, name, supplier_code)')
      .eq('company_id', companyId)
      .neq('status', 'paid')
      .neq('status', 'cancelled')
      .neq('status', 'void')      // audit R8: a voided invoice is not owed (amounts are kept on void)
      .neq('status', 'draft')
      .order('due_date');
    if (error) throw new Error(error.message);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Group by supplier and bucket into aging periods
    const supplierMap = {};
    for (const row of rows || []) {
      const outstanding = parseFloat(row.total_amount) - parseFloat(row.amount_paid);
      if (outstanding <= 0) continue; // skip fully-covered invoices

      const sup = row.suppliers;
      if (!sup) continue; // skip invoices with no linked supplier

      const sid = sup.id;
      if (!supplierMap[sid]) {
        supplierMap[sid] = {
          supplier_id:   sid,
          supplier_name: sup.name,
          supplier_code: sup.supplier_code,
          current:    0,
          days30:     0,
          days60:     0,
          days90:     0,
          days90plus: 0,
          total:      0,
        };
      }

      const dueDate = new Date(row.due_date);
      dueDate.setHours(0, 0, 0, 0);
      const daysOverdue = Math.floor((today - dueDate) / (1000 * 60 * 60 * 24));

      supplierMap[sid].total += outstanding;
      if (daysOverdue <= 0)        supplierMap[sid].current    += outstanding;
      else if (daysOverdue <= 30)  supplierMap[sid].days30     += outstanding;
      else if (daysOverdue <= 60)  supplierMap[sid].days60     += outstanding;
      else if (daysOverdue <= 90)  supplierMap[sid].days90     += outstanding;
      else                         supplierMap[sid].days90plus += outstanding;
    }

    // Supplier credit notes (migration 203): a credit linked to an invoice is already
    // in that invoice's amount_paid; what is left (unapplied credit) is shown as a
    // negative amount in the supplier's "current" bucket — same rule as aged debtors.
    const unapplied = await unappliedCreditBySupplier(companyId);
    if (unapplied.size) {
      const missing = [...unapplied.keys()].filter(id => !supplierMap[id]);
      let names = {};
      if (missing.length) {
        const { data: sups, error: sErr } = await supabase.from('suppliers').select('id, name, supplier_code').eq('company_id', companyId).in('id', missing);
        if (sErr) throw new Error(sErr.message);
        names = Object.fromEntries((sups || []).map(x => [x.id, x]));
      }
      for (const [sid, credit] of unapplied) {
        if (!supplierMap[sid]) {
          const sup = names[sid] || {};
          supplierMap[sid] = { supplier_id: sid, supplier_name: sup.name || 'Unknown supplier', supplier_code: sup.supplier_code || null,
            current: 0, days30: 0, days60: 0, days90: 0, days90plus: 0, total: 0 };
        }
        supplierMap[sid].current -= credit;
        supplierMap[sid].total -= credit;
        supplierMap[sid].unapplied_credit = Math.round(credit * 100) / 100;
      }
    }

    // Migration 209: historical open items (sub-ledger history imported for a client
    // that moved to Leo). FIFO, same rule as aged debtors. No history → nothing changes.
    const asAtIso = new Date().toISOString().slice(0, 10);
    const hist = await historicalOpenItemsByParty(companyId, 'supplier', asAtIso);
    if (hist.size) {
      const missingIds = [...hist.keys()].filter(id => !supplierMap[id]);
      let supNames = {};
      if (missingIds.length) {
        const { data: sups, error: sErr } = await supabase.from('suppliers').select('id, name, supplier_code').eq('company_id', companyId).in('id', missingIds);
        if (sErr) throw new Error(sErr.message);
        supNames = Object.fromEntries((sups || []).map(x => [x.id, x]));
      }
      for (const [sid, oi] of hist) {
        if (!oi.open.length && oi.unappliedCredit <= 0.005) continue;
        if (!supplierMap[sid]) {
          const sup = supNames[sid] || {};
          supplierMap[sid] = { supplier_id: sid, supplier_name: sup.name || 'Unknown supplier', supplier_code: sup.supplier_code || null,
            current: 0, days30: 0, days60: 0, days90: 0, days90plus: 0, total: 0 };
        }
        for (const item of oi.open) {
          const bucket = ageBucket(item.dueDate || item.date, asAtIso);
          supplierMap[sid][bucket] += item.remaining;
          supplierMap[sid].total += item.remaining;
        }
        if (oi.unappliedCredit > 0.005) {
          supplierMap[sid].current -= oi.unappliedCredit;
          supplierMap[sid].total -= oi.unappliedCredit;
        }
        supplierMap[sid].historical_balance = oi.balance;
      }
    }

    // Round to 2dp
    const aging = Object.values(supplierMap).map(s => ({
      ...s,
      current:    Math.round(s.current    * 100) / 100,
      days30:     Math.round(s.days30     * 100) / 100,
      days60:     Math.round(s.days60     * 100) / 100,
      days90:     Math.round(s.days90     * 100) / 100,
      days90plus: Math.round(s.days90plus * 100) / 100,
      total:      Math.round(s.total      * 100) / 100,
    }));

    return aging;
}

router.get('/aging', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  try {
    const aging = await computeAgedCreditors(req.companyId);
    res.json({ aging });
  } catch (err) {
    console.error('GET /suppliers/aging error:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /aging/pdf
 * Same computeAgedCreditors() as /aging above, rendered as a downloadable PDF.
 */
router.get('/aging/pdf', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  try {
    const aging = await computeAgedCreditors(req.companyId);
    const customers = aging.map(s => ({ customerName: s.supplier_name, current: s.current, days30: s.days30, days60: s.days60, days90: s.days90, days90plus: s.days90plus, total: s.total }));
    const totals = customers.reduce((acc, c) => ({
      current: acc.current + c.current, days30: acc.days30 + c.days30, days60: acc.days60 + c.days60,
      days90: acc.days90 + c.days90, days90plus: acc.days90plus + c.days90plus, total: acc.total + c.total,
    }), { current: 0, days30: 0, days60: 0, days90: 0, days90plus: 0, total: 0 });

    const { data: company } = await supabase
      .from('companies')
      .select('company_name, trading_name, registration_number, vat_number')
      .eq('id', req.companyId)
      .maybeSingle();

    const asAt = new Date().toISOString().slice(0, 10);
    const pdfBuffer = await generateAgingPdf({ company: company || {}, asAt, title: 'AGED CREDITORS', customers, totals });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="aged-creditors-${asAt}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('GET /suppliers/aging/pdf error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Supplier GET/:id and PUT/:id — must be last to avoid shadowing named routes ─

router.get('/:id', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  const companyId = req.companyId;
  const supplierId = parseInt(req.params.id);
  if (isNaN(supplierId)) return res.status(400).json({ error: 'Invalid supplier ID' });
  try {
    const { data: supplier, error: supErr } = await supabase
      .from('suppliers')
      .select('*')
      .eq('id', supplierId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (supErr) throw new Error(supErr.message);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    // Compute balance_owing: sum of (total_amount - amount_paid) for unpaid/part-paid invoices
    const { data: invRows, error: invErr } = await supabase
      .from('supplier_invoices')
      .select('total_amount, amount_paid')
      .eq('company_id', companyId)
      .eq('supplier_id', supplierId)
      .neq('status', 'paid')
      .neq('status', 'cancelled')
      .neq('status', 'void')      // audit R8: a voided invoice is not owed (amounts are kept on void)
      .neq('status', 'draft');
    if (invErr) throw new Error(invErr.message);

    const unappliedCredit = (await unappliedCreditBySupplier(companyId, { supplierId })).get(supplierId) || 0;
    const balance_owing = Math.round(
      ((invRows || []).reduce(
        (sum, r) => sum + (parseFloat(r.total_amount) - parseFloat(r.amount_paid)), 0
      ) - unappliedCredit) * 100
    ) / 100;

    res.json({ supplier: { ...supplier, balance_owing } });
  } catch (err) {
    console.error('GET /suppliers/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', authenticate, hasPermission('ap.invoice.edit'), async (req, res) => {
  const companyId = req.companyId;
  const supplierId = parseInt(req.params.id);
  if (isNaN(supplierId)) return res.status(400).json({ error: 'Invalid supplier ID' });
  const {
    name, type, contactName, email, phone,
    vatNumber, registrationNumber, address, city, postalCode,
    paymentTerms, defaultAccountId: _defaultAccountId, bankName, bankAccountNumber, bankBranchCode, notes, isActive,
  } = req.body;

  if (!name || !name.trim()) return res.status(400).json({ error: 'Supplier name is required' });

  try {
    // Check supplier exists for this company
    const { data: existing, error: chkErr } = await supabase
      .from('suppliers')
      .select('id, name, bank_name, bank_account, bank_branch_code')
      .eq('id', supplierId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (chkErr) throw new Error(chkErr.message);
    if (!existing) return res.status(404).json({ error: 'Supplier not found' });
    if (req.user.role === 'arap_clerk') {
      const changed = (sent, cur) => sent !== undefined && _bankVal(sent) !== _bankVal(cur);
      if (changed(bankName, existing.bank_name) || changed(bankAccountNumber, existing.bank_account)
          || changed(bankBranchCode, existing.bank_branch_code)) {
        return res.status(403).json({ error: BANK_FIELD_LOCK_MSG, code: 'SUPPLIER_BANK_LOCKED' });
      }
    }

    // Patch semantics: only touch fields actually present in the request body.
    // Previously every field defaulted unconditionally (field || null), so a
    // partial save (e.g. Contacts editing just phone/email) silently wiped
    // every field it didn't send — VAT number, banking, address, GL default
    // account, etc. — on every edit.
    const updates = { updated_at: new Date().toISOString() };
    if (name                !== undefined) updates.name                = name.trim();
    if (type                !== undefined) updates.type                = type || 'company';
    if (contactName         !== undefined) updates.contact_name        = contactName || null;
    if (email                !== undefined) updates.email               = email || null;
    if (phone                !== undefined) updates.phone               = phone || null;
    if (vatNumber            !== undefined) updates.vat_number          = vatNumber || null;
    if (registrationNumber   !== undefined) updates.registration_number = registrationNumber || null;
    if (address              !== undefined) updates.address             = address || null;
    if (city                 !== undefined) updates.city                = city || null;
    if (postalCode           !== undefined) updates.postal_code         = postalCode || null;
    if (paymentTerms         !== undefined) updates.payment_terms       = paymentTerms != null ? parseInt(paymentTerms) : 30;
    // NOTE: defaultAccountId is accepted from the request body but not
    // persisted — no frontend page sends it and suppliers has no matching
    // column (confirmed via repo-wide search, 2026-08-24).
    if (bankName             !== undefined) updates.bank_name           = bankName || null;
    if (bankAccountNumber    !== undefined) updates.bank_account        = bankAccountNumber || null;
    if (bankBranchCode       !== undefined) updates.bank_branch_code    = bankBranchCode || null;
    if (notes                !== undefined) updates.notes               = notes || null;
    if (isActive             !== undefined) updates.is_active           = isActive !== false;

    const { data: supplier, error: updErr } = await supabase
      .from('suppliers')
      .update(updates)
      .eq('id', supplierId)
      .eq('company_id', companyId)
      .select()
      .single();
    if (updErr) throw new Error(updErr.message);

    const userIdPut = req.user && req.user.userId ? req.user.userId : null;
    await AuditLogger.log({
      companyId,
      actorType: 'USER',
      actorId: userIdPut,
      actionType: 'SUPPLIER_UPDATED',
      entityType: 'SUPPLIER',
      entityId: supplierId,
      beforeJson: { name: existing.name },
      afterJson: { name: name.trim(), vatNumber: vatNumber || null, isActive: isActive !== false },
      reason: 'Supplier updated',
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({ supplier });
  } catch (err) {
    console.error('PUT /suppliers/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /invoices/ocr
// ─────────────────────────────────────────────────────────────────────────────
// Upload an invoice image (JPG / PNG / WEBP) or text/scanned PDF and extract
// structured invoice data using OCR.
//
// IMPORTANT:
//   - This endpoint NEVER writes to the database.
//   - All extracted fields are tagged status='UNVERIFIED'.
//   - The caller must display extracted values for user confirmation before
//     creating a real supplier invoice via POST /invoices.
//
// Request  : multipart/form-data with field name "file"
// Response : InvoiceExtractionResult (see invoice-ocr-service.js for shape)
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/invoices/ocr',
  authenticate,
  hasPermission('ap.invoice.create'),
  invoiceUpload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          error: 'No file uploaded. Send the invoice image or PDF in form field "file".',
        });
      }

      const isPdf = req.file.mimetype === 'application/pdf' ||
                    path.extname(req.file.originalname).toLowerCase() === '.pdf';

      const result = isPdf
        ? await InvoiceOcrService.parseInvoicePdf(req.file.buffer, req.file.originalname)
        : await InvoiceOcrService.parseInvoiceImage(req.file.buffer, req.file.originalname);

      // Always set status=UNVERIFIED regardless of extraction result
      return res.json({ ...result, status: result.status || 'UNVERIFIED' });

    } catch (err) {
      console.error('[suppliers/invoices/ocr] Error:', err);

      // Multer file-type rejection
      if (err.message && err.message.includes('accepted for invoice OCR')) {
        return res.status(400).json({ error: err.message });
      }

      return res.status(500).json({
        error: 'OCR processing failed: ' + (err.message || 'Unknown error'),
      });
    }
  }
);

module.exports = router;
