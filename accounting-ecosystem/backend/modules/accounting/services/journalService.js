const { supabase } = require('../../../config/database');
const db = require('../config/database'); // direct pg Pool — used for atomic write transactions
const { derivePeriodForDate, isVatJournal, getVatAmountsFromLines } = require('./vatPeriodUtils');
const { getDefaultVatFrequency } = require('../../../shared/services/jurisdiction');

/**
 * Journal Service
 * Handles double-entry bookkeeping logic
 *
 * ATOMICITY NOTE (2026-04-17):
 * All multi-step write operations (create, update-draft, reverse) now run
 * inside a PostgreSQL BEGIN/COMMIT/ROLLBACK transaction via the direct pg Pool
 * (accounting/config/database.js).  The Supabase JS client is retained for
 * read queries and the fire-and-forget VAT assignment; it cannot provide true
 * multi-statement transactions.
 *
 * This guarantees:
 *   - A journal header can NEVER exist without its matching lines.
 *   - A failed line insert rolls back the header insert in the same operation.
 *   - updateDraftJournal line-replacement (delete + re-insert) is atomic.
 *   - reverseJournal (new header + new lines + mark-original) is atomic.
 */

// ── Shared helper: insert journal lines inside an already-open pg client ──────
// Called from createDraftJournal and reverseJournal to avoid duplication.
// The caller is responsible for BEGIN/COMMIT/ROLLBACK.
async function _insertLinesOnClient(client, journalId, lines) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    await client.query(
      `INSERT INTO journal_lines
         (journal_id, account_id, line_number, description, debit, credit, segment_value_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        journalId,
        line.accountId || line.account_id,   // support both camelCase (service) and snake_case (reversal copy)
        i + 1,
        line.description || null,
        line.debit  || 0,
        line.credit || 0,
        line.segmentValueId || line.segment_value_id || null,
        line.metadata != null ? line.metadata : null,
      ]
    );
  }
}

class JournalService {
  /**
   * Validate that a journal balances (debits = credits)
   */
  static validateBalance(lines) {
    const totalDebits  = lines.reduce((sum, line) => sum + parseFloat(line.debit  || 0), 0);
    const totalCredits = lines.reduce((sum, line) => sum + parseFloat(line.credit || 0), 0);

    const difference = Math.abs(totalDebits - totalCredits);

    // Allow for rounding errors (0.01)
    if (difference > 0.01) {
      return {
        valid: false,
        totalDebits,
        totalCredits,
        difference,
        message: `Journal out of balance: Debits (${totalDebits.toFixed(2)}) != Credits (${totalCredits.toFixed(2)})`
      };
    }

    return { valid: true, totalDebits, totalCredits, difference: 0 };
  }

  /**
   * Validate journal lines
   */
  /**
   * Verify that every account referenced in the lines is postable.
   * Parent/header accounts have is_postable = false and must never receive
   * journal entries directly.
   */
  static async _assertAccountsPostable(companyId, lines) {
    const accountIds = [...new Set(
      lines.map(l => parseInt(l.accountId || l.account_id)).filter(Boolean)
    )];
    if (!accountIds.length) return;

    const { data, error } = await supabase
      .from('accounts')
      .select('id, code, name, is_postable')
      .eq('company_id', companyId)
      .in('id', accountIds);

    if (error) throw new Error(`Account validation failed: ${error.message}`);

    const found = data || [];
    const foundIds = new Set(found.map(a => a.id));
    const missing = accountIds.filter(id => !foundIds.has(id));
    if (missing.length > 0) {
      throw new Error(
        `The following account ID(s) do not exist in this company's chart of accounts: ${missing.join(', ')}`
      );
    }

    const nonPostable = found.filter(a => a.is_postable === false);
    if (nonPostable.length > 0) {
      const list = nonPostable.map(a => `${a.code} (${a.name})`).join(', ');
      throw new Error(
        `The following account(s) are parent accounts and cannot be used for direct postings. ` +
        `Select a sub-account instead: ${list}`
      );
    }
  }

  static validateLines(lines) {
    if (!lines || lines.length === 0) {
      return { valid: false, message: 'Journal must have at least one line' };
    }

    if (lines.length < 2) {
      return { valid: false, message: 'Journal must have at least two lines (double-entry)' };
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (!line.accountId) {
        return { valid: false, message: `Line ${i + 1}: Account is required` };
      }

      const debit  = parseFloat(line.debit  || 0);
      const credit = parseFloat(line.credit || 0);

      if (debit < 0 || credit < 0) {
        return { valid: false, message: `Line ${i + 1}: Debit and credit must be non-negative` };
      }

      if (debit > 0 && credit > 0) {
        return { valid: false, message: `Line ${i + 1}: Cannot have both debit and credit` };
      }

      if (debit === 0 && credit === 0) {
        return { valid: false, message: `Line ${i + 1}: Must have either debit or credit` };
      }
    }

    return { valid: true };
  }

  /**
   * Check if a journal's VAT period is locked.
   * Used by routes that need to block VAT-affecting edits.
   *
   * @param {number|null} journalId
   * @returns {{ locked: boolean, periodKey: string|null }}
   */
  static async isVatPeriodLocked(journalId) {
    if (!journalId) return { locked: false, periodKey: null };

    const { data: journal } = await supabase
      .from('journals')
      .select('vat_period_id')
      .eq('id', journalId)
      .maybeSingle();

    if (!journal || !journal.vat_period_id) return { locked: false, periodKey: null };

    const { data: period } = await supabase
      .from('vat_periods')
      .select('id, period_key, status')
      .eq('id', journal.vat_period_id)
      .maybeSingle();

    if (!period) return { locked: false, periodKey: null };

    const locked = (period.status || '').toUpperCase() === 'LOCKED';
    return { locked, periodKey: period.period_key };
  }

  /**
   * Check if period is locked (accounting_periods — existing general lock)
   */
  static async isPeriodLocked(companyId, date) {
    const { data, error } = await supabase
      .from('accounting_periods')
      .select('id')
      .eq('company_id', companyId)
      .lte('from_date', date)
      .gte('to_date', date)
      .eq('is_locked', true)
      .limit(1);

    // FAIL CLOSED (audit K3, 2026-12-01): if the lock state cannot be read, nobody may
    // write. Before, a DB error returned "not locked" and a closed period could be posted to.
    if (error) {
      throw new Error(`Could not check whether ${date} is in a locked accounting period — nothing was saved. Try again. (${error.message})`);
    }

    return Array.isArray(data) && data.length > 0;
  }

  /**
   * Create a draft journal — ATOMIC
   *
   * Uses a direct pg transaction to guarantee that either BOTH the journal
   * header and all its lines are written, or NEITHER is.  A crash or DB error
   * after the header insert but before the lines insert will be fully rolled
   * back — no orphaned journal headers can reach the database.
   */
  static async createDraftJournal({ companyId, date, reference, description, sourceType, createdByUserId, lines, metadata }) {
    // ── Validation (read-only — runs before the transaction) ──────────────────
    const lineValidation = this.validateLines(lines);
    if (!lineValidation.valid) throw new Error(lineValidation.message);

    const balanceValidation = this.validateBalance(lines);
    if (!balanceValidation.valid) throw new Error(balanceValidation.message);

    const isLocked = await this.isPeriodLocked(companyId, date);
    if (isLocked) throw new Error('Cannot create journal in a locked period');

    // ── Postability check — block parent/header accounts ──────────────────────
    await this._assertAccountsPostable(companyId, lines);

    // ── Atomic write: header + lines inside one pg transaction ────────────────
    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      const headerResult = await client.query(
        `INSERT INTO journals
           (company_id, date, reference, description, status, source_type, created_by_user_id, metadata)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7)
         RETURNING *`,
        [
          companyId,
          date,
          reference || null,
          description,
          sourceType || 'manual',
          createdByUserId || null,
          metadata != null ? metadata : null,
        ]
      );

      const journal = headerResult.rows[0];

      // _insertLinesOnClient inserts every line; any failure throws and is caught below
      await _insertLinesOnClient(client, journal.id, lines);

      await client.query('COMMIT');
      return journal;

    } catch (err) {
      await client.query('ROLLBACK');
      // Re-throw with enough context for the caller to surface a meaningful error
      throw new Error(`Journal creation rolled back: ${err.message}`);
    } finally {
      client.release();
    }
  }

  /**
   * Update a draft journal's header and lines — ATOMIC
   *
   * The replace-lines operation (delete existing + insert new) runs in a single
   * pg transaction.  If the insert fails the delete is rolled back, so the
   * journal always retains a complete, consistent set of lines.
   * Only draft journals may be edited.
   */
  static async updateDraftJournal(journalId, companyId, { date, reference, description, lines, updatedByUserId }) { // eslint-disable-line no-unused-vars
    // ── Read + guard (supabase client — outside the transaction) ─────────────
    const { data: journal, error: fetchErr } = await supabase
      .from('journals')
      .select('*')
      .eq('id', journalId)
      .eq('company_id', companyId)
      .single();

    if (fetchErr || !journal) throw new Error('Journal not found');

    if (journal.status !== 'draft') {
      throw new Error(`Cannot edit a journal with status: ${journal.status}. Only draft journals may be edited.`);
    }

    const lineValidation = this.validateLines(lines);
    if (!lineValidation.valid) throw new Error(lineValidation.message);

    const balanceValidation = this.validateBalance(lines);
    if (!balanceValidation.valid) throw new Error(balanceValidation.message);

    const isLocked = await this.isPeriodLocked(companyId, date);
    if (isLocked) throw new Error('Cannot move journal into a locked period');

    await this._assertAccountsPostable(companyId, lines);

    // ── Atomic write: header update + lines delete + lines re-insert ──────────
    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      // Update header — include company_id in the WHERE clause for tenant safety
      await client.query(
        `UPDATE journals
            SET date=$1, reference=$2, description=$3, updated_at=NOW()
          WHERE id=$4 AND company_id=$5`,
        [date, reference || null, description, journalId, companyId]
      );

      // Delete all existing lines
      await client.query('DELETE FROM journal_lines WHERE journal_id=$1', [journalId]);

      // Re-insert all lines
      await _insertLinesOnClient(client, journalId, lines);

      await client.query('COMMIT');

    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`Journal update rolled back: ${err.message}`);
    } finally {
      client.release();
    }

    // Return the merged object (route calls getJournalWithLines for the full record)
    return { ...journal, date, reference: reference || null, description };
  }

  /**
   * Post a journal (make it permanent in the ledger)
   *
   * VAT ASSIGNMENT — C4 FIX (2026-04-17):
   * VAT period is now resolved BEFORE the status update. If VAT resolution
   * fails for any reason the journal remains draft and the caller receives a
   * clear error. Once resolution succeeds, status + all VAT fields are written
   * in a SINGLE UPDATE — one SQL statement, no timing window between posting
   * and VAT assignment.
   *
   * Non-VAT journals (no VAT account lines, or company not VAT registered)
   * continue to post without any VAT assignment — that is intentional and
   * correct.
   */
  static async postJournal(journalId, companyId, postedByUserId) {
    // Get journal
    const { data: journal, error: fetchErr } = await supabase
      .from('journals')
      .select('*')
      .eq('id', journalId)
      .eq('company_id', companyId)
      .single();

    if (fetchErr || !journal) throw new Error('Journal not found');

    if (journal.status !== 'draft') {
      throw new Error(`Cannot post journal with status: ${journal.status}`);
    }

    // Check period lock
    const isLocked = await this.isPeriodLocked(companyId, journal.date);
    if (isLocked) throw new Error('Cannot post journal in a locked period');

    // Fetch journal lines — no FK join to avoid PostgREST schema cache dependency.
    // Account details are fetched separately and merged below.
    const { data: rawLines, error: linesErr } = await supabase
      .from('journal_lines')
      .select('*')
      .eq('journal_id', journalId)
      .order('line_number');

    if (linesErr) throw new Error(`Failed to read journal lines: ${linesErr.message}`);
    if (!rawLines || rawLines.length === 0) throw new Error('Journal has no lines');

    // Fetch account details for VAT detection (code, name, reporting_group).
    // Separate query removes dependency on the PostgREST FK schema cache for
    // journal_lines → accounts. The FK join syntax `accounts!account_id` fails
    // when the relationship is absent from PostgREST's schema cache.
    const uniqueAccountIds = [...new Set(rawLines.map(l => l.account_id).filter(Boolean))];
    const accountMap = {};
    if (uniqueAccountIds.length > 0) {
      const { data: acctRows } = await supabase
        .from('accounts')
        .select('id, code, name, reporting_group')
        .in('id', uniqueAccountIds);
      (acctRows || []).forEach(a => { accountMap[a.id] = a; });
      // Account fetch errors are silently tolerated — isVatJournal returns false
      // for any line missing account data, which is correct (non-VAT path).
    }

    // Merge account data into lines to match the shape expected by VAT utilities.
    const lines = rawLines.map(l => ({ ...l, accounts: accountMap[l.account_id] || null }));

    // Validate balance (account detail fields are ignored by validateBalance)
    const balanceValidation = this.validateBalance(lines || []);
    if (!balanceValidation.valid) throw new Error(balanceValidation.message);

    // ── VAT period resolution — synchronous, fail-safe ───────────────────────
    // Runs BEFORE any status change. If this throws, the journal stays draft.
    // Returns null for non-VAT journals; returns { vatPeriodId, isOutOfPeriod,
    // originalDate } for VAT-relevant journals.
    const vatAssignment = await this._resolveVatPeriodForPost(
      companyId, journal.date, lines || []
    );

    // ── Single UPDATE: post status + VAT fields in one statement ─────────────
    // No timing window — VAT assignment cannot be missing from a posted journal.
    const updatePayload = {
      status:           'posted',
      posted_at:        new Date().toISOString(),
      posted_by_user_id: postedByUserId,
    };

    if (vatAssignment !== null) {
      updatePayload.vat_period_id               = vatAssignment.vatPeriodId;
      updatePayload.is_out_of_period            = vatAssignment.isOutOfPeriod;
      updatePayload.out_of_period_original_date = vatAssignment.originalDate;
    }

    const { error: updateErr } = await supabase
      .from('journals')
      .update(updatePayload)
      .eq('id', journalId)
      .eq('company_id', companyId);  // defense-in-depth: confirm tenant scope on write

    if (updateErr) throw new Error(updateErr.message);

    return { ...journal, ...updatePayload };
  }

  /**
   * Resolve the VAT period for a journal that is about to be posted.
   *
   * Called synchronously inside postJournal BEFORE the status update.
   * Throws on any failure — the caller must not catch and ignore.
   *
   * Returns null  → journal has no VAT lines, or company is not VAT-registered.
   *                  Posting proceeds without any vat_period_id.
   * Returns object → { vatPeriodId, isOutOfPeriod, originalDate }
   *                  These fields are included in the posting UPDATE.
   *
   * Out-of-period logic (unchanged from original assignVatPeriod):
   *   If the derived period is LOCKED, the journal is routed to the current
   *   open period with is_out_of_period=true and OOP counters incremented.
   *
   * @param {string|number} companyId
   * @param {string}        journalDate   YYYY-MM-DD
   * @param {Array}         lines         Journal lines WITH accounts join (from postJournal query)
   * @returns {Promise<null | { vatPeriodId, isOutOfPeriod: boolean, originalDate: string|null }>}
   */
  static async _resolveVatPeriodForPost(companyId, journalDate, lines) {
    // Flatten account join for the utility functions
    const flatLines = lines.map(l => ({
      ...l,
      account_code:            l.accounts?.code,
      account_reporting_group: l.accounts?.reporting_group,
    }));

    if (!isVatJournal(flatLines)) return null; // No VAT account lines — not VAT-relevant

    // Load company VAT settings — error out explicitly rather than defaulting silently
    const { data: company, error: companyErr } = await supabase
      .from('companies')
      .select('vat_period, vat_cycle_type, is_vat_registered, jurisdiction')
      .eq('id', companyId)
      .single();

    if (companyErr) {
      throw new Error(`VAT period assignment failed: could not load company settings (${companyErr.message})`);
    }
    if (!company) {
      throw new Error('VAT period assignment failed: company record not found');
    }
    if (!company.is_vat_registered) return null; // Not VAT-registered — skip

    // 2026-09-13 UK rollout: fallback was always 'bi-monthly' (SA's
    // convention) regardless of the company's actual jurisdiction — a UK
    // company that had never explicitly set vat_period would silently get
    // South Africa's filing cycle instead of UK's quarterly default.
    const filingFrequency = company.vat_period    || getDefaultVatFrequency(company.jurisdiction);
    const vatCycleType    = company.vat_cycle_type || 'even';

    // Derive the correct period using the existing pure-function utilities (unchanged)
    const derivedPeriod = derivePeriodForDate(journalDate, filingFrequency, vatCycleType);

    // Find or create the vat_period row
    const vatPeriod = await this._findOrCreateVatPeriod(
      companyId, derivedPeriod, filingFrequency, vatCycleType
    );

    let vatPeriodId  = vatPeriod.id;
    let isOutOfPeriod = false;
    let originalDate  = null;

    if ((vatPeriod.status || '').toUpperCase() === 'LOCKED') {
      // Out-of-period: derived period is locked — route to current open period
      isOutOfPeriod = true;
      originalDate  = journalDate;

      const today          = new Date().toISOString().split('T')[0];
      const currentDerived = derivePeriodForDate(today, filingFrequency, vatCycleType);
      const currentPeriod  = await this._findOrCreateVatPeriod(
        companyId, currentDerived, filingFrequency, vatCycleType
      );
      vatPeriodId = currentPeriod.id;

      // Increment OOP counters on the current (target) period
      const { inputVat, outputVat } = getVatAmountsFromLines(flatLines);
      const { error: oopErr } = await supabase
        .from('vat_periods')
        .update({
          out_of_period_count:        (currentPeriod.out_of_period_count        || 0) + 1,
          out_of_period_total_input:  parseFloat(currentPeriod.out_of_period_total_input  || 0) + inputVat,
          out_of_period_total_output: parseFloat(currentPeriod.out_of_period_total_output || 0) + outputVat,
          updated_at: new Date().toISOString(),
        })
        .eq('id', vatPeriodId);

      if (oopErr) {
        throw new Error(`VAT period assignment failed: could not update out-of-period counters (${oopErr.message})`);
      }
    }

    return { vatPeriodId, isOutOfPeriod, originalDate };
  }

  /**
   * Assign the correct VAT period to an already-posted journal.
   *
   * NOTE: Under the normal post flow this is no longer called — postJournal
   * uses _resolveVatPeriodForPost directly so that VAT assignment happens
   * before the status update.
   *
   * This method is retained for manual re-assignment use cases (e.g. fixing
   * journals that were posted before the C4 fix was deployed, or admin
   * correction tooling).  Do not call it fire-and-forget.
   *
   * Rules: same as _resolveVatPeriodForPost — see that method for details.
   */
  static async assignVatPeriod(journalId, companyId, journalDate) {
    // Fetch lines with account detail (same enriched query as postJournal uses)
    const { data: lines, error: linesErr } = await supabase
      .from('journal_lines')
      .select('*, accounts!account_id(code, name, reporting_group)')
      .eq('journal_id', journalId);

    if (linesErr) throw new Error(linesErr.message);
    if (!lines || lines.length === 0) return; // No lines — nothing to assign

    // Delegate to the canonical resolution logic
    const result = await this._resolveVatPeriodForPost(companyId, journalDate, lines);
    if (result === null) return; // Not VAT-relevant

    // Write assignment back to the journal
    const { error: updateErr } = await supabase
      .from('journals')
      .update({
        vat_period_id:               result.vatPeriodId,
        is_out_of_period:            result.isOutOfPeriod,
        out_of_period_original_date: result.originalDate,
      })
      .eq('id', journalId);

    if (updateErr) throw new Error(updateErr.message);
  }

  /** Find an existing vat_period by key; create if missing (status = 'open'). */
  static async _findOrCreateVatPeriod(companyId, { periodKey, fromDate, toDate }, filingFrequency, vatCycleType) {
    const { data: existing } = await supabase
      .from('vat_periods')
      .select('*')
      .eq('company_id', companyId)
      .eq('period_key', periodKey)
      .single();

    if (existing) return existing;

    const { data: created, error } = await supabase
      .from('vat_periods')
      .insert({
        company_id:       companyId,
        period_key:       periodKey,
        from_date:        fromDate,
        to_date:          toDate,
        filing_frequency: filingFrequency,
        vat_cycle_type:   vatCycleType,
        status:           'open',
        out_of_period_count:        0,
        out_of_period_total_input:  0,
        out_of_period_total_output: 0,
      })
      .select()
      .single();

    if (error) throw new Error(`_findOrCreateVatPeriod: ${error.message}`);
    return created;
  }

  /**
   * Decide where a reversal lands (audit R1, 2026-11-27).
   *
   *   'original' → reversal gets the original's date (and VAT period): an undo
   *                that cancels inside the same, still-open month / VAT return.
   *   'today'    → reversal is dated today, in the current open period: used once
   *                the original's period is closed for VAT or for the year.
   *
   * 'today' when ANY of these holds:
   *   - the original's VAT period is LOCKED, or a filed VAT return exists for it
   *   - the original carries VAT lines but no vat_period_id (posted before VAT
   *     periods existed) — we cannot prove its period is still open
   *   - a year-end close journal exists on/after the original's date
   * The original's own ACCOUNTING period is never locked here — reverseJournal
   * refuses that case before calling this.
   *
   * Errors reading any of this throw: the reversal must not guess (fail closed).
   *
   * @returns {Promise<{ date: string, mode: 'original'|'today', reason: string }>}
   */
  static async _chooseReversalPlacement(companyId, originalJournal, originalLines) {
    const today = new Date().toISOString().split('T')[0];
    const originalDate = String(originalJournal.date).slice(0, 10);
    const toToday = (reason) => ({ date: today, mode: 'today', reason });

    if (originalDate >= today) return { date: originalDate, mode: 'original', reason: 'original_dated_today_or_later' };

    // Year-end already closed over this date → the closed year must not change.
    // 2026-12-02 (migration 204): read the LIVE close records — a re-opened year
    // keeps its (reversed) closing journal, but is open again.
    const { rows: yeRows } = await db.query(
      `SELECT 1 FROM year_end_close_records
        WHERE company_id = $1 AND status = 'closed' AND to_date >= $2
        LIMIT 1`,
      [companyId, originalDate]
    );
    if (yeRows.length) return toToday('year_end_closed');

    if (originalJournal.vat_period_id) {
      const { rows: vpRows } = await db.query(
        `SELECT p.status,
                EXISTS (SELECT 1 FROM vat_returns r
                         WHERE r.company_id = p.company_id AND r.vat_period_id = p.id
                           AND r.status = 'filed') AS filed
           FROM vat_periods p
          WHERE p.id = $1 AND p.company_id = $2`,
        [originalJournal.vat_period_id, companyId]
      );
      const vp = vpRows[0];
      if (!vp) return toToday('vat_period_missing');
      if (String(vp.status || '').toUpperCase() === 'LOCKED') return toToday('vat_period_locked');
      if (vp.filed) return toToday('vat_return_filed');
      return { date: originalDate, mode: 'original', reason: 'periods_open' };
    }

    // No VAT period on the original: only safe to copy its date if it has no VAT lines.
    const flat = originalLines.map(l => ({
      ...l, account_code: l.accounts?.code, account_reporting_group: l.accounts?.reporting_group,
    }));
    if (isVatJournal(flat)) return toToday('vat_lines_without_vat_period');
    return { date: originalDate, mode: 'original', reason: 'periods_open' };
  }

  /**
   * Reverse a posted journal — ATOMIC + VAT-SAFE
   *
   * VAT ASSIGNMENT — P3 FIX (2026-04-17):
   * Reversal journals now receive the same VAT period assignment as normal
   * posted journals.  VAT resolution runs BEFORE the pg transaction opens.
   * If VAT resolution fails, no reversal is created — the operation fails
   * cleanly, the original journal remains posted.
   *
   * The atomic pg transaction (C1) is preserved in full:
   *   • INSERT reversal header  (now includes vat_period_id when VAT-relevant)
   *   • INSERT reversed lines
   *   • UPDATE original journal status='reversed'
   * All three writes commit together or not at all.
   *
   * VAT fields are baked into the header INSERT itself — there is no separate
   * UPDATE step, so the reversal journal cannot be committed without a valid
   * vat_period_id when one is required.
   */
  static async reverseJournal(originalJournalId, companyId, reversedByUserId, reason) {
    // 2026-12-08: callers that passed no reason produced "Reason: undefined" in the GL.
    // Every caller now passes one; this default only guards future callers.
    if (reason === undefined || reason === null || String(reason).trim() === '') reason = 'no reason given';
    // ── Read + guard (supabase client — outside the transaction) ─────────────
    const { data: originalJournal, error: fetchErr } = await supabase
      .from('journals')
      .select('*')
      .eq('id', originalJournalId)
      .eq('company_id', companyId)
      .single();

    if (fetchErr || !originalJournal) throw new Error('Journal not found');

    if (originalJournal.status !== 'posted') {
      throw new Error('Can only reverse posted journals');
    }

    if (originalJournal.reversed_by_journal_id) {
      throw new Error('Journal has already been reversed');
    }
    // A year-end closing journal is undone only by re-opening the year (Year-End
    // Close screen, POST /year-end/records/:id/reopen): that also unlocks the year
    // and keeps the close record right. A loose reversal would leave both wrong.
    if (originalJournal.source_type === 'year_end_close') {
      throw new Error('A year-end closing journal cannot be reversed on its own — re-open the year on the Year-End Close screen instead.');
    }

    // Guard: if the ORIGINAL journal falls in a locked accounting period, block the reversal.
    //
    // Why: reverseJournal marks the original journal status='reversed'. Reports filter
    // by status='posted', so a reversed original disappears from locked-period reports —
    // silently mutating historical books.  The caller must unlock the period first, or
    // post a manual correcting entry in the current period instead.
    const isOriginalPeriodLocked = await this.isPeriodLocked(companyId, originalJournal.date);
    if (isOriginalPeriodLocked) {
      throw new Error(
        `Cannot reverse journal ${originalJournalId} — it falls in a locked accounting period ` +
        `(journal date: ${originalJournal.date}). Unlock the period first, or post a manual ` +
        `correcting entry in the current open period.`
      );
    }

    // Get original journal lines WITH account detail — needed for VAT detection.
    // We fetch with the accounts join here so _resolveVatPeriodForPost can
    // detect VAT accounts without an additional DB round-trip.
    const { data: originalLines, error: linesErr } = await supabase
      .from('journal_lines')
      .select('*, accounts!account_id(code, name, reporting_group)')
      .eq('journal_id', originalJournalId)
      .order('line_number');

    if (linesErr) throw new Error(linesErr.message);

    // ── Reversal date + VAT period (2026-11-27, audit R1) ────────────────────
    // While the original's month and VAT period are still open, the reversal is
    // an "undo": it takes the ORIGINAL's date and VAT period, so both cancel out
    // inside the same month and the same VAT return. Only once that period is
    // closed (VAT period LOCKED, VAT return filed, year-end closed) does the
    // reversal go to today, in the current open period — the SARS treatment.
    // Before this, every reversal took today's date: undoing an October bank
    // allocation in November moved R23k of Turkstra's input VAT into November.
    const placement = await this._chooseReversalPlacement(companyId, originalJournal, originalLines || []);
    const reversalDate = placement.date;

    const isLocked = await this.isPeriodLocked(companyId, reversalDate);
    if (isLocked) throw new Error('Cannot create reversal journal in a locked period');

    // VAT period: 'original' mode copies the original's assignment; 'today' mode
    // resolves today's period with the canonical helper (same as postJournal).
    // Resolution runs BEFORE the transaction opens — if it throws, no reversal.
    const vatAssignment = placement.mode === 'original'
      ? (originalJournal.vat_period_id
          ? { vatPeriodId:   originalJournal.vat_period_id,
              isOutOfPeriod: !!originalJournal.is_out_of_period,
              originalDate:  originalJournal.out_of_period_original_date || null }
          : null)
      : await this._resolveVatPeriodForPost(companyId, reversalDate, originalLines || []);

    // ── Atomic write: reversal header + reversal lines + mark original ────────
    // VAT fields are included directly in the header INSERT — they are part of
    // the same atomic commit. The reversal journal cannot be posted without
    // its vat_period_id when VAT assignment is required.
    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      // Insert reversal journal header — VAT fields baked in
      const reversalResult = await client.query(
        `INSERT INTO journals
           (company_id, date, reference, description, status, source_type,
            created_by_user_id, posted_by_user_id, posted_at,
            reversal_of_journal_id, metadata,
            vat_period_id, is_out_of_period, out_of_period_original_date)
         VALUES ($1, $2, $3, $4, 'posted', $5, $6, $6, NOW(), $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          companyId,
          reversalDate,
          `REV-${originalJournal.reference || originalJournal.id}`,
          `Reversal of: ${originalJournal.description}. Reason: ${reason}`,
          originalJournal.source_type,
          reversedByUserId,
          originalJournalId,
          { reversalReason: reason, reversalPlacement: placement.mode, reversalPlacementReason: placement.reason },
          vatAssignment?.vatPeriodId              ?? null,
          vatAssignment?.isOutOfPeriod            ?? false,
          vatAssignment?.originalDate             ?? null,
        ]
      );
      const reversalJournal = reversalResult.rows[0];

      // Insert reversed lines — debit/credit swapped
      const reversedLines = (originalLines || []).map(l => ({
        accountId:      l.account_id,
        description:    `Reversal: ${l.description || ''}`,
        debit:          l.credit,   // swap
        credit:         l.debit,    // swap
        segmentValueId: l.segment_value_id || null,
        metadata:       null,
      }));

      await _insertLinesOnClient(client, reversalJournal.id, reversedLines);

      // An out-of-period original was counted on its target VAT period's OOP
      // counters; a reversal copied into that same period nets them back.
      if (placement.mode === 'original' && vatAssignment && vatAssignment.isOutOfPeriod) {
        const { inputVat, outputVat } = getVatAmountsFromLines(reversedLines.map(l => {
          const orig = (originalLines || []).find(o => o.account_id === l.accountId) || {};
          return { debit: l.debit, credit: l.credit,
                   account_code: orig.accounts?.code, account_reporting_group: orig.accounts?.reporting_group };
        }));
        await client.query(
          `UPDATE vat_periods
              SET out_of_period_count        = COALESCE(out_of_period_count, 0) + 1,
                  out_of_period_total_input  = COALESCE(out_of_period_total_input, 0)  + $1,
                  out_of_period_total_output = COALESCE(out_of_period_total_output, 0) + $2,
                  updated_at = NOW()
            WHERE id = $3 AND company_id = $4`,
          [inputVat, outputVat, vatAssignment.vatPeriodId, companyId]
        );
      }

      // Mark original journal as reversed — conditional UPDATE prevents concurrent
      // double-reversal. The predicate (status='posted' AND reversed_by_journal_id IS NULL)
      // ensures only the first concurrent transaction wins; if rowCount=0 a second
      // concurrent reversal already committed, so we roll back ours and throw.
      // The database-level unique index on reversal_of_journal_id (migration 065)
      // provides a second independent guard at the INSERT step above.
      const markResult = await client.query(
        `UPDATE journals
            SET status='reversed', reversed_by_journal_id=$1
          WHERE id=$2 AND company_id=$3
            AND status='posted'
            AND reversed_by_journal_id IS NULL`,
        [reversalJournal.id, originalJournalId, companyId]
      );
      if (markResult.rowCount === 0) {
        throw new Error('Journal has already been reversed — concurrent reversal detected');
      }

      await client.query('COMMIT');
      return reversalJournal;

    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`Journal reversal rolled back: ${err.message}`);
    } finally {
      client.release();
    }
  }

  /**
   * Get journal with lines
   */
  static async getJournalWithLines(journalId, companyId) {
    const { data: journal } = await supabase
      .from('journals')
      .select('*')
      .eq('id', journalId)
      .eq('company_id', companyId)
      .single();

    if (!journal) return null;

    // NOTE: journal_lines.segment_value_id has no FK to coa_segment_values, so a
    // PostgREST embed of coa_segment_values errors and (previously swallowed)
    // returned ZERO lines for every journal. Segment names are looked up separately.
    const { data: lines, error: linesError } = await supabase
      .from('journal_lines')
      .select('*, accounts!account_id(code, name, type)')
      .eq('journal_id', journalId)
      .order('line_number');
    if (linesError) throw new Error(`Failed to load journal lines: ${linesError.message}`);

    const segmentIds = [...new Set((lines || []).map(l => l.segment_value_id).filter(v => v != null))];
    const segmentNames = new Map();
    if (segmentIds.length) {
      const { data: segs, error: segError } = await supabase
        .from('coa_segment_values')
        .select('id, name')
        .in('id', segmentIds);
      // Segment names are display-only: never fail the whole journal over them
      if (!segError) (segs || []).forEach(s => segmentNames.set(s.id, s.name));
    }

    // Flatten nested objects to match expected shape
    journal.lines = (lines || []).map(l => ({
      ...l,
      account_code:       l.accounts?.code,
      account_name:       l.accounts?.name,
      account_type:       l.accounts?.type,
      segment_value_name: l.segment_value_id != null ? (segmentNames.get(l.segment_value_id) ?? null) : null
    }));

    return journal;
  }
}

module.exports = JournalService;
