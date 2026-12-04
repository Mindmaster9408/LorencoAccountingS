'use strict';

/**
 * Checkout Charlie — when may a sale be voided? (2026-12-04, audit R3 + R2 guard)
 *
 * A void wipes a sale out as if it never happened. That is only honest while the
 * till session it belongs to is still open: once the session is closed or cashed
 * up, its figures have been counted and signed off, and changing them afterwards
 * makes the cash-up silently wrong. After that point the correct tool is a RETURN,
 * which is recorded in the current session.
 *
 * A sale that already has returns against it cannot be voided either: the returned
 * items' stock and money have already been reversed once, so a void would reverse
 * them a second time. Return the remaining items instead.
 *
 * Open orders (status 'on_order') live across sessions and are cancelled through
 * POST /:id/cancel-order, so the session rule does not apply to them.
 *
 * Pure function — no I/O — so it is unit-tested in tests/pos-void-rules.test.js.
 *
 * @param {object} p
 * @param {string} p.saleStatus      current sales.status
 * @param {string|null} p.sessionStatus till_sessions.status of the sale's session, null if the sale has none
 * @param {number} p.returnsCount    number of pos_returns rows against the sale
 * @returns {null | { code: string, error: string }} null = void allowed
 */
function voidBlockReason({ saleStatus, sessionStatus, returnsCount }) {
  if (saleStatus === 'voided') {
    return { code: 'ALREADY_VOIDED', error: 'Sale is already voided' };
  }
  if ((returnsCount || 0) > 0) {
    return {
      code: 'HAS_RETURNS',
      error: 'Items on this sale were already returned. Process a return for the remaining items instead of voiding.',
    };
  }
  if (saleStatus !== 'on_order' && sessionStatus && sessionStatus !== 'open') {
    return {
      code: 'SESSION_CLOSED',
      error: 'This sale belongs to a till session that is already closed or cashed up. Process a return in the current session instead of voiding.',
    };
  }
  return null;
}

module.exports = { voidBlockReason };
