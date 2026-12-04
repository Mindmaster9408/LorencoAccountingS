/**
 * Purchase-order VAT (2026-12-04, migration 213): prices excl. VAT, rate per line,
 * the server computes every amount.
 */
const { computePoTotals, defaultVatRate } = require('../modules/inventory/services/poVat');

describe('default rate', () => {
  test('VAT-registered SA company → 15', () => expect(defaultVatRate({ is_vat_registered: true, jurisdiction: 'ZA' })).toBe(15));
  test('VAT-registered UK company → 20', () => expect(defaultVatRate({ is_vat_registered: true, jurisdiction: 'UK' })).toBe(20));
  test('not VAT-registered → 0', () => {
    expect(defaultVatRate({ is_vat_registered: false, jurisdiction: 'ZA' })).toBe(0);
    expect(defaultVatRate({ jurisdiction: 'ZA' })).toBe(0);
    expect(defaultVatRate(null)).toBe(0);
  });
});

describe('totals', () => {
  test('per-line rate, default when missing, zero-rated line', () => {
    const t = computePoTotals([
      { quantity: 10, unit_cost: 12.5 },               // default 15 %
      { quantity: 3, unit_cost: 100, vat_rate: 0 },    // zero-rated
    ], 15);
    expect(t.lines[0]).toEqual({ vat_rate: 15, vat_amount: 18.75, net: 125 });
    expect(t.lines[1]).toEqual({ vat_rate: 0, vat_amount: 0, net: 300 });
    expect(t).toMatchObject({ subtotal: 425, vat: 18.75, total: 443.75 });
  });
  test('VAT rounded per line to the cent', () => {
    const t = computePoTotals([{ quantity: 1, unit_cost: 0.33 }, { quantity: 1, unit_cost: 0.33 }], 15);
    expect(t.lines[0].vat_amount).toBe(0.05);
    expect(t.vat).toBe(0.1);
    expect(t.total).toBe(0.76);
  });
  test('an invalid rate is refused', () => {
    expect(computePoTotals([{ quantity: 1, unit_cost: 1, vat_rate: 150 }], 15).error).toMatch(/Line 1/);
    expect(computePoTotals([{ quantity: 1, unit_cost: 1, vat_rate: -1 }], 15).error).toBeTruthy();
    expect(computePoTotals([{ quantity: 1, unit_cost: 1, vat_rate: 'abc' }], 15).error).toBeTruthy();
  });
  test('not registered: no VAT at all', () => {
    expect(computePoTotals([{ quantity: 2, unit_cost: 50 }], 0)).toMatchObject({ subtotal: 100, vat: 0, total: 100 });
  });
});
