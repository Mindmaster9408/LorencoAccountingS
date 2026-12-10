const express = require('express');
const { supabase } = require('../../../config/database');
const { getRoleAccount, missingRoleMessage } = require('../services/accountRoles'); // audit R9
const { authenticate, hasPermission } = require('../middleware/auth');
const JournalService = require('../services/journalService');
const AuditLogger = require('../services/auditLogger');
const BankStagingService = require('../services/bankStagingService');
const DuplicateDetectionService = require('../services/duplicateDetectionService');
const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { createPrivateFileStore } = require('../../../shared/services/privateFileStore');
const PdfStatementImportService = require('../../../sean/pdf-statement-import-service');
const BankFormatStore = require('../../../sean/bank-format/formatStore');
const ImageStatementImportService = require('../../../sean/image-statement-import-service');
const bankLearning = require('../../../sean/bank-learning');
const SeanBankAllocation = require('../../../sean/bank-allocation-engine');
const SeanBankReview = require('../../../sean/bank-review');
const { matchBankRule } = require('../services/bankRuleMatcher');
const { normalizeBankDescription } = require('../services/bankDescriptionNormalizer');
const OFXParserService = require('../services/ofxParserService');
const PayrollBankMatching = require('../services/payrollBankMatching');
const BankPartyLink = require('../services/bankPartyLink'); // bank line ↔ supplier payment / customer receipt

const router = express.Router();

// ─────────────────────────────────────────────────────────────────────────────
// resolveOrCreateSubaccount
// ─────────────────────────────────────────────────────────────────────────────
// When a user creates or edits a bank account and selects a COA ledger account
// that is already claimed by ANOTHER active bank account in the same company,
// this helper automatically creates a numbered child subaccount under the
// parent COA account and returns the new subaccount's id.
//
// If the requested account is free → returned directly (no-op, backward safe).
//
// Subaccount code format: [parentCode]-01, [parentCode]-02, …
// Example: 1010 → 1010-01, 1010-02
//
// This preserves all existing bank account / ledger linkages and never moves
// journal entries — it simply gives the new bank account its own GL account.
//
// @param supa           Supabase client
// @param companyId      Authenticated company
// @param requestedId    The ledger_account_id the user selected
// @param bankName       Name of the real bank account (used for subaccount label)
// @param excludeBankId  When updating, exclude this bank_account id from the
//                       conflict check (the account being edited already owns
//                       its current ledger account — that is not a conflict)
// @returns { ledgerAccountId, subaccountCreated }
// ─────────────────────────────────────────────────────────────────────────────
async function resolveOrCreateSubaccount(supa, companyId, requestedId, bankName, excludeBankId = null) {
  // Check if the requested COA account is already linked to another active bank account
  let conflictQuery = supa
    .from('bank_accounts')
    .select('id, name')
    .eq('company_id', companyId)
    .eq('ledger_account_id', requestedId)
    .eq('is_active', true);

  if (excludeBankId) conflictQuery = conflictQuery.neq('id', excludeBankId);

  const { data: conflicts } = await conflictQuery;

  if (!conflicts || conflicts.length === 0) {
    // No conflict — use the requested account directly (existing behaviour preserved)
    return { ledgerAccountId: requestedId, subaccountCreated: null };
  }

  // Conflict — fetch parent account details to derive the subaccount
  const { data: parent, error: parentErr } = await supa
    .from('accounts')
    .select('id, code, name, type, sub_type, reporting_group, sort_order')
    .eq('id', requestedId)
    .eq('company_id', companyId)
    .single();

  if (parentErr || !parent) {
    throw new Error('Ledger account not found or does not belong to this company');
  }

  // Count existing child accounts under this parent to determine next sequence number
  const { data: existingSubs } = await supa
    .from('accounts')
    .select('code')
    .eq('company_id', companyId)
    .eq('parent_id', parent.id)
    .order('code');

  const nextNum = (existingSubs?.length || 0) + 1;
  const newCode = `${parent.code}-${String(nextNum).padStart(2, '0')}`;

  // Create the subaccount as a real posting account under the parent
  const { data: sub, error: subErr } = await supa
    .from('accounts')
    .insert({
      company_id: companyId,
      code:             newCode,
      name:             `${parent.name} — ${bankName}`,
      type:             parent.type,
      sub_type:         parent.sub_type  || null,
      reporting_group:  parent.reporting_group || null,
      parent_id:        parent.id,
      description:      `Auto-created subaccount for bank account: ${bankName}`,
      is_active:        true,
      is_system:        false,
      sort_order:       (parent.sort_order || 0) + nextNum,
    })
    .select()
    .single();

  if (subErr) throw new Error(`Failed to create subaccount ${newCode}: ${subErr.message}`);

  console.log(`[bank] Auto-created subaccount ${newCode} (id=${sub.id}) for bank "${bankName}" under parent ${parent.code}`);

  return { ledgerAccountId: sub.id, subaccountCreated: sub };
}

// ─── Multer: memory storage for PDF parsing (buffer only, no disk write) ────
const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
  fileFilter: (req, file, cb) => {
    const isPdf =
      file.mimetype === 'application/pdf' ||
      path.extname(file.originalname).toLowerCase() === '.pdf';
    if (isPdf) return cb(null, true);
    cb(new Error('Only PDF files are accepted for PDF import'));
  }
});

// ─── Multer: memory storage for OFX/QFX parsing (buffer only, no disk write) ──
const ofxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB — OFX files are text, rarely > 1 MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.ofx' || ext === '.qfx') return cb(null, true);
    cb(new Error('Only OFX and QFX files are accepted for OFX import'));
  }
});

// ─── Multer: memory storage for image OCR parsing (buffer only, no disk write) ─
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
  fileFilter: (req, file, cb) => {
    const isImage =
      /^image\/(jpeg|jpg|png|webp)$/.test(file.mimetype) ||
      /\.(jpg|jpeg|png|webp)$/i.test(file.originalname);
    if (isImage) return cb(null, true);
    cb(new Error('Only image files are accepted for image import (JPG, PNG, WEBP)'));
  }
});

// Bank transaction attachments live in a PRIVATE Supabase Storage bucket, never on the
// server disk (2026-12-01, sellable-blocker K5): Render's disk is wiped on every deploy,
// so files written to backend/uploads/ silently disappeared. multer only buffers in memory.
// bank_transaction_attachments.file_path holds the storage path (<companyId>/<txnId>/<uuid>.<ext>).
const bankAttachmentFiles = createPrivateFileStore('leo-bank-attachments');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB max file size
  },
  fileFilter: function (req, file, cb) {
    // Accept images, PDFs, and common office documents
    const allowedTypes = /jpeg|jpg|png|gif|pdf|doc|docx|xls|xlsx|csv|txt/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const allowedMimeTypes = [
      'image/jpeg', 'image/png', 'image/gif',
      'application/pdf',
      'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv', 'text/plain'
    ];
    const mimeOk = allowedMimeTypes.includes(file.mimetype);

    if (mimeOk || extname) {
      return cb(null, true);
    } else {
      cb(new Error('Invalid file type. Allowed types: images, PDF, DOC, XLS, CSV, TXT'));
    }
  }
});

/**
 * GET /api/bank/accounts
 * List bank accounts
 */
router.get('/accounts', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const { data: rows, error } = await supabase
      .from('bank_accounts')
      .select('*')
      .eq('company_id', req.user.companyId)
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (error) throw new Error(error.message);

    // Enrich with ledger account code/name via a separate lookup if ledger_account_id present
    const ledgerIds = [...new Set((rows || []).map(r => r.ledger_account_id).filter(Boolean))];
    let ledgerMap = {};
    if (ledgerIds.length > 0) {
      const { data: accts } = await supabase
        .from('accounts')
        .select('id, code, name')
        .in('id', ledgerIds);
      (accts || []).forEach(a => { ledgerMap[a.id] = a; });
    }

    // 'arap_clerk' (Leo access "customers & suppliers only", migration 217) only
    // needs the list to pick "paid into / paid from" — no balances.
    const pickerOnly = req.user.role === 'arap_clerk';
    const bankAccounts = (rows || []).map(ba => {
      const out = {
        ...ba,
        ledger_account_code: ledgerMap[ba.ledger_account_id]?.code ?? null,
        ledger_account_name: ledgerMap[ba.ledger_account_id]?.name ?? null
      };
      if (pickerOnly) {
        delete out.opening_balance; delete out.opening_balance_date;
        const digits = String(out.account_number || '').replace(/\s+/g, '');
        out.account_number = digits ? '****' + digits.slice(-4) : null;
        delete out.branch_code;
      }
      return out;
    });

    res.json({ bankAccounts, count: bankAccounts.length });

  } catch (error) {
    console.error('Error fetching bank accounts:', error);
    res.status(500).json({ error: 'Failed to fetch bank accounts' });
  }
});

/**
 * POST /api/bank/accounts
 * Create a new bank account
 */
router.post('/accounts', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { name, bankName, accountNumberMasked, currency = 'ZAR', ledgerAccountId, openingBalance = 0, openingBalanceDate } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    // Resolve ledger account — auto-create numbered subaccount if the selected
    // COA account is already owned by another active bank account in this company.
    // Falls through unchanged when the account is free (backward-compatible).
    let resolvedLedgerId = ledgerAccountId || null;
    let subaccountCreated = null;

    if (resolvedLedgerId) {
      // First verify the account belongs to this company
      const { data: acctCheck } = await supabase
        .from('accounts')
        .select('id')
        .eq('id', resolvedLedgerId)
        .eq('company_id', req.user.companyId)
        .single();

      if (!acctCheck) {
        return res.status(400).json({ error: 'Ledger account not found' });
      }

      const resolved = await resolveOrCreateSubaccount(
        supabase, req.user.companyId, resolvedLedgerId, name
      );
      resolvedLedgerId     = resolved.ledgerAccountId;
      subaccountCreated    = resolved.subaccountCreated;
    }

    const { data: bankAccount, error } = await supabase
      .from('bank_accounts')
      .insert({
        company_id:           req.user.companyId,
        name,
        bank_name:            bankName,
        account_number_masked: accountNumberMasked,
        currency,
        ledger_account_id:    resolvedLedgerId,
        opening_balance:      openingBalance,
        opening_balance_date: openingBalanceDate || null,
        is_active:            true
      })
      .select()
      .single();

    if (error) throw new Error(error.message);

    await AuditLogger.logUserAction(
      req,
      'CREATE',
      'BANK_ACCOUNT',
      bankAccount.id,
      null,
      { name: bankAccount.name, bankName: bankAccount.bank_name, ledgerAccountId: resolvedLedgerId },
      subaccountCreated
        ? `Bank account created; auto-created subaccount ${subaccountCreated.code}`
        : 'Bank account created'
    );

    res.status(201).json({
      ...bankAccount,
      // Inform the caller if a new subaccount was created on their behalf
      ...(subaccountCreated ? { subaccount_created: subaccountCreated } : {})
    });

  } catch (error) {
    console.error('Error creating bank account:', error);
    res.status(500).json({ error: 'Failed to create bank account' });
  }
});

/**
 * PUT /api/bank/accounts/:id
 * Update a bank account (name, bankName, accountNumberMasked, ledgerAccountId, isActive)
 */
router.put('/accounts/:id', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { name, bankName, accountNumberMasked, ledgerAccountId, isActive, openingBalance, openingBalanceDate } = req.body;

    // Opening balance is editable after creation (it was create-only, so a
    // typo could never be fixed). It only anchors the running balance and the
    // bank recon's book balance — no journal is posted from it — so a change
    // is a plain correction, recorded in the audit log below.
    let newOpening;
    if (openingBalance !== undefined) {
      newOpening = Math.round(parseFloat(openingBalance) * 100) / 100;
      if (!Number.isFinite(newOpening)) {
        return res.status(400).json({ error: 'Opening balance must be a number' });
      }
    }
    if (openingBalanceDate !== undefined && openingBalanceDate !== null && openingBalanceDate !== ''
        && !/^\d{4}-\d{2}-\d{2}$/.test(openingBalanceDate)) {
      return res.status(400).json({ error: 'Opening balance date must be YYYY-MM-DD' });
    }

    // Fetch existing record and verify ownership
    const { data: existing, error: fetchErr } = await supabase
      .from('bank_accounts')
      .select('*')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .single();

    if (fetchErr || !existing) {
      return res.status(404).json({ error: 'Bank account not found' });
    }

    const before = existing;

    // Resolve ledger account for update.
    // Rules:
    //   • If ledgerAccountId not provided in body → keep existing (no change)
    //   • If set to null → clear the link
    //   • If set to a new account id that equals the CURRENT link → no-op
    //   • If set to a new account id that differs from current → verify ownership,
    //     then auto-create subaccount if that account is already taken by another
    //     bank account in this company (same logic as POST /accounts)
    let resolvedLedgerAccountId = before.ledger_account_id;
    let subaccountCreated = null;

    if (ledgerAccountId === null) {
      // Explicitly clearing the link
      resolvedLedgerAccountId = null;

    } else if (ledgerAccountId !== undefined && ledgerAccountId !== before.ledger_account_id) {
      // Changing to a different COA account — verify and resolve
      const { data: acctCheck } = await supabase
        .from('accounts')
        .select('id')
        .eq('id', ledgerAccountId)
        .eq('company_id', req.user.companyId)
        .single();

      if (!acctCheck) {
        return res.status(400).json({ error: 'Ledger account not found' });
      }

      const resolved = await resolveOrCreateSubaccount(
        supabase, req.user.companyId, ledgerAccountId,
        (req.body.name || before.name),
        parseInt(req.params.id)   // exclude self from conflict check
      );
      resolvedLedgerAccountId = resolved.ledgerAccountId;
      subaccountCreated       = resolved.subaccountCreated;

    } else if (ledgerAccountId !== undefined && ledgerAccountId === before.ledger_account_id) {
      // Same value as current — no-op
      resolvedLedgerAccountId = before.ledger_account_id;
    }

    const { error: updateErr } = await supabase
      .from('bank_accounts')
      .update({
        name: name || before.name,
        bank_name: bankName !== undefined ? bankName : before.bank_name,
        account_number_masked: accountNumberMasked !== undefined ? accountNumberMasked : before.account_number_masked,
        ledger_account_id: resolvedLedgerAccountId,
        is_active: isActive !== undefined ? isActive : before.is_active,
        opening_balance: newOpening !== undefined ? newOpening : before.opening_balance,
        opening_balance_date: openingBalanceDate !== undefined ? (openingBalanceDate || null) : before.opening_balance_date
      })
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId);

    if (updateErr) throw new Error(updateErr.message);

    await AuditLogger.logUserAction(
      req,
      'UPDATE',
      'BANK_ACCOUNT',
      before.id,
      { name: before.name, ledgerAccountId: before.ledger_account_id,
        openingBalance: before.opening_balance, openingBalanceDate: before.opening_balance_date },
      { name: name || before.name, ledgerAccountId: resolvedLedgerAccountId,
        openingBalance: newOpening !== undefined ? newOpening : before.opening_balance,
        openingBalanceDate: openingBalanceDate !== undefined ? (openingBalanceDate || null) : before.opening_balance_date },
      subaccountCreated
        ? `Bank account updated; auto-created subaccount ${subaccountCreated.code}`
        : 'Bank account updated'
    );

    // Return with joined ledger account info
    const { data: full, error: fullErr } = await supabase
      .from('bank_accounts')
      .select('*, accounts!ledger_account_id(code, name)')
      .eq('id', req.params.id)
      .single();

    if (fullErr) throw new Error(fullErr.message);

    res.json({
      ...full,
      ledger_account_code: full.accounts?.code,
      ledger_account_name: full.accounts?.name,
      ...(subaccountCreated ? { subaccount_created: subaccountCreated } : {})
    });

  } catch (error) {
    console.error('Error updating bank account:', error);
    res.status(500).json({ error: 'Failed to update bank account' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// reorderSameDayByBalanceChain / chainOrder
// ─────────────────────────────────────────────────────────────────────────────
// Found live (2026-09-01, user-reported "the Balance column doesn't look
// right"): confirmed against real data (Dronedog Studio, bank_account 9) —
// 15 of 55 consecutive rows didn't reconcile (this row's balance != previous
// row's balance + this row's amount), and EVERY mismatch fell on a date with
// more than one transaction. Each transaction's own `balance` value is
// correct (it comes straight from the bank statement) — the bug is display
// ORDER: the query sorts by (date, id), but `id` is import/insert order,
// which doesn't necessarily match the bank's own true intra-day sequence.
// There's no column that captures the statement's original line order.
//
// Root-cause fix rather than a tiebreaker patch: since every transaction
// already carries the bank's own stated running balance, that balance is
// itself the one reliable signal of true sequence. A transaction's
// "balance before" (balance - amount) must equal the PRECEDING
// transaction's ending balance — so for any date with multiple
// transactions, the true order can be reconstructed by chaining each one
// to whichever other one its own balance math points to, rather than
// trusting import order at all.
//
// Falls back to leaving a date-group's original order untouched whenever no
// valid chain can be found (a genuine data gap, e.g. a transaction from
// this account never imported into Leo) — never guesses a wrong order.
function reorderSameDayByBalanceChain(transactions) {
  const groups = [];
  let currentGroup = [];
  let currentDate = null;
  for (const t of transactions) {
    if (t.date !== currentDate) {
      if (currentGroup.length) groups.push(currentGroup);
      currentGroup = [];
      currentDate = t.date;
    }
    currentGroup.push(t);
  }
  if (currentGroup.length) groups.push(currentGroup);

  const result = [];
  let priorBalance = null; // last known ending balance, carried from the previous date's group

  for (const group of groups) {
    if (group.length <= 1 || group.some(t => t.balance == null || t.amount == null)) {
      // Nothing to reorder, or can't reliably chain (missing balance/amount data)
      result.push(...group);
      const lastWithBalance = [...group].reverse().find(t => t.balance != null);
      if (lastWithBalance) priorBalance = lastWithBalance.balance;
      continue;
    }

    const ordered = chainOrder(group, priorBalance);
    result.push(...ordered);
    priorBalance = ordered[ordered.length - 1].balance;
  }

  return result;
}

function chainOrder(group, knownStartBalance) {
  const EPS = 0.015; // cents-level rounding tolerance

  function tryChain(startBalance) {
    const pool = [...group];
    const chain = [];
    let anchor = startBalance;
    while (pool.length) {
      const idx = pool.findIndex(t => Math.abs((t.balance - t.amount) - anchor) < EPS);
      if (idx === -1) return null; // chain broke — no valid continuation
      const [next] = pool.splice(idx, 1);
      chain.push(next);
      anchor = next.balance;
    }
    return chain;
  }

  if (knownStartBalance != null) {
    const chain = tryChain(knownStartBalance);
    if (chain) return chain;
  }

  // Unknown starting balance (first date-group in the result set) or the
  // known anchor didn't produce a full chain — try each member as a
  // candidate chain-start and keep the first that successfully chains
  // through the rest of the group. Capped at a sane group size; a same-day
  // transaction count beyond this is unheard of in practice and the O(n^3)
  // exhaustive search isn't worth it — falls back to original order instead.
  if (group.length <= 30) {
    for (const candidate of group) {
      const chain = tryChain(candidate.balance - candidate.amount);
      if (chain) return chain;
    }
  }

  // No valid chain found at all (real data gap/inconsistency) — leave as-is
  // rather than guessing wrong.
  return group;
}

/**
 * GET /api/bank/transactions
 * List bank transactions
 */
// Σ bank_transactions.amount dated strictly before `beforeDate`, per bank
// account, in cents to avoid float drift. Paged because PostgREST caps a
// response at 1000 rows.
async function sumBankAmountsBefore(companyId, beforeDate, bankAccountId) {
  const totals = {};
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    let q = supabase
      .from('bank_transactions')
      .select('id, bank_account_id, amount')
      .eq('company_id', companyId)
      .lt('date', beforeDate)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (bankAccountId) q = q.eq('bank_account_id', bankAccountId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    for (const r of data || []) {
      totals[r.bank_account_id] = (totals[r.bank_account_id] || 0) + Math.round((parseFloat(r.amount) || 0) * 100);
    }
    if (!data || data.length < PAGE) break;
  }
  for (const k of Object.keys(totals)) totals[k] = totals[k] / 100;
  return totals;
}

router.get('/transactions', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const { bankAccountId, status, fromDate, toDate, limit = 100, offset = 0 } = req.query;

    // Try query with company_id filter (requires migration 012).
    // company_id column was added by ALTER TABLE in migration 012.
    let query = supabase
      .from('bank_transactions')
      .select('*, bank_accounts!bank_account_id(name)', { count: 'exact' })
      .eq('company_id', req.user.companyId);

    if (bankAccountId) query = query.eq('bank_account_id', bankAccountId);
    if (status)        query = query.eq('status', status);
    if (fromDate)      query = query.gte('date', fromDate);
    if (toDate)        query = query.lte('date', toDate);

    query = query
      .order('date', { ascending: true })
      .order('id', { ascending: true })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

    let { data, error, count } = await query;

    if (error) {
      // Fallback: company_id not yet present — scope by bank account instead
      console.warn('[bank/transactions] company_id filter failed, using bank_account fallback:', error.message);

      // Get this company's bank account IDs and filter by those
      const { data: accounts } = await supabase
        .from('bank_accounts')
        .select('id')
        .eq('company_id', req.user.companyId);

      if (!accounts || accounts.length === 0) {
        return res.json({ transactions: [], count: 0 });
      }

      const accountIds = accounts.map(a => a.id);
      let fbQuery = supabase
        .from('bank_transactions')
        .select('*', { count: 'exact' })
        .in('bank_account_id', accountIds);

      if (status)        fbQuery = fbQuery.eq('status', status);
      if (bankAccountId) fbQuery = fbQuery.eq('bank_account_id', bankAccountId);
      if (fromDate)      fbQuery = fbQuery.gte('date', fromDate);
      if (toDate)        fbQuery = fbQuery.lte('date', toDate);

      fbQuery = fbQuery
        .order('date', { ascending: true })
        .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

      ({ data, error, count } = await fbQuery);
      if (error) throw new Error(error.message);
    }

    const transactions = reorderSameDayByBalanceChain((data || []).map(t => ({
      ...t,
      bank_account_name: t.bank_accounts?.name ?? null
    })));

    // With a "Date From" filter the page used to start its running balance at
    // the account's opening balance, as if nothing happened before that date.
    // priorTotals = Σ amount of every line (any status) dated before fromDate,
    // per bank account, so the running balance starts at the right figure.
    let priorTotals = null;
    if (fromDate) {
      try {
        priorTotals = await sumBankAmountsBefore(req.user.companyId, fromDate, bankAccountId);
      } catch (e) {
        console.warn('[bank/transactions] priorTotals failed:', e.message);
      }
    }

    // count is the real total matching the filters, not just this page's row
    // length — dashboard.html's "Unmatched Transactions" stat tile reads this
    // and previously undercounted once a company passed the page limit.
    res.json({
      transactions,
      count: count ?? transactions.length,
      priorTotals
    });

  } catch (error) {
    console.error('Error fetching bank transactions:', error);
    res.status(500).json({ error: 'Failed to fetch bank transactions' });
  }
});

/**
 * POST /api/bank/import
 * Stage bank transactions for review (ALL imports go through staging — no direct posting).
 *
 * This endpoint no longer inserts directly into bank_transactions.
 * All incoming transactions are staged in bank_transaction_staging so the
 * accountant can review, reject duplicates, and confirm before they enter the
 * live reconciliation table.
 *
 * Body:
 *   bankAccountId  {number}   — required
 *   transactions   {Array}    — transaction objects from CSV parse or PDF parse result
 *   importSource   {string}   — 'pdf'|'csv'|'manual' (default 'csv')
 *   fileHash       {string}   — optional SHA-256 of source file (for batch duplicate detection)
 *   importBatchId  {string}   — optional UUID (generated server-side if omitted)
 *
 * Response 201:
 *   { requiresReview, batchId, staged, skipped, duplicatesSuspected,
 *     transfersDetected, batchDuplicateWarning, message }
 */
router.post('/import', authenticate, hasPermission('bank.import'), async (req, res) => {
  try {
    const { bankAccountId, transactions, importSource, fileHash, importBatchId } = req.body;
    const resolvedSource = ['pdf', 'image', 'csv', 'manual', 'ofx'].includes(importSource)
      ? importSource : 'csv';

    if (!bankAccountId || !transactions || !Array.isArray(transactions)) {
      return res.status(400).json({ error: 'Bank account ID and transactions array are required' });
    }

    // Verify bank account exists and belongs to this company
    const { data: bankAccountCheck } = await supabase
      .from('bank_accounts')
      .select('id')
      .eq('id', bankAccountId)
      .eq('company_id', req.user.companyId)
      .single();

    if (!bankAccountCheck) {
      return res.status(404).json({ error: 'Bank account not found' });
    }

    // ── Batch-level duplicate check (file hash) ───────────────────────────────
    // Warn (but do NOT block) if the exact same file has been staged before.
    // Conservative rule: user must decide, we just surface the information.
    let batchDuplicateWarning = null;
    if (fileHash) {
      const batchDup = await DuplicateDetectionService.detectBatchDuplicate(
        supabase,
        req.user.companyId,
        fileHash,
        bankAccountId
      );
      if (batchDup.isDuplicate) {
        batchDuplicateWarning = {
          existingBatchId: batchDup.existingBatchId,
          reason:          batchDup.reason,
          confidence:      batchDup.confidence,
        };
      }
    }

    const batchId = importBatchId || uuidv4();

    // ── Stage transactions (no direct bank_transactions insert) ───────────────
    const { staged, skipped, duplicatesSuspected } = await BankStagingService.stageTransactions(
      req.user.companyId,
      bankAccountId,
      transactions,
      batchId,
      resolvedSource,
      { fileHash: fileHash || null }
    );

    // ── Run transfer detection on the new batch ───────────────────────────────
    let transfersDetected = 0;
    if (staged.length > 0) {
      try {
        const detection = await BankStagingService.detectTransfers(req.user.companyId, batchId);
        transfersDetected = detection.transfersDetected || 0;
      } catch (detErr) {
        // Transfer detection is best-effort — don't fail the staging if it errors
        console.warn('[bank/import] Transfer detection error (non-fatal):', detErr.message);
      }
    }

    await AuditLogger.logUserAction(
      req,
      'STAGE_IMPORT',
      'BANK_TRANSACTION_STAGING',
      bankAccountId,
      null,
      {
        batchId,
        staged:             staged.length,
        skipped,
        duplicatesSuspected,
        transfersDetected,
        importSource:       resolvedSource,
        fileHash:           fileHash || null,
        batchDuplicateWarning: batchDuplicateWarning ? batchDuplicateWarning.existingBatchId : null,
      },
      'Bank transactions staged for review'
    );

    let message = `${staged.length} transaction(s) staged for review.`;
    if (skipped > 0) message += ` ${skipped} row(s) skipped (already imported or invalid).`;
    if (duplicatesSuspected > 0) message += ` ${duplicatesSuspected} possible duplicate(s) flagged.`;
    if (transfersDetected > 0) message += ` ${transfersDetected} inter-account transfer(s) detected.`;
    message += ' Go to Bank Staging to confirm transactions.';

    return res.status(201).json({
      requiresReview:       true,
      batchId,
      staged:               staged.length,
      skipped,
      duplicatesSuspected,
      transfersDetected,
      batchDuplicateWarning,
      message,
    });

  } catch (error) {
    console.error('Error staging bank transactions:', error);
    res.status(500).json({ error: 'Failed to stage bank transactions: ' + (error.message || 'Unknown error') });
  }
});

/**
 * POST /api/bank/import/pdf
 * Parse a PDF bank statement and return structured transactions for review.
 * Does NOT write to the database — user must confirm via POST /api/bank/import.
 *
 * Request: multipart/form-data
 *   file         — PDF bank statement
 *   bankAccountId — (form field, optional) for duplicate detection
 *
 * Response 200:
 *   { success, bank, parserId, parserConfidence, isGenericFallback,
 *     accountNumber, statementPeriod, transactions, duplicateCount,
 *     warnings, skippedLines }
 */
router.post('/import/pdf',
  authenticate,
  hasPermission('bank.import'),
  pdfUpload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No PDF file uploaded' });
      }

      const bankAccountId = req.body.bankAccountId
        ? parseInt(req.body.bankAccountId, 10)
        : null;

      // If bankAccountId provided, verify it belongs to this company before
      // using it for duplicate detection queries
      let verifiedBankAccountId = null;
      if (bankAccountId) {
        const { data: check } = await supabase
          .from('bank_accounts')
          .select('id')
          .eq('id', bankAccountId)
          .eq('company_id', req.user.companyId)
          .single();

        if (check) verifiedBankAccountId = bankAccountId;
      }

      // Compute file hash for batch-level duplicate detection.
      // This is passed to the frontend and forwarded in POST /import so the
      // staging pipeline can warn if the same file is re-imported.
      const fileHash = DuplicateDetectionService.computeFileHash(req.file.buffer);

      // Pass dbClient: null — PDF parsing doesn't require db for initial parse step.
      // Duplicate detection is handled at the staging stage.
      const result = await PdfStatementImportService.parsePdf(
        req.file.buffer,
        req.file.originalname,
        { dbClient: null, bankAccountId: verifiedBankAccountId, companyId: req.user.companyId, includeText: true }
      );

      if (!result.success) {
        return res.status(422).json({
          error: result.error,
          isPdfScanned: result.isPdfScanned,
          warnings: result.warnings
        });
      }

      // Unknown format that does not reconcile → ask Sean (local AI) to learn it.
      // The statement text stays in our own DB, company-scoped, only while learning.
      let formatLearning = null;
      if (result.needsFormatLearning && result.statementText) {
        formatLearning = await BankFormatStore.requestLearning({
          companyId: req.user.companyId, text: result.statementText, fileHash,
          filename: req.file.originalname, userId: req.user.id || req.user.userId,
        });
      }

      // Check if this file has been imported before (batch-level duplicate)
      const batchDupCheck = await DuplicateDetectionService.detectBatchDuplicate(
        supabase,
        req.user.companyId,
        fileHash,
        verifiedBankAccountId
      );

      await AuditLogger.logUserAction(
        req,
        'PARSE',
        'PDF_STATEMENT',
        verifiedBankAccountId,
        null,
        {
          filename: req.file.originalname,
          bank: result.bank,
          parserId: result.parserId,
          confidence: result.parserConfidence,
          transactionCount: result.transactions.length
        },
        'PDF bank statement parsed for review'
      );

      // ── Account detection: match extracted accountNumber against bank_accounts ──
      // Helps the frontend pre-select or propose the correct bank account.
      // Does NOT block the response — account matching failure is surfaced as
      // accountMatch.found = false, not as an error.
      let accountMatch = {
        found:    false,
        extracted: {
          accountNumber: result.accountNumber || null,
          bank:          result.bank || null,
        },
      };

      if (result.accountNumber) {
        // Extract digits only, then take the last 4 for masked-account matching.
        // e.g., "1234567890" → "7890"; "****1234" → "1234"
        const digitsOnly = result.accountNumber.replace(/\D/g, '');
        const lastFour   = digitsOnly.slice(-4);

        if (lastFour.length === 4) {
          const { data: matched } = await supabase
            .from('bank_accounts')
            .select('id, name, bank_name, account_number_masked')
            .eq('company_id', req.user.companyId)
            .eq('is_active', true)
            .ilike('account_number_masked', `%${lastFour}`);

          if (matched && matched.length === 1) {
            accountMatch = {
              found:              true,
              bankAccountId:      matched[0].id,
              bankAccountName:    matched[0].name,
              bankName:           matched[0].bank_name,
              accountNumberMasked: matched[0].account_number_masked,
              extracted:          accountMatch.extracted,
            };
          } else if (matched && matched.length > 1) {
            accountMatch = {
              found:          false,
              multipleMatches: true,
              candidates:     matched,
              extracted:      accountMatch.extracted,
            };
          }
          // If matched.length === 0: accountMatch stays found=false with extracted details
          // Frontend should offer to create a new bank account with these details
        }
      }

      return res.json({
        ...result,          // statementText is non-enumerable → never sent
        accountMatch,
        fileHash,
        formatLearning,
        batchDuplicateWarning: batchDupCheck.isDuplicate ? {
          existingBatchId: batchDupCheck.existingBatchId,
          reason:          batchDupCheck.reason,
        } : null,
      });

    } catch (err) {
      console.error('PDF import error:', err);
      // Multer file-type error
      if (err.message && err.message.includes('Only PDF files')) {
        return res.status(400).json({ error: err.message });
      }
      return res.status(500).json({ error: 'Failed to process PDF statement' });
    }
  }
);

/**
 * GET /api/bank/format-learning/:id
 * Status of "Sean, learn this statement format" (migration 183) for the
 * import screen: queued / retry / learned / failed. Company-scoped.
 */
router.get('/format-learning/:id',
  authenticate,
  hasPermission('bank.import'),
  async (req, res) => {
    try {
      const status = await BankFormatStore.requestStatus(req.user.companyId, parseInt(req.params.id, 10));
      if (!status) return res.status(404).json({ error: 'Not found' });
      res.json(status);
    } catch (err) {
      console.error('format-learning status error:', err.message);
      res.status(500).json({ error: 'Could not check the format learning status' });
    }
  }
);

/**
 * POST /api/bank/import/image
 * OCR a bank statement photo/image and return structured transactions for review.
 * Does NOT write to the database — result is returned to the frontend for
 * user review and optional CSV export only.
 *
 * Request: multipart/form-data
 *   file   — Image file (JPG, JPEG, PNG, WEBP), max 15 MB
 *
 * Response 200:
 *   { success, isImageOcr, bank, parserId, parserConfidence, isGenericFallback,
 *     isLowQuality, accountNumber, statementPeriod, transactions, warnings, skippedLines }
 *
 * Response 422:
 *   { error, isLowQuality, warnings }  — when OCR produced insufficient text
 *
 * Response 400:
 *   { error }  — bad file type or missing file
 *
 * Response 503:
 *   { error }  — OCR service unavailable (tesseract not installed)
 */
router.post('/import/image',
  authenticate,
  hasPermission('bank.import'),
  imageUpload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No image file uploaded' });
      }

      // Secondary validation (belt-and-suspenders beyond multer fileFilter)
      if (!ImageStatementImportService.isAllowedFile(req.file.mimetype, req.file.originalname)) {
        return res.status(400).json({
          error: 'Unsupported file type. Please upload a JPG, PNG, or WEBP image.'
        });
      }

      const result = await ImageStatementImportService.parseImage(
        req.file.buffer,
        req.file.originalname
      );

      if (!result.success) {
        const status = result.error && result.error.includes('not available') ? 503 : 422;
        return res.status(status).json({
          error: result.error,
          isLowQuality: result.isLowQuality || false,
          warnings: result.warnings || []
        });
      }

      await AuditLogger.logUserAction(
        req,
        'PARSE',
        'IMAGE_STATEMENT',
        null,
        null,
        {
          filename: req.file.originalname,
          bank: result.bank,
          parserId: result.parserId,
          confidence: result.parserConfidence,
          transactionCount: result.transactions.length,
          warnings: result.warnings
        },
        'Image bank statement parsed for review via OCR'
      );

      return res.json(result);

    } catch (err) {
      console.error('[image import] Error:', err);
      if (err.message && err.message.includes('Only image files')) {
        return res.status(400).json({ error: err.message });
      }
      return res.status(500).json({ error: 'Failed to process image statement' });
    }
  }
);

/**
 * POST /api/bank/import/ofx
 * Parse an OFX or QFX bank statement and return structured transactions for review.
 * Does NOT write to the database — user confirms via POST /api/bank/import.
 *
 * Request: multipart/form-data
 *   file          — OFX or QFX file (max 10 MB)
 *   bankAccountId — (optional) for batch duplicate detection
 *
 * Response 200:
 *   { success, format, transactions, closingBalance, statementPeriod,
 *     warnings, skippedLines, fileHash, batchDuplicateWarning }
 *
 * Response 400:
 *   { error } — missing file or wrong file type
 *
 * Response 422:
 *   { error, warnings } — file is OFX but contains no parseable transactions
 */
router.post('/import/ofx',
  authenticate,
  hasPermission('bank.import'),
  ofxUpload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No OFX file uploaded' });
      }

      // Belt-and-suspenders: verify extension (multer fileFilter already checks)
      if (!OFXParserService.isAllowedFile(req.file.mimetype, req.file.originalname)) {
        return res.status(400).json({
          error: 'Unsupported file type. Please upload an OFX or QFX file exported from your bank.'
        });
      }

      const bankAccountId = req.body.bankAccountId
        ? parseInt(req.body.bankAccountId, 10)
        : null;

      // Verify bankAccountId belongs to this company before using it for dedup
      let verifiedBankAccountId = null;
      if (bankAccountId) {
        const { data: check } = await supabase
          .from('bank_accounts')
          .select('id')
          .eq('id', bankAccountId)
          .eq('company_id', req.user.companyId)
          .single();
        if (check) verifiedBankAccountId = bankAccountId;
      }

      // File hash for batch-level duplicate detection
      const fileHash = OFXParserService.computeFileHash(req.file.buffer);

      // Parse OFX — pure in-memory, no DB writes
      const result = OFXParserService.parse(req.file.buffer, req.file.originalname);

      if (!result.success) {
        return res.status(422).json({
          error:    result.error,
          warnings: result.warnings || []
        });
      }

      // Batch duplicate check (non-blocking warning only)
      const batchDupCheck = await DuplicateDetectionService.detectBatchDuplicate(
        supabase,
        req.user.companyId,
        fileHash,
        verifiedBankAccountId
      );

      await AuditLogger.logUserAction(
        req,
        'PARSE',
        'OFX_STATEMENT',
        verifiedBankAccountId,
        null,
        {
          filename:         req.file.originalname,
          format:           result.format,
          transactionCount: result.transactions.length,
          skippedLines:     result.skippedLines,
          warnings:         result.warnings,
        },
        'OFX bank statement parsed for review'
      );

      return res.json({
        ...result,
        fileHash,
        batchDuplicateWarning: batchDupCheck.isDuplicate ? {
          existingBatchId: batchDupCheck.existingBatchId,
          reason:          batchDupCheck.reason,
        } : null,
      });

    } catch (err) {
      console.error('[ofx import] Error:', err);
      if (err.message && err.message.includes('Only OFX and QFX')) {
        return res.status(400).json({ error: err.message });
      }
      return res.status(500).json({ error: 'Failed to process OFX statement' });
    }
  }
);

/**
 * POST /api/bank/transactions
 * Create a single manual bank transaction
 */
router.post('/transactions', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { bankAccountId, date, description, reference, amount, balance } = req.body;

    if (!bankAccountId) return res.status(400).json({ error: 'bankAccountId is required' });
    if (!date) return res.status(400).json({ error: 'date is required' });
    if (!description || !description.trim()) return res.status(400).json({ error: 'description is required' });
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount)) return res.status(400).json({ error: 'amount must be a valid number' });

    // Verify bank account belongs to this company
    const { data: accountCheck } = await supabase
      .from('bank_accounts')
      .select('id')
      .eq('id', bankAccountId)
      .eq('company_id', req.user.companyId)
      .single();

    if (!accountCheck) {
      return res.status(404).json({ error: 'Bank account not found or does not belong to this company' });
    }

    const { data: row, error } = await supabase
      .from('bank_transactions')
      .insert({
        company_id: req.user.companyId,
        bank_account_id: bankAccountId,
        date,
        description: description.trim(),
        amount: parsedAmount,
        balance: balance != null ? parseFloat(balance) : null,
        reference: reference || null,
        status: 'unmatched',
        import_source: 'manual'
      })
      .select()
      .single();

    if (error) throw new Error(error.message);

    await AuditLogger.logUserAction(
      req, 'CREATE', 'BANK_TRANSACTION', row.id,
      null, { description: description.trim(), amount: parsedAmount },
      'Manual bank transaction created'
    );

    res.status(201).json({ transaction: row });

  } catch (error) {
    console.error('Error creating bank transaction:', error);
    res.status(500).json({ error: 'Failed to create bank transaction' });
  }
});

/**
 * PATCH /api/bank/transactions/:id/flip
 * Flip the sign of an unmatched transaction (money in ↔ money out).
 * Used to correct import errors where debit/credit direction was wrong.
 */
router.patch('/transactions/:id/flip', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { data: txn, error: fetchErr } = await supabase
      .from('bank_transactions')
      .select('id, amount, status')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .single();

    if (fetchErr || !txn) return res.status(404).json({ error: 'Bank transaction not found' });
    if (txn.status !== 'unmatched') return res.status(409).json({ error: 'Only unmatched transactions can be flipped' });

    const newAmount = -(parseFloat(txn.amount));
    const { error: updErr } = await supabase
      .from('bank_transactions')
      .update({ amount: newAmount })
      .eq('id', txn.id);

    if (updErr) throw new Error(updErr.message);

    await AuditLogger.logUserAction(
      req, 'FLIP', 'BANK_TRANSACTION', txn.id,
      { amount: txn.amount }, { amount: newAmount },
      'Bank transaction amount sign flipped (in ↔ out)'
    );

    res.json({ transaction: { id: txn.id, amount: newAmount } });
  } catch (error) {
    console.error('Error flipping bank transaction:', error);
    res.status(500).json({ error: error.message || 'Failed to flip transaction' });
  }
});

/**
 * Post-posting safety guard — re-reads the journal and its lines fresh from the
 * database and verifies that every integrity condition is met before the bank
 * transaction is allowed to move to 'matched'.
 *
 * Called AFTER JournalService.postJournal() succeeds, BEFORE the bank_transaction
 * status update.  If any check fails the caller must reverse the journal and
 * return an error — the bank transaction stays 'unmatched'.
 *
 * Checks:
 *   1. Journal exists with status='posted'
 *   2. Journal company_id matches the allocating company (tenant safety)
 *   3. journal.metadata.bankTransactionId matches the bank transaction id
 *   4. Journal has at least 2 lines
 *   5. Total debits === total credits (within 0.01)
 *   6. At least one line uses the bank ledger account (bank-side line present)
 *   7. At least one line does NOT use the bank ledger account (allocation line present)
 *   8. Bank-side line gross amount matches the bank transaction amount (within 0.01)
 *
 * @returns {{ valid: true }} on success
 * @returns {{ valid: false, reason: string }} on failure
 */
async function _validatePostedAllocationJournal(companyId, journalId, bankTxn, ledgerAccountId) {
  const { data: journal, error: jErr } = await supabase
    .from('journals')
    .select('id, status, company_id, metadata')
    .eq('id', journalId)
    .eq('company_id', companyId)
    .maybeSingle();

  if (jErr || !journal) {
    return { valid: false, reason: `Journal ${journalId} not found after posting (${jErr?.message || 'no row'})` };
  }
  if (journal.status !== 'posted') {
    return { valid: false, reason: `Journal ${journalId} status is '${journal.status}', expected 'posted'` };
  }
  // company_id already filtered in the query above — belt-and-suspenders explicit check
  if (String(journal.company_id) !== String(companyId)) {
    return { valid: false, reason: `Journal ${journalId} company ${journal.company_id} !== allocating company ${companyId}` };
  }
  const meta = journal.metadata || {};
  if (parseInt(meta.bankTransactionId) !== parseInt(bankTxn.id)) {
    return { valid: false, reason: `Journal ${journalId} metadata.bankTransactionId (${meta.bankTransactionId}) !== bank transaction ${bankTxn.id}` };
  }

  const { data: jLines, error: lErr } = await supabase
    .from('journal_lines')
    .select('account_id, debit, credit')
    .eq('journal_id', journalId);

  if (lErr) return { valid: false, reason: `Failed to read journal lines: ${lErr.message}` };
  if (!jLines || jLines.length < 2) {
    return { valid: false, reason: `Journal ${journalId} has ${jLines?.length ?? 0} line(s) — minimum 2 required` };
  }

  const totalDebit  = jLines.reduce((s, l) => s + parseFloat(l.debit  || 0), 0);
  const totalCredit = jLines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    return { valid: false, reason: `Journal ${journalId} out of balance: debits=${totalDebit.toFixed(2)}, credits=${totalCredit.toFixed(2)}` };
  }

  const bankLines    = jLines.filter(l => l.account_id === ledgerAccountId);
  const nonBankLines = jLines.filter(l => l.account_id !== ledgerAccountId);
  if (bankLines.length === 0) {
    return { valid: false, reason: `Journal ${journalId} has no line for bank ledger account ${ledgerAccountId}` };
  }
  if (nonBankLines.length === 0) {
    return { valid: false, reason: `Journal ${journalId} has no allocation line (all lines are bank account lines)` };
  }

  // Bank-side gross = sum of whichever side carries the bank amount (debit for money-in, credit for money-out)
  const bankSideGross = bankLines.reduce((s, l) => s + parseFloat(l.debit || 0) + parseFloat(l.credit || 0), 0);
  const expectedGross = Math.abs(parseFloat(bankTxn.amount));
  if (Math.abs(bankSideGross - expectedGross) > 0.01) {
    return { valid: false, reason: `Journal ${journalId} bank-side amount ${bankSideGross.toFixed(2)} !== bank transaction amount ${expectedGross.toFixed(2)}` };
  }

  return { valid: true };
}

/**
 * POST /api/bank/transactions/:id/allocate
 * Allocate bank transaction and atomically post the journal.
 * Journal is always 'posted' on success — no silent draft-only state possible.
 *
 * VAT support (ACCOUNT allocations only):
 *   Each line may include { vatSettingId, vatInclusive }.
 *   When vatSettingId is provided and VAT rate > 0:
 *     - The line amount is treated as VAT-inclusive (gross) by default.
 *     - ex-VAT amount → the user-chosen allocation account
 *     - VAT amount → VAT Input (1400) for payments out, VAT Output (2300) for receipts in
 *   CUSTOMER/SUPPLIER payment lines must NOT carry vatSettingId — they are settling
 *   invoices where VAT is already handled on the invoice side.
 */
// ─── GET /payroll-matches — which payroll payment is this bank line? ────────────
// Paytime spec 10 VU-04 part 2. Suggestions only (exact amount + date window) from
// finalized payslips: net pay per employee / per run → Salaries Payable; EMP201 →
// PAYE/UIF Payable (2400) + SDL Payable (2410). The accountant confirms via /allocate.
// Query: ?ids=1,2,3 (unmatched money-out transactions of the current company).
router.get('/payroll-matches', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    const matches = await PayrollBankMatching.suggestForTransactions(supabase, req.user.companyId, ids);
    res.json({ success: true, matches });
  } catch (err) {
    console.error('[bank.payroll-matches]', err.message);
    res.status(500).json({ success: false, error: 'Could not check payroll payments' });
  }
});

// Sean allocation suggestions (Phase 1): account + VAT per unmatched line from
// this company's own posted history, approved global knowledge, then starter
// knowledge. Read-only — the user reviews and posts via /allocate.
router.post('/sean-suggestions', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    const suggestions = await SeanBankAllocation.suggestForTransactions(supabase, req.user.companyId, ids, {
      getApprovedGlobalPatterns: () => bankLearning.getPatterns({ status: 'approved' }),
      normalizeForGlobal: bankLearning.normalizeDescription
    });
    res.json({ success: true, prefillMinConfidence: SeanBankAllocation.PREFILL_MIN_CONFIDENCE, suggestions });
  } catch (err) {
    console.error('[bank.sean-suggestions]', err.message);
    res.status(500).json({ success: false, error: 'Sean could not prepare suggestions' });
  }
});

// ─── Sean auto-allocation (Phase 2 — opt-in per company) ────────────────────
// Sean POSTS a line himself only when the company switched it on and the line
// is one the client itself allocated the same way 5+ times (same account,
// same VAT), it is ≤ R5 000, type 'account', and no bank rule or payroll match
// claims it (those stay with the human). Posting goes through the one shared
// allocateBankTransaction() path; the line is marked allocation_source =
// 'sean_auto' and can be undone like any other allocation.

async function seanCompanySettings(companyId) {
  const { data, error } = await supabase
    .from('companies')
    .select('sean_auto_allocate, is_vat_registered')
    .eq('id', companyId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return { autoAllocate: data?.sean_auto_allocate === true, vatRegistered: data?.is_vat_registered === true };
}

/**
 * @param {object} req  request of the acting user (import / button) — company scope + audit
 * @param {Array<number|string>} transactionIds  unmatched bank lines to consider
 * @returns {Promise<{enabled, considered, allocated, failed}>}
 */
async function seanAutoAllocate(req, transactionIds) {
  const companyId = req.user.companyId;
  const settings = await seanCompanySettings(companyId);
  const summary = { enabled: settings.autoAllocate, considered: 0, allocated: 0, failed: [] };
  if (!settings.autoAllocate) return summary;

  const ids = [...new Set((transactionIds || []).map(n => parseInt(n, 10)).filter(n => n > 0))].slice(0, 1000);
  if (!ids.length) return summary;

  // Lines a company rule or a payroll payment claims are never auto-posted
  const { data: rules } = await supabase
    .from('bank_allocation_rules')
    .select('id, match_type, normalized_pattern')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .order('priority', { ascending: true })
    .order('updated_at', { ascending: false });

  const seanReq = Object.create(req);
  seanReq._seanAutoAllocate = true;

  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const [suggestions, payrollMatches, { data: txns }] = await Promise.all([
      SeanBankAllocation.suggestForTransactions(supabase, companyId, chunk),
      PayrollBankMatching.suggestForTransactions(supabase, companyId, chunk).catch(() => ({})),
      supabase.from('bank_transactions').select('id, description, amount, status')
        .eq('company_id', companyId).in('id', chunk)
    ]);

    for (const txn of txns || []) {
      if (txn.status !== 'unmatched') continue;
      summary.considered++;
      const s = suggestions[txn.id];
      if (!s || !s.autoEligible) continue;
      if ((payrollMatches[txn.id] || []).length) continue;
      if (rules && rules.length && matchBankRule(rules, normalizeBankDescription(txn.description || ''))) continue;
      if (s.vatSettingId && !settings.vatRegistered) continue;

      const line = { accountId: s.accountId, amount: Math.abs(Number(txn.amount)) };
      if (s.vatSettingId) { line.vatSettingId = s.vatSettingId; line.vatInclusive = true; }

      const result = await allocateBankTransaction(seanReq, txn.id, {
        lines: [line],
        description: txn.description,
        allocationType: 'account',
        seanAuto: true
      });
      if (result.status === 201) summary.allocated++;
      else summary.failed.push({ id: txn.id, error: (result.body && result.body.error) || ('HTTP ' + result.status) });
    }
  }
  return summary;
}

router.get('/sean-settings', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const s = await seanCompanySettings(req.user.companyId);
    res.json({
      success: true,
      autoAllocate: s.autoAllocate,
      autoMinCount: SeanBankAllocation.AUTO_MIN_COUNT,
      autoMaxAmount: SeanBankAllocation.AUTO_MAX_AMOUNT
    });
  } catch (err) {
    console.error('[bank.sean-settings]', err.message);
    res.status(500).json({ success: false, error: 'Could not load Sean settings' });
  }
});

router.put('/sean-settings', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const autoAllocate = req.body && req.body.autoAllocate === true;
    const before = await seanCompanySettings(req.user.companyId);
    const { error } = await supabase
      .from('companies')
      .update({ sean_auto_allocate: autoAllocate })
      .eq('id', req.user.companyId);
    if (error) throw new Error(error.message);
    await AuditLogger.logUserAction(req, 'UPDATE', 'SEAN_AUTO_ALLOCATE_SETTING', req.user.companyId,
      { autoAllocate: before.autoAllocate }, { autoAllocate },
      autoAllocate ? 'Sean auto-allocation switched ON for this company' : 'Sean auto-allocation switched OFF for this company');
    res.json({ success: true, autoAllocate });
  } catch (err) {
    console.error('[bank.sean-settings PUT]', err.message);
    res.status(500).json({ success: false, error: 'Could not save Sean settings' });
  }
});

// "Let Sean allocate now" — same rules as after import, for lines already on the page
router.post('/sean-auto-allocate', authenticate, hasPermission('bank.allocate'), async (req, res) => {
  try {
    const settings = await seanCompanySettings(req.user.companyId);
    if (!settings.autoAllocate) {
      return res.status(409).json({ success: false, error: 'Switch on "Sean allocates by himself" for this client first.' });
    }
    let q = supabase.from('bank_transactions').select('id')
      .eq('company_id', req.user.companyId).eq('status', 'unmatched')
      .order('date', { ascending: true }).limit(1000);
    const bankAccountId = parseInt(req.body && req.body.bankAccountId, 10);
    if (bankAccountId > 0) q = q.eq('bank_account_id', bankAccountId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const summary = await seanAutoAllocate(req, (data || []).map(r => r.id));
    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('[bank.sean-auto-allocate]', err.message);
    res.status(500).json({ success: false, error: 'Sean could not allocate: ' + err.message });
  }
});

// Sean's month-end review of one bank account (read-only): balance breaks,
// missing statements, likely duplicates, mis-posts against the client's own
// habit, stale unallocated lines, and what Sean posted himself.
router.get('/sean-review', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const bankAccountId = parseInt(req.query.bankAccountId, 10);
    if (!(bankAccountId > 0)) return res.status(400).json({ success: false, error: 'bankAccountId is required' });

    const { data: acct } = await supabase.from('bank_accounts').select('id, name')
      .eq('id', bankAccountId).eq('company_id', companyId).maybeSingle();
    if (!acct) return res.status(404).json({ success: false, error: 'Bank account not found' });

    const rows = [];
    for (let from = 0; from < 10000; from += 1000) {
      const { data, error } = await supabase.from('bank_transactions')
        .select('id, date, description, amount, balance, status, allocated_account_id, allocation_type, allocation_source')
        .eq('company_id', companyId).eq('bank_account_id', bankAccountId)
        .order('date', { ascending: true }).order('id', { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(error.message);
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const { data: accounts } = await supabase.from('accounts').select('id, code, name').eq('company_id', companyId);

    const review = SeanBankReview.reviewBankAccount({ rows, accounts: accounts || [] });
    res.json({ success: true, bankAccount: acct.name, lines: rows.length, ...review });
  } catch (err) {
    console.error('[bank.sean-review]', err.message);
    res.status(500).json({ success: false, error: 'Sean could not review this account' });
  }
});

router.post('/transactions/:id/allocate', authenticate, hasPermission('bank.allocate'), async (req, res) => {
  const result = await allocateBankTransaction(req, req.params.id, req.body);
  res.status(result.status).json(result.body);
});

function _result(status, body) {
  return { status, body };
}

/**
 * Core of POST /transactions/:id/allocate — the ONE posting path for a bank
 * line (journal, VAT split, post-posting validation, auto-reversal, audit,
 * Sean learning event). Shared by the route and Sean auto-allocation so the
 * rules can never drift apart.
 *
 * @param {object} req   Express request of the acting user (company scope, user id, audit)
 * @param {number|string} bankTransactionId
 * @param {object} body  { lines, description, allocationType, appliedRuleId, payrollMatchKey, seanAuto }
 * @returns {Promise<{status: number, body: object}>}
 */
async function allocateBankTransaction(req, bankTransactionId, body) {
  try {
    const { lines, description, allocationType, appliedRuleId, payrollMatchKey } = body;
    // Set only by seanAutoAllocate() (server side) — never trusted from the browser
    const seanAuto = body.seanAuto === true && req._seanAutoAllocate === true;

    // Validate appliedRuleId if provided — must belong to company and be active
    if (appliedRuleId != null) {
      const { data: ruleRow, error: ruleErr } = await supabase
        .from('bank_allocation_rules')
        .select('id, is_active')
        .eq('id', appliedRuleId)
        .eq('company_id', req.user.companyId)
        .maybeSingle();
      if (ruleErr || !ruleRow) {
        return _result(422, {
          success: false,
          error: 'appliedRuleId does not exist or does not belong to this company',
          errorCode: 'INVALID_RULE_ID'
        });
      }
      if (!ruleRow.is_active) {
        return _result(422, {
          success: false,
          error: 'appliedRuleId refers to an inactive rule',
          errorCode: 'INACTIVE_RULE'
        });
      }
    }

    if (!lines || !Array.isArray(lines)) {
      return _result(400, { success: false, error: 'Lines array is required', errorCode: 'MISSING_LINES' });
    }

    // Get bank transaction with linked bank account ledger_account_id
    const { data: bankTxn, error: txnErr } = await supabase
      .from('bank_transactions')
      .select('*, bank_accounts!bank_account_id(ledger_account_id, name, bank_name)')
      .eq('id', bankTransactionId)
      .eq('company_id', req.user.companyId)
      .single();

    if (txnErr || !bankTxn) {
      return _result(404, { success: false, error: 'Bank transaction not found', errorCode: 'TRANSACTION_NOT_FOUND' });
    }

    if (bankTxn.status !== 'unmatched') {
      return _result(409, { success: false, error: 'Transaction already allocated', errorCode: 'ALREADY_ALLOCATED', details: { status: bankTxn.status } });
    }

    // Flatten the ledger_account_id from the nested bank_accounts relation
    const ledgerAccountId = bankTxn.bank_accounts?.ledger_account_id;
    const bankAccountName = bankTxn.bank_accounts?.name;

    if (!ledgerAccountId) {
      return _result(400, {
        success: false,
        error: 'Bank account has no linked ledger account. Go to Bank Accounts, edit this account and select a Ledger Account.',
        errorCode: 'MISSING_LEDGER_ACCOUNT'
      });
    }

    // Build journal lines (bank account + user-specified allocations)
    const journalLines = [];
    const isMoneyIn = bankTxn.amount > 0;

    // Bank account line (always the full gross amount)
    journalLines.push({
      accountId:   ledgerAccountId,
      debit:       isMoneyIn ? Math.abs(bankTxn.amount) : 0,
      credit:      isMoneyIn ? 0 : Math.abs(bankTxn.amount),
      description: `Bank: ${bankTxn.description}`
    });

    // Resolve VAT settings for any lines that carry a vatSettingId
    // We do this once outside the loop to avoid N+1 queries per line.
    const vatSettingIds = [...new Set(
      lines.filter(l => l.vatSettingId).map(l => l.vatSettingId)
    )];
    const vatSettingMap = {};
    if (vatSettingIds.length > 0) {
      const { data: vsRows } = await supabase
        .from('vat_settings')
        .select('id, code, name, rate, is_capital')
        .eq('company_id', req.user.companyId)
        .in('id', vatSettingIds);
      (vsRows || []).forEach(vs => { vatSettingMap[vs.id] = vs; });
    }

    // Pre-cache the VAT account once — isMoneyIn is constant per transaction so
    // the required VAT account (output on money in, input on money out) never
    // changes across lines. It is the company's account role (audit R9), not a
    // fixed code. Avoids N sequential DB queries for N VAT-bearing lines.
    let cachedVatAccount = null;
    if (vatSettingIds.length > 0) {
      const vatRole = isMoneyIn ? 'vat_output' : 'vat_input';
      cachedVatAccount = await getRoleAccount(req.user.companyId, vatRole);

      // VAT-bearing allocations must hard-block if the VAT control account is missing.
      // This prevents silent gross fallback postings that break VAT compliance.
      const hasVatBearingLine = lines.some(line => {
        const vs = line.vatSettingId ? vatSettingMap[line.vatSettingId] : null;
        if (!vs || Number(vs.rate) <= 0) return false;

        const gross = Math.round(Number(line.amount) * 100) / 100;
        const vatInclusive = line.vatInclusive !== false; // default true
        const vatAmt = vatInclusive
          ? Math.round((gross - Math.round((gross / (1 + vs.rate / 100)) * 100) / 100) * 100) / 100
          : Math.round((gross * vs.rate / 100) * 100) / 100;

        return vatAmt > 0;
      });

      if (hasVatBearingLine && !cachedVatAccount) {
        if (isMoneyIn) {
          return _result(422, {
            success: false,
            error: missingRoleMessage('vat_output'),
            errorCode: 'MISSING_VAT_OUTPUT_ACCOUNT',
          });
        }

        return _result(422, {
          success: false,
          error: missingRoleMessage('vat_input'),
          errorCode: 'MISSING_VAT_INPUT_ACCOUNT',
        });
      }
    }

    // Process each allocation line
    for (const line of lines) {
      const gross = Math.round(Number(line.amount) * 100) / 100;
      const lineDesc = line.description || bankTxn.description;
      const vs = line.vatSettingId ? vatSettingMap[line.vatSettingId] : null;

      if (vs && vs.rate > 0) {
        // VAT-bearing allocation (ACCOUNT type only — not CUSTOMER/SUPPLIER payments)
        // Default: gross amount is VAT-inclusive. Override with vatInclusive: false if ex-VAT.
        const vatInclusive = line.vatInclusive !== false; // default true
        let exVat, vatAmt;

        if (vatInclusive) {
          exVat  = Math.round((gross / (1 + vs.rate / 100)) * 100) / 100;
          vatAmt = Math.round((gross - exVat) * 100) / 100;
        } else {
          exVat  = gross;
          vatAmt = Math.round((gross * vs.rate / 100) * 100) / 100;
        }

        // Allocation account line at ex-VAT amount
        journalLines.push({
          accountId:   line.accountId,
          debit:       isMoneyIn ? 0 : exVat,
          credit:      isMoneyIn ? exVat : 0,
          description: lineDesc
        });

        // VAT account line — Input (1400) for payments out, Output (2300) for receipts in
        const vatAccount = cachedVatAccount;
        if (!vatAccount) {
          // Defensive guard: flow should already have hard-blocked before journal creation.
          return _result(422, {
            success: false,
            error: isMoneyIn
              ? 'VAT Output account (code 2300) not found. Please provision the base chart of accounts before posting VAT-bearing bank allocations.'
              : 'VAT Input account (code 1400) not found. Please provision the base chart of accounts before posting VAT-bearing bank allocations.',
            errorCode: isMoneyIn ? 'MISSING_VAT_OUTPUT_ACCOUNT' : 'MISSING_VAT_INPUT_ACCOUNT',
          });
        }

        journalLines.push({
          accountId:   vatAccount.id,
          debit:       isMoneyIn ? 0 : vatAmt,
          credit:      isMoneyIn ? vatAmt : 0,
          description: `VAT — ${vs.name} (${vs.rate}%) on: ${lineDesc}`
        });
      } else {
        // No VAT — standard single-line allocation
        journalLines.push({
          accountId:   line.accountId,
          debit:       isMoneyIn ? 0 : gross,
          credit:      isMoneyIn ? gross : 0,
          description: lineDesc
        });
      }
    }

    // Create draft journal (no pg client — uses Supabase directly)
    const journal = await JournalService.createDraftJournal({
      companyId: req.user.companyId,
      date: bankTxn.date,
      reference: bankTxn.reference,
      description: description || `Bank: ${bankTxn.description}`,
      sourceType: 'bank',
      createdByUserId: req.user.id,
      lines: journalLines,
      metadata: Object.assign(
        { bankTransactionId: bankTxn.id },
        appliedRuleId != null ? { appliedRuleId } : {},
        // Paytime spec 10 VU-04: which payroll payment this bank line was confirmed as
        PayrollBankMatching.cleanMatchKey(payrollMatchKey) ? { payrollMatchKey: PayrollBankMatching.cleanMatchKey(payrollMatchKey) } : {},
        seanAuto ? { seanAutoAllocated: true } : {}
      )
    });

    // Post the journal — guarantees journal.status = 'posted' on success.
    // If posting fails the journal is still in 'draft' — clean it up to prevent
    // orphaned GL entries and return a structured error the accountant can act on.
    try {
      await JournalService.postJournal(journal.id, req.user.companyId, req.user.id);
    } catch (postErr) {
      console.error('[bank.allocate] postJournal failed for journal', journal.id,
        ':', postErr.message, '— deleting orphaned draft journal.');
      try {
        await supabase.from('journal_lines').delete().eq('journal_id', journal.id);
        await supabase.from('journals').delete().eq('id', journal.id)
          .eq('company_id', req.user.companyId);
        console.log('[bank.allocate] Orphaned draft journal', journal.id, 'deleted.');
      } catch (cleanupErr) {
        console.error('[bank.allocate] Draft journal cleanup failed. Journal', journal.id,
          'is orphaned at status=draft. Manual cleanup required.', cleanupErr.message);
      }
      return _result(400, {
        success: false,
        error: `Allocation failed: could not post journal to the General Ledger. ${postErr.message}`,
        errorCode: 'JOURNAL_POST_FAILED',
        details: { journalId: journal.id, reason: postErr.message }
      });
    }

    // ── Post-posting safety validation ───────────────────────────────────────
    // Re-read the journal fresh from the DB and confirm every accounting
    // integrity condition before allowing the bank transaction to be marked
    // 'matched'.  A failed check reverses the journal and surfaces a clear error.
    const validation = await _validatePostedAllocationJournal(
      req.user.companyId, journal.id, bankTxn, ledgerAccountId
    );
    if (!validation.valid) {
      console.error(
        '[bank.allocate] Post-posting validation failed. Journal ID:', journal.id,
        '| Reason:', validation.reason,
        '— Attempting reversal to prevent a dangling GL entry.'
      );
      let autoReversalSucceeded = false;
      try {
        await JournalService.reverseJournal(
          journal.id,
          req.user.companyId,
          req.user.id,
          `Auto-reversed: post-posting validation failed — ${validation.reason}`
        );
        autoReversalSucceeded = true;
      } catch (revErr) {
        console.error('[bank.allocate] Reversal also failed. Journal', journal.id,
          'may be dangling in GL. Manual cleanup required.', revErr.message);
      }
      await AuditLogger.logSystemAction(
        req.user.companyId,
        'SYSTEM_ERROR',
        'BANK_ALLOCATION',
        bankTxn.id,
        null,
        {
          error: validation.reason,
          journalId: journal.id,
          bankTransactionId: bankTxn.id,
          autoReversalAttempted: true,
          autoReversalSucceeded,
          danglingJournal: !autoReversalSucceeded,
        },
        `Bank allocation failed: post-posting validation error — ${validation.reason}`
      );
      return _result(500, {
        error: `Allocation failed post-posting validation: ${validation.reason}. The journal has been reversed.`,
        journalId: journal.id
      });
    }

    // Resolve the primary allocation account name for display in the Reviewed tab.
    // Use lines[0].accountId (the first user-specified line — the expense/income account).
    let allocatedAccountId   = null;
    let allocatedAccountName = null;
    if (lines && lines.length > 0 && lines[0].accountId) {
      allocatedAccountId = lines[0].accountId;
      const { data: acctRow } = await supabase
        .from('accounts')
        .select('name')
        .eq('id', lines[0].accountId)
        .eq('company_id', req.user.companyId)
        .maybeSingle();
      allocatedAccountName = acctRow?.name || null;
    }

    // Mark transaction as matched — persist display fields so the Reviewed tab
    // can show the allocation type, account, and VAT setting without a journal_lines JOIN.
    const linkTimestamp = new Date().toISOString();
    const linkPayload = {
      status:                'matched',
      matched_entity_type:   'JOURNAL',
      matched_entity_id:     journal.id,
      matched_by_user_id:    req.user.id,
      matched_at:            linkTimestamp,
      updated_at:            linkTimestamp,
      allocated_account_id:  allocatedAccountId,
      allocation_type:       allocationType || null,
      allocated_account_name: allocatedAccountName,
      vat_setting_id:        (lines[0]?.vatSettingId) ? parseInt(lines[0].vatSettingId, 10) : null,
      // Who decided this allocation (migration 175) — shown in the Reviewed tab
      allocation_source:     seanAuto ? 'sean_auto'
        : appliedRuleId != null ? 'bank_rule'
        : PayrollBankMatching.cleanMatchKey(payrollMatchKey) ? 'payroll'
        : 'manual'
    };
    const { error: updErr } = await supabase
      .from('bank_transactions')
      .update(linkPayload)
      .eq('id', bankTxn.id)
      .eq('company_id', req.user.companyId);  // defence-in-depth: confirm tenant scope on write

    if (updErr) {
      // Journal is posted but bank transaction linkage update failed.
      // This would leave a dangling posted journal in the GL with no bank transaction pointing at it.
      // Attempt to reverse the journal to restore a clean state, then surface a real error to the caller.
      console.error(
        `[BANK-ALLOC-LINK-FAIL] journalId=${journal.id} | bankTransactionId=${bankTxn.id} | companyId=${req.user.companyId}`,
        '\n  errorCode:',    updErr.code,
        '\n  errorMessage:', updErr.message,
        '\n  errorDetails:', JSON.stringify(updErr.details),
        '\n  errorHint:',    updErr.hint,
        '\n  failedPayload:', JSON.stringify(linkPayload),
        '\n  — Attempting journal reversal to prevent dangling GL entry.'
      );
      let linkageReversalSucceeded = false;
      try {
        await JournalService.reverseJournal(
          journal.id,
          req.user.companyId,
          req.user.id,
          `Auto-reversed: bank transaction ${bankTxn.id} linkage update failed during allocation`
        );
        linkageReversalSucceeded = true;
        console.warn('[bank.allocate] Journal', journal.id, 'reversed after bank transaction link failure. Bank transaction remains unmatched.');
      } catch (reverseErr) {
        // Reversal also failed — GL has a dangling posted journal that needs manual cleanup.
        console.error(
          '[bank.allocate] Reversal also failed. Journal ID', journal.id,
          'is posted in GL without a bank transaction link. Manual cleanup required.',
          reverseErr.message
        );
      }
      await AuditLogger.logSystemAction(
        req.user.companyId,
        'SYSTEM_ERROR',
        'BANK_ALLOCATION',
        bankTxn.id,
        null,
        {
          error: updErr.message,
          journalId: journal.id,
          bankTransactionId: bankTxn.id,
          autoReversalAttempted: true,
          autoReversalSucceeded: linkageReversalSucceeded,
          danglingJournal: !linkageReversalSucceeded,
        },
        `Bank allocation failed: bank transaction linkage update error after GL post`
      );
      return _result(500, {
        error: 'Allocation failed: the journal was posted but the bank transaction could not be linked. The journal has been reversed. Please try again.',
        journalId: journal.id
      });
    }

    await AuditLogger.logUserAction(
      req,
      'ALLOCATE',
      'BANK_TRANSACTION',
      bankTxn.id,
      { status: 'unmatched' },
      { status: 'matched', journalId: journal.id, ...(seanAuto ? { allocationSource: 'sean_auto' } : {}) },
      seanAuto
        ? 'Bank transaction auto-allocated by Sean from this client\'s own history (opt-in, ≤ R5 000)'
        : 'Bank transaction allocated to journal'
    );

    // Log rule acceptance if this allocation was triggered by a bank allocation rule
    if (appliedRuleId != null) {
      AuditLogger.logUserAction(
        req,
        'BANK_RULE_ACCEPTED',
        'BANK_ALLOCATION_RULE',
        appliedRuleId,
        null,
        { bankTransactionId: bankTxn.id, journalId: journal.id, accountId: lines[0]?.accountId || null },
        `Bank allocation rule ${appliedRuleId} suggestion accepted`
      ).catch(err =>
        console.error('[bank.allocate] BANK_RULE_ACCEPTED audit log failed:', err.message)
      );
    }

    // SEAN Bank Learning — fire async event for trusted sources (pdf / api).
    // Untrusted sources (csv / manual) are silently ignored inside recordBankAllocationEvent.
    // Only the first allocation line is recorded (primary account code for the transaction).
    const primaryLine = lines[0];
    if (primaryLine && primaryLine.accountId) {
      // Resolve account code for the learning event (non-blocking — errors are swallowed)
      supabase
        .from('accounts')
        .select('code, name')
        .eq('id', primaryLine.accountId)
        .eq('company_id', req.user.companyId)
        .maybeSingle()
        .then(({ data: acct }) => {
          bankLearning.recordBankAllocationEvent({
            companyId:            req.user.companyId,
            bankTransactionId:    bankTxn.id,
            importSource:         bankTxn.import_source || 'manual',
            // The BANK's name (e.g. "ABSA") — never the bank account's own name,
            // which is usually the client's company name and must not end up
            // in the cross-client pattern table (bank-learning privacy rule).
            bankName:             bankTxn.bank_accounts?.bank_name || null,
            rawDescription:       bankTxn.description,
            allocatedAccountId:   primaryLine.accountId,
            allocatedAccountCode: acct?.code || null,
            allocatedAccountName: acct?.name || null,
            journalId:            journal.id,
            createdByUserId:      req.user.id
          }).catch(err =>
            console.error('[SEAN Bank Learning] recordBankAllocationEvent error:', err.message)
          );
        })
        .catch(() => {}); // non-blocking — never fail the allocation response
    }

    const fullJournal = await JournalService.getJournalWithLines(journal.id, req.user.companyId);

    return _result(201, {
      message: 'Bank transaction allocated and posted to General Ledger',
      journal: fullJournal
    });

  } catch (error) {
    console.error('[bank.allocate] Unhandled error:', error);
    return _result(400, {
      success: false,
      error: error.message || 'Failed to allocate bank transaction',
      errorCode: error.errorCode || 'ALLOCATION_FAILED'
    });
  }
}

/**
 * DELETE /api/bank/transactions/:id/allocate  (unallocate)
 * Reverse the posted journal and reset the transaction back to unmatched.
 * Works on both 'matched' and 'reconciled' statuses.
 */
// ─────────────────────────────────────────────────────────────────────────────
// _clearBankTransactionAllocation
// ─────────────────────────────────────────────────────────────────────────────
// Shared by the unallocate endpoint and the transfer-to-another-account
// endpoint below — both need the exact same "safely undo whatever this
// transaction is currently matched/reconciled to" step before they can touch
// it further. Reverses the linked journal (if any) and resets every
// allocation/match field to a clean unmatched state.
//
// Throws (with .statusCode set) if the linked journal sits in a locked VAT
// period — the caller must not proceed past that. A journal-reversal failure
// for any OTHER reason is logged but does not throw, matching the existing
// unallocate behaviour: the transaction is still reset rather than left in a
// half-allocated state the UI can't represent.
//
// No-op (returns { alreadyUnmatched: true }) when the transaction is already
// unmatched — nothing to reverse or clear.
async function _clearBankTransactionAllocation(bankTxn, companyId, userId, reasonPrefix) {
  if (bankTxn.status === 'unmatched') return { alreadyUnmatched: true };

  // A line that IS a supplier payment / customer receipt (bankPartyLink) must be undone by
  // voiding that payment — reversing only its journal here would leave the invoices settled.
  const linkedPayment = await BankPartyLink.partyPaymentForJournal(companyId, bankTxn.matched_entity_id);
  if (linkedPayment) {
    const err = new Error(BankPartyLink.linkedPaymentMessage(linkedPayment));
    err.statusCode = 409;
    throw err;
  }

  if (bankTxn.matched_entity_id) {
    const vatLock = await JournalService.isVatPeriodLocked(bankTxn.matched_entity_id);
    if (vatLock.locked) {
      const err = new Error(
        `Cannot modify this transaction — it is included in locked VAT period ${vatLock.periodKey}. VAT periods that have been locked cannot be changed.`
      );
      err.statusCode = 403;
      throw err;
    }

    try {
      await JournalService.reverseJournal(
        bankTxn.matched_entity_id, companyId, userId,
        `${reasonPrefix}: ${bankTxn.description}`
      );
    } catch (journalErr) {
      // If journal already reversed or not found, continue — still reset the transaction
      console.warn('_clearBankTransactionAllocation: journal reverse warning:', journalErr.message);
    }
  }

  await supabase
    .from('bank_transactions')
    .update({
      status: 'unmatched',
      matched_entity_type:    null,
      matched_entity_id:      null,
      matched_by_user_id:     null,
      reconciled_at:          null,
      allocated_account_id:   null,
      allocation_type:        null,
      allocated_account_name: null,
      allocation_source:      null,
      vat_setting_id:         null
    })
    .eq('id', bankTxn.id);

  return { alreadyUnmatched: false };
}

router.delete('/transactions/:id/allocate', authenticate, hasPermission('bank.allocate'), async (req, res) => {
  try {
    const { data: bankTxn, error: txnErr } = await supabase
      .from('bank_transactions')
      .select('id, status, matched_entity_id, description')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .single();

    if (txnErr || !bankTxn) {
      return res.status(404).json({ error: 'Bank transaction not found' });
    }

    if (bankTxn.status === 'unmatched') {
      return res.status(409).json({ error: 'Transaction is not allocated' });
    }

    try {
      await _clearBankTransactionAllocation(bankTxn, req.user.companyId, req.user.id, 'Unallocated');
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }

    await AuditLogger.logUserAction(
      req, 'UNALLOCATE', 'BANK_TRANSACTION', bankTxn.id,
      { status: bankTxn.status, journalId: bankTxn.matched_entity_id },
      { status: 'unmatched' },
      'Bank transaction unallocated'
    );

    res.json({ message: 'Transaction unallocated. Journal reversed.' });
  } catch (error) {
    console.error('Error unallocating bank transaction:', error);
    res.status(500).json({ error: error.message || 'Failed to unallocate bank transaction' });
  }
});

/**
 * POST /api/bank/transactions/:id/unreconcile
 * Move a reconciled transaction back to matched (allows editing allocation).
 */
router.post('/transactions/:id/unreconcile', authenticate, hasPermission('bank.reconcile'), async (req, res) => {
  try {
    const { data: bankTxn, error: txnErr } = await supabase
      .from('bank_transactions')
      .select('id, status')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .single();

    if (txnErr || !bankTxn) {
      return res.status(404).json({ error: 'Bank transaction not found' });
    }

    if (bankTxn.status !== 'reconciled') {
      return res.status(409).json({ error: 'Transaction is not reconciled' });
    }

    await supabase
      .from('bank_transactions')
      .update({ status: 'matched', reconciled_at: null })
      .eq('id', bankTxn.id);

    await AuditLogger.logUserAction(
      req, 'UNRECONCILE', 'BANK_TRANSACTION', bankTxn.id,
      { status: 'reconciled' }, { status: 'matched' },
      'Bank transaction unreconciled'
    );

    res.json({ message: 'Transaction moved back to matched.' });
  } catch (error) {
    console.error('Error unreconciling bank transaction:', error);
    res.status(500).json({ error: error.message || 'Failed to unreconcile' });
  }
});

/**
 * PUT /api/bank/transactions/transfer
 * Move one or more transactions to a DIFFERENT bank account — for when an
 * import (staged or confirmed) landed on the wrong bank account (e.g. it
 * should have gone to Petty Cash but ended up in the cheque account).
 *
 * Any existing allocation/reconciliation on the transaction was made against
 * the WRONG account's context, so it is not carried over: the linked journal
 * (if any) is reversed exactly as the unallocate endpoint does, and the
 * transaction lands in the target account as a fresh, unmatched "New
 * Transaction" — ready to be re-allocated from scratch against the correct
 * account.
 *
 * Body: { transactionIds: number[], targetBankAccountId: number }
 * Response: { message, transferred, skipped: [{id, reason}], errors: [{id, error}] }
 */
router.put('/transactions/transfer', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { transactionIds, targetBankAccountId } = req.body;

    if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ error: 'transactionIds must be a non-empty array' });
    }
    if (!targetBankAccountId) {
      return res.status(400).json({ error: 'targetBankAccountId is required' });
    }

    const companyId = req.user.companyId;

    const { data: targetAccount } = await supabase
      .from('bank_accounts')
      .select('id, name')
      .eq('id', targetBankAccountId)
      .eq('company_id', companyId)
      .single();

    if (!targetAccount) {
      return res.status(404).json({ error: 'Target bank account not found' });
    }

    const { data: txns, error: txnsErr } = await supabase
      .from('bank_transactions')
      .select('id, bank_account_id, status, matched_entity_id, description')
      .in('id', transactionIds)
      .eq('company_id', companyId);

    if (txnsErr) throw new Error(txnsErr.message);

    const found   = txns || [];
    const skipped = [];
    const errors  = [];
    const moved   = [];

    const auditMove = (txn) => AuditLogger.logUserAction(
      req, 'TRANSFER', 'BANK_TRANSACTION', txn.id,
      { bank_account_id: txn.bank_account_id, status: txn.status },
      { bank_account_id: targetBankAccountId, status: 'unmatched' },
      `Bank transaction moved to ${targetAccount.name} (account ${targetBankAccountId})`
    );

    // Unallocated lines have nothing to reverse, so they move in ONE update.
    // Before, every line was its own update + audit insert in sequence
    // (~30s per 50 lines). The status condition makes sure a line that got
    // allocated in the meantime is not moved here; it falls through to the
    // careful per-line path below instead.
    const toMove = found.filter(t => String(t.bank_account_id) !== String(targetBankAccountId));
    found.filter(t => !toMove.includes(t))
      .forEach(t => skipped.push({ id: t.id, reason: 'Already in the target account' }));

    const plain = toMove.filter(t => t.status === 'unmatched');
    const handledIds = new Set();
    if (plain.length) {
      const { data: bulkMoved, error: bulkErr } = await supabase
        .from('bank_transactions')
        .update({ bank_account_id: targetBankAccountId })
        .in('id', plain.map(t => t.id))
        .eq('company_id', companyId)
        .eq('status', 'unmatched')
        .select('id');
      if (bulkErr) throw new Error(bulkErr.message);
      (bulkMoved || []).forEach(r => handledIds.add(r.id));
      const movedPlain = plain.filter(t => handledIds.has(t.id));
      await Promise.all(movedPlain.map(auditMove));
      movedPlain.forEach(t => moved.push(t.id));
    }

    // Allocated lines: reverse the journal first, one at a time (journal
    // numbering must stay sequential).
    for (const txn of toMove) {
      if (handledIds.has(txn.id)) continue;
      if (txn.status === 'unmatched') {
        // Was unmatched when read but no longer by the time of the bulk move
        // (allocated in another tab). Don't guess — let the user retry.
        errors.push({ id: txn.id, error: 'Changed while moving — please try again' });
        continue;
      }

      try {
        await _clearBankTransactionAllocation(
          txn, companyId, req.user.id, `Transferred to ${targetAccount.name}`
        );

        const { error: updateErr } = await supabase
          .from('bank_transactions')
          .update({ bank_account_id: targetBankAccountId })
          .eq('id', txn.id)
          .eq('company_id', companyId);

        if (updateErr) throw new Error(updateErr.message);

        await auditMove(txn);

        moved.push(txn.id);
      } catch (err) {
        errors.push({ id: txn.id, error: err.message });
      }
    }

    const notFoundIds = transactionIds.filter(id => !found.some(t => t.id === id));
    notFoundIds.forEach(id => skipped.push({ id, reason: 'Not found' }));

    let message = `${moved.length} transaction(s) moved to ${targetAccount.name} — ready to allocate.`;
    if (skipped.length) message += ` ${skipped.length} skipped.`;
    if (errors.length)  message += ` ${errors.length} failed.`;

    res.json({ message, transferred: moved.length, skipped, errors });

  } catch (error) {
    console.error('Error transferring bank transactions:', error);
    res.status(500).json({ error: error.message || 'Failed to transfer bank transactions' });
  }
});

/**
 * POST /api/bank/reconcile
 * Mark transactions as reconciled and (optionally) create a recon session record.
 *
 * Required: transactionIds
 * Optional (for session creation): bankAccountId, statementDate,
 *   statementClosingBalance, clearedBalance
 *   — when all four optional fields are provided a bank_recon_sessions row is
 *     created and each reconciled transaction is linked to it via recon_session_id.
 *   — omitting them keeps backward compatibility (transactions are still reconciled
 *     but no session row is written).
 */
router.post('/reconcile', authenticate, hasPermission('bank.reconcile'), async (req, res) => {
  try {
    const {
      transactionIds,
      bankAccountId,
      statementDate,
      statementClosingBalance,
      clearedBalance,
    } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ error: 'Transaction IDs array is required' });
    }

    // Determine whether to create a formal recon session
    const createSession = (
      bankAccountId != null &&
      statementDate != null &&
      statementClosingBalance != null &&
      clearedBalance != null
    );

    // ── Step 1: Fetch all requested transactions scoped to this company ──────
    const { data: txns, error: fetchErr } = await supabase
      .from('bank_transactions')
      .select('id, status, matched_entity_id, matched_entity_type, description, bank_account_id')
      .in('id', transactionIds)
      .eq('company_id', req.user.companyId);

    if (fetchErr) throw new Error(fetchErr.message);

    const txnMap = {};
    (txns || []).forEach(t => { txnMap[t.id] = t; });

    // ── Step 2: Validate each requested transaction ──────────────────────────
    // A transaction may only be reconciled if:
    //   a) it exists and belongs to this company
    //   b) its status is 'matched'
    //   c) it has a linked journal (matched_entity_id is not null)
    const valid   = [];   // can proceed to journal verification
    const invalid = [];   // rejected with reason — nothing will be reconciled

    for (const txnId of transactionIds) {
      const txn = txnMap[txnId];
      if (!txn) {
        invalid.push({ id: txnId, reason: 'Transaction not found or does not belong to this company' });
        continue;
      }
      if (txn.status !== 'matched') {
        invalid.push({ id: txnId, reason: `Status is '${txn.status}', expected 'matched'` });
        continue;
      }
      if (!txn.matched_entity_id) {
        invalid.push({
          id: txnId,
          reason: 'Transaction has no linked journal (matched_entity_id is missing). Unallocate and reallocate the transaction first.'
        });
        continue;
      }
      valid.push(txn);
    }

    // ── Step 3: Verify all linked journals exist and are posted ──────────────
    // Reconciliation MUST be backed by a real posted journal.
    // A transaction pointing at a missing or unposted journal cannot be reconciled.
    if (valid.length > 0) {
      const journalIds = [...new Set(valid.map(t => t.matched_entity_id))];
      const { data: journals, error: jErr } = await supabase
        .from('journals')
        .select('id, status')
        .in('id', journalIds)
        .eq('company_id', req.user.companyId);

      if (jErr) throw new Error(jErr.message);

      const journalMap = {};
      (journals || []).forEach(j => { journalMap[j.id] = j; });

      const verified = [];
      for (const txn of valid) {
        const j = journalMap[txn.matched_entity_id];
        if (!j) {
          invalid.push({
            id: txn.id,
            reason: `Linked journal (ID ${txn.matched_entity_id}) not found in the GL. ` +
                    `Cannot reconcile without a valid posted journal. Unallocate and reallocate.`
          });
        } else if (j.status !== 'posted') {
          invalid.push({
            id: txn.id,
            reason: `Linked journal (ID ${txn.matched_entity_id}) has status '${j.status}', ` +
                    `not 'posted'. Only transactions backed by a posted journal can be reconciled.`
          });
        } else {
          verified.push(txn);
        }
      }
      valid.length = 0;
      valid.push(...verified);
    }

    // ── Step 4: Reject the entire batch if any transaction cannot be reconciled
    // All-or-nothing: don't partially reconcile. Return the validation errors so
    // the accountant can fix the problem before retrying.
    if (invalid.length > 0) {
      return res.status(422).json({
        error: `${invalid.length} transaction(s) failed validation. No changes were made.`,
        invalidTransactions: invalid,
        validCount: valid.length
      });
    }

    // ── Step 5: Create recon session BEFORE updating transactions ─────────────
    // Insert the session first so we have a sessionId to stamp on each transaction.
    // If session creation fails, the entire reconciliation is aborted (no transactions
    // are marked reconciled) — this keeps the session and transaction state consistent.
    let sessionId = null;
    if (createSession) {
      const sessionPayload = {
        company_id:                req.user.companyId,
        bank_account_id:           Number(bankAccountId),
        statement_date:            statementDate,
        statement_closing_balance: Number(statementClosingBalance),
        cleared_balance:           Number(clearedBalance),
        difference:                Number((Number(statementClosingBalance) - Number(clearedBalance)).toFixed(2)),
        transaction_count:         valid.length,
        created_by:                req.user.id || null,
      };

      const { data: session, error: sessionErr } = await supabase
        .from('bank_recon_sessions')
        .insert(sessionPayload)
        .select('id')
        .single();

      if (sessionErr) {
        console.error('[bank.reconcile] Failed to create recon session:', sessionErr.message);
        return res.status(500).json({
          error: 'Failed to create reconciliation session record. No changes were made.',
          detail: sessionErr.message,
        });
      }
      sessionId = session.id;
    }

    // ── Step 6: Mark all verified transactions as reconciled ─────────────────
    const reconciledAt = new Date().toISOString();
    const succeeded    = [];
    const failed       = [];

    for (const txn of valid) {
      try {
        const updatePayload = {
          status:           'reconciled',
          reconciled_at:    reconciledAt,
          recon_session_id: sessionId, // null when no session fields provided
        };

        const { error: updErr } = await supabase
          .from('bank_transactions')
          .update(updatePayload)
          .eq('id', txn.id)
          .eq('company_id', req.user.companyId)
          .eq('status', 'matched');  // double-guard: must still be matched at write time

        if (updErr) {
          failed.push({ id: txn.id, reason: updErr.message });
          console.error('[bank.reconcile] Update failed for txn', txn.id, ':', updErr.message);
        } else {
          succeeded.push(txn.id);
        }
      } catch (itemErr) {
        failed.push({ id: txn.id, reason: itemErr.message });
        console.error('[bank.reconcile] Exception for txn', txn.id, ':', itemErr.message);
      }
    }

    // If any updates failed after session was created, correct the session count
    if (sessionId && failed.length > 0) {
      await supabase
        .from('bank_recon_sessions')
        .update({ transaction_count: succeeded.length })
        .eq('id', sessionId)
        .catch(e => console.error('[bank.reconcile] Could not correct session count:', e.message));
    }

    // ── Step 7: Audit log — one entry per successfully reconciled transaction ─
    for (const txnId of succeeded) {
      const txn = txnMap[txnId];
      AuditLogger.logUserAction(
        req,
        'RECONCILE',
        'BANK_TRANSACTION',
        txnId,
        { status: 'matched', journalId: txn?.matched_entity_id },
        { status: 'reconciled', reconciled_at: reconciledAt, recon_session_id: sessionId },
        'Bank transaction reconciled'
      ).catch(err => console.error('[bank.reconcile] Audit log error for txn', txnId, ':', err.message));
    }

    if (sessionId) {
      AuditLogger.logUserAction(
        req,
        'CREATE',
        'BANK_RECON_SESSION',
        sessionId,
        null,
        {
          bank_account_id:           bankAccountId,
          statement_date:            statementDate,
          statement_closing_balance: statementClosingBalance,
          transaction_count:         succeeded.length,
        },
        'Bank reconciliation session created'
      ).catch(err => console.error('[bank.reconcile] Session audit log error:', err.message));
    }

    // ── Step 8: Return structured result ─────────────────────────────────────
    if (failed.length > 0 && succeeded.length === 0) {
      return res.status(500).json({
        error: 'All reconciliation updates failed',
        failedTransactions: failed
      });
    }

    if (failed.length > 0) {
      return res.status(207).json({
        message: `${succeeded.length} transaction(s) reconciled. ${failed.length} update(s) failed.`,
        count: succeeded.length,
        reconciledIds: succeeded,
        sessionId,
        failedTransactions: failed
      });
    }

    res.json({
      message: `${succeeded.length} transaction(s) reconciled successfully`,
      count: succeeded.length,
      reconciledIds: succeeded,
      sessionId,
    });

  } catch (error) {
    console.error('Error reconciling transactions:', error);
    res.status(500).json({ error: 'Failed to reconcile transactions' });
  }
});

/**
 * POST /api/bank/transactions/:id/attachments
 * Upload attachment for a bank transaction
 */
router.post('/transactions/:id/attachments', authenticate, hasPermission('bank.manage'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Verify transaction exists and belongs to user's company — before anything is stored
    const { data: txnCheck } = await supabase
      .from('bank_transactions')
      .select('id')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .single();

    if (!txnCheck) {
      return res.status(404).json({ error: 'Bank transaction not found' });
    }

    const { storagePath } = await bankAttachmentFiles.upload({
      companyId:        req.user.companyId,
      ownerId:          txnCheck.id,
      buffer:           req.file.buffer,
      originalFilename: req.file.originalname,
      contentType:      req.file.mimetype,
    });

    // Save attachment record
    const { data: attachment, error } = await supabase
      .from('bank_transaction_attachments')
      .insert({
        company_id: req.user.companyId,
        bank_transaction_id: req.params.id,
        filename: path.basename(storagePath),
        original_filename: req.file.originalname,
        file_path: storagePath,
        file_size: req.file.size,
        mime_type: req.file.mimetype,
        uploaded_by_user_id: req.user.id
      })
      .select()
      .single();

    if (error) {
      // No record → no orphan file in storage
      await bankAttachmentFiles.remove(storagePath).catch(e =>
        console.error('[bank attachments] orphan clean-up failed for', storagePath, e.message));
      throw new Error(error.message);
    }

    await AuditLogger.logUserAction(
      req,
      'UPLOAD',
      'BANK_TRANSACTION_ATTACHMENT',
      attachment.id,
      null,
      { filename: req.file.originalname, transactionId: req.params.id },
      'Attachment uploaded to bank transaction'
    );

    res.status(201).json({
      message: 'Attachment uploaded successfully',
      attachment
    });

  } catch (error) {
    console.error('Error uploading attachment:', error);
    res.status(500).json({ error: error.message || 'Failed to upload attachment' });
  }
});

/**
 * GET /api/bank/transactions/:id/attachments
 * Get all attachments for a bank transaction
 */
router.get('/transactions/:id/attachments', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('bank_transaction_attachments')
      .select('*, users!uploaded_by_user_id(email, first_name, last_name)')
      .eq('bank_transaction_id', req.params.id)
      .eq('company_id', req.user.companyId)
      .order('created_at', { ascending: false });

    if (error) throw new Error(error.message);

    const attachments = (data || []).map(a => ({
      ...a,
      uploaded_by_email: a.users?.email,
      first_name: a.users?.first_name,
      last_name: a.users?.last_name
    }));

    res.json({
      attachments,
      count: attachments.length
    });

  } catch (error) {
    console.error('Error fetching attachments:', error);
    res.status(500).json({ error: 'Failed to fetch attachments' });
  }
});

/**
 * GET /api/bank/attachments/:attachmentId/download
 * Download an attachment
 */
router.get('/attachments/:attachmentId/download', authenticate, hasPermission('bank.view'), async (req, res) => {
  try {
    const { data: attachment, error } = await supabase
      .from('bank_transaction_attachments')
      .select('*')
      .eq('id', req.params.attachmentId)
      .eq('company_id', req.user.companyId)
      .single();

    if (error || !attachment) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    let buffer;
    try {
      buffer = await bankAttachmentFiles.download(attachment.file_path);
    } catch (e) {
      console.error('[bank attachments] download failed for', attachment.file_path, e.message);
      return res.status(404).json({ error: 'File not found in storage' });
    }

    const safeName = String(attachment.original_filename || 'attachment').replace(/["\r\n]/g, '');
    res.setHeader('Content-Type', attachment.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.send(buffer);

  } catch (error) {
    console.error('Error downloading attachment:', error);
    res.status(500).json({ error: 'Failed to download attachment' });
  }
});

/**
 * DELETE /api/bank/attachments/:attachmentId
 * Delete an attachment
 */
router.delete('/attachments/:attachmentId', authenticate, hasPermission('bank.manage'), async (req, res) => {
  try {
    const { data: attachment, error: fetchErr } = await supabase
      .from('bank_transaction_attachments')
      .select('*')
      .eq('id', req.params.attachmentId)
      .eq('company_id', req.user.companyId)
      .single();

    if (fetchErr || !attachment) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    // Delete from database
    const { error: deleteErr } = await supabase
      .from('bank_transaction_attachments')
      .delete()
      .eq('id', req.params.attachmentId)
      .eq('company_id', req.user.companyId);

    if (deleteErr) throw new Error(deleteErr.message);

    // Delete the stored file (record is already gone; a failed remove only leaves an orphan object)
    await bankAttachmentFiles.remove(attachment.file_path).catch(e =>
      console.error('[bank attachments] storage remove failed for', attachment.file_path, e.message));

    await AuditLogger.logUserAction(
      req,
      'DELETE',
      'BANK_TRANSACTION_ATTACHMENT',
      req.params.attachmentId,
      { filename: attachment.original_filename },
      null,
      'Attachment deleted from bank transaction'
    );

    res.json({
      message: 'Attachment deleted successfully'
    });

  } catch (error) {
    console.error('Error deleting attachment:', error);
    res.status(500).json({ error: 'Failed to delete attachment' });
  }
});

/**
 * DELETE /api/bank/transactions/bulk
 * Delete multiple bank transactions in one request.
 * Body: { ids: string[], force?: boolean }
 * MUST be registered before DELETE /transactions/:id so Express doesn't match "bulk" as :id.
 */
router.delete('/transactions/bulk', authenticate, hasPermission('bank.manage'), async (req, res) => {
  const { ids, force } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids array is required' });
  }

  const companyId = req.user.companyId;

  try {
    const { data: txns, error: fetchErr } = await supabase
      .from('bank_transactions')
      .select('id, status, description, amount, date, matched_entity_id')
      .in('id', ids)
      .eq('company_id', companyId);

    if (fetchErr) throw new Error(fetchErr.message);

    const found    = txns || [];
    const blocked  = [];
    const eligible = [];

    for (const txn of found) {
      const linkedPayment = txn.status === 'matched'
        ? await BankPartyLink.partyPaymentForJournal(companyId, txn.matched_entity_id) : null;
      if (txn.status === 'reconciled') {
        blocked.push({ id: txn.id, reason: 'reconciled' });
      } else if (linkedPayment) {
        // Even with force: void the payment instead (bankPartyLink).
        blocked.push({ id: txn.id, reason: 'party_payment', detail: BankPartyLink.linkedPaymentMessage(linkedPayment) });
      } else if (txn.status === 'matched' && !force) {
        blocked.push({ id: txn.id, reason: 'allocated', journalRef: txn.matched_entity_id });
      } else {
        eligible.push(txn);
      }
    }

    // Reverse the linked journal for every matched transaction BEFORE deleting
    // it — a force-deleted transaction used to just vanish, leaving its
    // posted journal permanently orphaned in the GL (found live on a real
    // client: two deleted transactions were each re-allocated via a later
    // import, double-booking the GL because the original journal was never
    // reversed). Any row whose reversal fails is pulled OUT of the delete
    // set and into `blocked` instead — it is never deleted without its
    // journal being reversed first, so the transaction list and the GL can
    // never drift out of sync with each other.
    const toDelete = [];
    for (const txn of eligible) {
      if (txn.status === 'matched' && txn.matched_entity_id) {
        try {
          await JournalService.reverseJournal(
            txn.matched_entity_id, companyId, req.user.id,
            `Transaction deleted (bulk): ${txn.description}`
          );
          toDelete.push(txn);
        } catch (reverseErr) {
          blocked.push({ id: txn.id, reason: 'reversal_failed', journalRef: txn.matched_entity_id, detail: reverseErr.message });
        }
      } else {
        toDelete.push(txn);
      }
    }

    if (toDelete.length === 0) {
      return res.json({ success: true, deleted: 0, blocked });
    }

    const eligibleIds = toDelete.map(t => t.id);

    const { data: attachments } = await supabase
      .from('bank_transaction_attachments')
      .select('id, file_path, bank_transaction_id')
      .in('bank_transaction_id', eligibleIds);

    for (const att of (attachments || [])) {
      if (att.file_path) {
        await bankAttachmentFiles.remove(att.file_path).catch(() => { /* non-fatal */ });
      }
    }

    if ((attachments || []).length > 0) {
      await supabase
        .from('bank_transaction_attachments')
        .delete()
        .in('bank_transaction_id', eligibleIds);
    }

    const { error: deleteErr } = await supabase
      .from('bank_transactions')
      .delete()
      .in('id', eligibleIds)
      .eq('company_id', companyId);

    if (deleteErr) throw new Error(deleteErr.message);

    await AuditLogger.logUserAction(
      req, 'DELETE', 'BANK_TRANSACTION', eligibleIds.join(','),
      { count: eligibleIds.length, transactions: toDelete.map(t => ({ id: t.id, description: t.description, amount: t.amount, date: t.date, status: t.status, journalId: t.matched_entity_id || null })) },
      null,
      `Bulk deleted ${eligibleIds.length} bank transaction(s)`
    );

    res.json({ success: true, deleted: eligibleIds.length, blocked });

  } catch (error) {
    console.error('Error bulk-deleting bank transactions:', error);
    res.status(500).json({ error: 'Failed to delete transactions' });
  }
});

/**
 * DELETE /api/bank/transactions/:id
 * Delete a bank transaction.
 * Rules:
 *   - Status 'reconciled'  → always blocked (must reverse reconciliation first)
 *   - Status 'matched'     → blocked unless ?force=1. When forced, the linked
 *                            journal is reversed FIRST (same as the Undo
 *                            button) — a deleted transaction can never leave
 *                            an orphaned posted journal behind. If reversal
 *                            fails, the transaction is NOT deleted, so the
 *                            GL and the bank transaction list can never
 *                            disagree about what's live.
 *   - Attachments are deleted from disk and DB before the transaction row is removed.
 */
router.delete('/transactions/:id', authenticate, hasPermission('bank.manage'), async (req, res) => {
  const { id } = req.params;
  const forceDelete = req.query.force === '1';

  try {
    // Fetch and ownership-check the transaction
    const { data: txn, error: fetchErr } = await supabase
      .from('bank_transactions')
      .select('*')
      .eq('id', id)
      .eq('company_id', req.user.companyId)
      .single();

    if (fetchErr || !txn) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    if (txn.status === 'reconciled') {
      return res.status(403).json({
        error: 'Cannot delete a reconciled transaction. Reverse the reconciliation first.',
        code: 'RECONCILED'
      });
    }

    // A line that IS a supplier payment / customer receipt: void that payment instead, even with force.
    if (txn.status === 'matched') {
      const linkedPayment = await BankPartyLink.partyPaymentForJournal(req.user.companyId, txn.matched_entity_id);
      if (linkedPayment) {
        return res.status(409).json({ error: BankPartyLink.linkedPaymentMessage(linkedPayment), code: 'PARTY_PAYMENT' });
      }
    }

    if (txn.status === 'matched' && !forceDelete) {
      return res.status(409).json({
        error: 'Transaction is allocated to a journal entry. Add ?force=1 to confirm deletion.',
        code: 'ALLOCATED',
        journalRef: txn.matched_entity_id
      });
    }

    // Reverse the linked journal BEFORE deleting — a matched transaction being
    // force-deleted used to just vanish, leaving its posted journal orphaned
    // in the GL forever (found live on a real client: two deleted-then-
    // recreated transactions each got re-allocated via a fresh import,
    // double-booking the GL because the original journal was never reversed).
    // If the reversal fails for any reason, stop here — do NOT delete the
    // transaction — so the bank transaction list and the GL can never drift
    // out of sync with each other.
    if (txn.status === 'matched' && txn.matched_entity_id) {
      try {
        await JournalService.reverseJournal(
          txn.matched_entity_id,
          req.user.companyId,
          req.user.id,
          `Transaction deleted: ${txn.description}`
        );
      } catch (reverseErr) {
        return res.status(409).json({
          error: `Cannot delete: failed to reverse the linked journal (${reverseErr.message}). ` +
                 `Unallocate the transaction manually first, then delete it.`,
          code: 'REVERSAL_FAILED',
          journalRef: txn.matched_entity_id,
        });
      }
    }

    // Delete attachment files from storage first, then DB
    const { data: attachments } = await supabase
      .from('bank_transaction_attachments')
      .select('*')
      .eq('bank_transaction_id', id);

    for (const att of (attachments || [])) {
      if (att.file_path) {
        await bankAttachmentFiles.remove(att.file_path).catch(() => { /* non-fatal */ });
      }
    }

    await supabase
      .from('bank_transaction_attachments')
      .delete()
      .eq('bank_transaction_id', id);

    // Delete the transaction
    const { error: deleteErr } = await supabase
      .from('bank_transactions')
      .delete()
      .eq('id', id)
      .eq('company_id', req.user.companyId);

    if (deleteErr) throw new Error(deleteErr.message);

    await AuditLogger.logUserAction(
      req,
      'DELETE',
      'BANK_TRANSACTION',
      id,
      { description: txn.description, amount: txn.amount, status: txn.status, date: txn.date, journalId: txn.matched_entity_id || null },
      null,
      txn.status === 'matched'
        ? `Bank transaction force-deleted — linked journal ${txn.matched_entity_id} was reversed first`
        : 'Bank transaction deleted'
    );

    res.json({ success: true, message: 'Transaction deleted' });

  } catch (error) {
    console.error('Error deleting bank transaction:', error);
    res.status(500).json({ error: 'Failed to delete transaction' });
  }
});

module.exports = router;

// Used by bank staging confirm: Sean posts the lines he is sure of right after import
module.exports.seanAutoAllocate = seanAutoAllocate;
module.exports.seanCompanySettings = seanCompanySettings;
module.exports.allocateBankTransaction = allocateBankTransaction;
