/**
 * ============================================================================
 * Supplier Statements
 * ============================================================================
 * Mounted at /api/accounting/supplier-statements
 *
 * Mirrors customer-statements.js — an itemized, per-supplier transaction
 * history over a date range: opening balance, every invoice/payment
 * movement in the period, running balance, closing balance due. Powers the
 * "click a supplier's outstanding amount → see their transaction history"
 * drill-down from Aged Creditors and Purchase Analysis.
 * ============================================================================
 */
const express = require('express');
const router  = express.Router();
const { supabase } = require('../../../config/database');
const { buildPartyStatement } = require('../services/partyStatement');
const { authenticate, hasPermission } = require('../middleware/auth');

/**
 * Builds { supplier, openingBalance, movements, closingBalance } over
 * [periodStart, periodEnd]. The arithmetic lives in services/partyStatement.js
 * (shared by customer + supplier statements; audit R8 2026-11-30: voided supplier invoices no longer count).
 */
async function buildStatement(companyId, supplierId, periodStart, periodEnd) {
  const result = await buildPartyStatement('supplier', companyId, supplierId, periodStart, periodEnd);
  if (!result) return null;
  const { party, ...rest } = result;
  return { supplier: party, ...rest };
}

router.get('/:supplierId/statement', authenticate, hasPermission('ap.invoice.view'), async (req, res) => {
  if (!supabase) return res.status(503).json({ error: 'Database not available' });
  const companyId  = req.companyId;
  const supplierId = parseInt(req.params.supplierId);
  const periodStart = req.query.periodStart;
  const periodEnd   = req.query.periodEnd || new Date().toISOString().slice(0, 10);

  if (!periodStart) return res.status(400).json({ error: 'periodStart is required (YYYY-MM-DD)' });

  try {
    const statement = await buildStatement(companyId, supplierId, periodStart, periodEnd);
    if (!statement) return res.status(404).json({ error: 'Supplier not found' });
    res.json({ periodStart, periodEnd, ...statement });
  } catch (err) {
    console.error('GET /supplier-statements/:supplierId/statement error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
