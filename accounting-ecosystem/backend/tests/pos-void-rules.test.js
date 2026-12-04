/**
 * Checkout Charlie void rules (2026-12-04, audit R2 guard + R3).
 * DB path: scripts/e2e/pos_void_e2e.js (company 51).
 */
const { voidBlockReason } = require('../modules/pos/services/voidRules');

describe('voidBlockReason', () => {
  test('completed sale in an open session may be voided', () => {
    expect(voidBlockReason({ saleStatus: 'completed', sessionStatus: 'open', returnsCount: 0 })).toBeNull();
  });
  test('closed / cashed-up / force-closed session refuses the void (do a return instead)', () => {
    for (const s of ['closed', 'cashed_up', 'force_closed']) {
      const r = voidBlockReason({ saleStatus: 'completed', sessionStatus: s, returnsCount: 0 });
      expect(r.code).toBe('SESSION_CLOSED');
      expect(r.error).toMatch(/return/i);
    }
  });
  test('a sale with returns cannot be voided — stock would be put back twice', () => {
    expect(voidBlockReason({ saleStatus: 'completed', sessionStatus: 'open', returnsCount: 1 }).code).toBe('HAS_RETURNS');
  });
  test('already voided', () => {
    expect(voidBlockReason({ saleStatus: 'voided', sessionStatus: 'open', returnsCount: 0 }).code).toBe('ALREADY_VOIDED');
  });
  test('open orders live across sessions — session rule does not apply', () => {
    expect(voidBlockReason({ saleStatus: 'on_order', sessionStatus: 'cashed_up', returnsCount: 0 })).toBeNull();
  });
  test('sale without a session (legacy rows) is not blocked by the session rule', () => {
    expect(voidBlockReason({ saleStatus: 'completed', sessionStatus: null, returnsCount: 0 })).toBeNull();
    expect(voidBlockReason({ saleStatus: 'completed', sessionStatus: null })).toBeNull();
  });
});
