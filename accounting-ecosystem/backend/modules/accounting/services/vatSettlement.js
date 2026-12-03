'use strict';

/**
 * ============================================================================
 * VAT settlements — payments to SARS and refunds from SARS
 * ============================================================================
 * 2026-12-03 (found on a live client): a VAT payment to SARS allocated on the
 * bank page to the VAT Output account was counted by the VAT201 as "less output
 * VAT", so the card showed output VAT minus the payment. Paying the VAT
 * clears the liability; it is not a supply and must never change the return.
 *
 * A journal is a SETTLEMENT when:
 *   - it has at least one line on the VAT Input or VAT Output account, AND
 *   - at least one line on a bank account's ledger account (bank_accounts), AND
 *   - every line is one of those two kinds — nothing else.
 *
 * Deliberately narrow: only bank against VAT. A VAT journal against debtors
 * (bad-debt relief), an expense or income still counts in the return.
 *
 * Shared by vatReportService (headline), vatDetailReportService (detail +
 * VAT201 fields), vatReturnsService (causes) and vatCategoryReportService, so
 * every VAT figure leaves settlements out the same way.
 * ============================================================================
 */

const db = require('../config/database');

/**
 * SQL predicate: TRUE when journal `j` is a settlement.
 * @param {string} inParam  placeholder of the VAT input account id, e.g. '$5'
 * @param {string} outParam placeholder of the VAT output account id
 * Needs alias `j` for journals (with j.id and j.company_id).
 */
function settlementSql(inParam, outParam) {
  return `(
    EXISTS (SELECT 1 FROM journal_lines vs1
              JOIN bank_accounts vb1 ON vb1.ledger_account_id = vs1.account_id AND vb1.company_id = j.company_id
             WHERE vs1.journal_id = j.id)
    AND EXISTS (SELECT 1 FROM journal_lines vs2
                 WHERE vs2.journal_id = j.id AND vs2.account_id IN (${inParam}, ${outParam}))
    AND NOT EXISTS (SELECT 1 FROM journal_lines vs3
                     WHERE vs3.journal_id = j.id
                       AND vs3.account_id NOT IN (${inParam}, ${outParam})
                       AND NOT EXISTS (SELECT 1 FROM bank_accounts vb3
                                        WHERE vb3.company_id = j.company_id
                                          AND vb3.ledger_account_id = vs3.account_id))
  )`;
}

/** Ledger account ids of the company's bank accounts (active or not). */
async function getBankLedgerIds(companyId) {
  const { rows } = await db.query(
    `SELECT DISTINCT ledger_account_id FROM bank_accounts
      WHERE company_id = $1 AND ledger_account_id IS NOT NULL`, [companyId]);
  return new Set(rows.map(r => Number(r.ledger_account_id)));
}

/**
 * Pure: is this journal (its lines) a settlement?
 * @param {Array<{account_id}>} lines
 * @param {{inputId, outputId}} vatIds
 * @param {Set<number>} bankIds
 */
function isSettlementJournal(lines, vatIds, bankIds) {
  let vat = false, bank = false;
  for (const l of lines || []) {
    const id = Number(l.account_id);
    if (id === Number(vatIds.inputId) || id === Number(vatIds.outputId)) vat = true;
    else if (bankIds.has(id)) bank = true;
    else return false;
  }
  return vat && bank;
}

module.exports = { settlementSql, getBankLedgerIds, isSettlementJournal };
