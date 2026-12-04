'use strict';

/**
 * Purchase-order VAT (2026-12-04, migration 213).
 * Prices on a PO are entered EXCL. VAT (stock is always valued excl. VAT; the VAT
 * itself is claimed through the supplier invoice in Leo). Each line has its own
 * rate (standard or 0 %); the server computes every amount — a VAT figure sent by
 * the screen is never trusted.
 *
 * Default rate for a line without one: the jurisdiction's standard rate when the
 * company is VAT-registered, otherwise 0 (a non-registered business cannot claim
 * VAT, so the price it enters is simply its cost).
 */

const { getDefaultTaxRate } = require('../../../shared/services/jurisdiction');

const r2 = v => Math.round((v + Number.EPSILON) * 100) / 100;

function defaultVatRate(company) {
  if (!company || company.is_vat_registered !== true) return 0;
  return getDefaultTaxRate(company.jurisdiction || 'ZA');
}

/**
 * @param {Array<{quantity, unit_cost, vat_rate?}>} lines
 * @param {number} defaultRate
 * @returns {{ lines: Array<{vat_rate:number, vat_amount:number, net:number}>, subtotal:number, vat:number, total:number }
 *          | { error: string }}
 */
function computePoTotals(lines, defaultRate) {
  const out = [];
  let subtotal = 0, vat = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let rate = defaultRate;
    if (l.vat_rate !== undefined && l.vat_rate !== null && l.vat_rate !== '') {
      rate = parseFloat(l.vat_rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) return { error: `Line ${i + 1}: VAT rate must be between 0 and 100` };
    }
    const net = r2((parseFloat(l.quantity) || 0) * (parseFloat(l.unit_cost) || 0));
    const lineVat = r2(net * rate / 100);
    out.push({ vat_rate: rate, vat_amount: lineVat, net });
    subtotal += net; vat += lineVat;
  }
  subtotal = r2(subtotal); vat = r2(vat);
  return { lines: out, subtotal, vat, total: r2(subtotal + vat) };
}

module.exports = { computePoTotals, defaultVatRate };
