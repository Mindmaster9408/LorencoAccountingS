'use strict';

/**
 * ============================================================================
 * Dividends Tax — pure calculation rules (South Africa)
 * ============================================================================
 * Used by modules/practice/dividends.js (Firmflow dividend cycle, migration 207).
 * No database access — every function here is pure and unit-tested.
 *
 * Rules implemented:
 *   - Standard rate by PAYMENT date: 15% from 1 Apr 2012, 20% from 22 Feb 2017.
 *     Dividends paid before 1 Apr 2012 fell under STC (a company tax) — refused.
 *   - Default treatment per shareholder type:
 *       individual → taxable at the standard rate
 *       trust      → taxable at the standard rate
 *       company    → exempt (SA resident company, s64F(1)(a)) — needs the
 *                    shareholder's written declaration
 *       other      → taxable (the practice decides: exempt / reduced with a reason)
 *   - 'reduced' = a double-tax-agreement rate below the standard rate, reason required.
 *   - Due date for the DTR01 return AND the payment: the last day of the month
 *     following the month in which the dividend is paid.
 *   - The total is split by percentage; amounts are rounded to cents and any
 *     rounding difference goes to the largest line so the lines add up exactly.
 * ============================================================================
 */

const RATE_HISTORY = [
  { from: '2017-02-22', rate: 20 },
  { from: '2012-04-01', rate: 15 },
];
const SHAREHOLDER_TYPES = ['individual', 'company', 'trust', 'other'];
const TREATMENTS = ['taxable', 'exempt', 'reduced'];
const COMPANY_EXEMPTION = 'SA resident company (s64F(1)(a)) — declaration required';

const r2 = v => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

/** Standard Dividends Tax rate (%) for a payment date. */
function standardRate(paymentDate) {
  if (!isDate(paymentDate)) throw badRequest('Payment date must be YYYY-MM-DD');
  for (const r of RATE_HISTORY) if (paymentDate >= r.from) return r.rate;
  throw badRequest('Dividends paid before 1 April 2012 fall under STC, not Dividends Tax');
}

/** Last day of the month after the payment month (YYYY-MM-DD). */
function dueDate(paymentDate) {
  if (!isDate(paymentDate)) throw badRequest('Payment date must be YYYY-MM-DD');
  const [y, m] = paymentDate.split('-').map(Number);          // m = 1..12
  const last = new Date(Date.UTC(y, m + 1, 0));               // day 0 of month m+2 = last day of m+1
  return last.toISOString().slice(0, 10);
}

/** Default treatment for a shareholder type. */
function defaultTreatment(type) {
  return type === 'company'
    ? { treatment: 'exempt', exemption_reason: COMPANY_EXEMPTION }
    : { treatment: 'taxable', exemption_reason: null };
}

/**
 * Build the full, calculated set of lines.
 * @param {number} total            dividend total (R)
 * @param {string} paymentDate      YYYY-MM-DD
 * @param {Array}  inputLines       [{ shareholder_id?, shareholder_name, shareholder_type, percentage,
 *                                     treatment?, tax_rate? (reduced only), exemption_reason?, declaration_received? }]
 * @returns {{ standardRate, dueDate, lines, totalTax, totalNet, warnings }}
 */
function calculate(total, paymentDate, inputLines) {
  const amount = r2(total);
  if (!(amount > 0)) throw badRequest('Dividend amount must be more than R 0,00');
  const rate = standardRate(paymentDate);
  if (!Array.isArray(inputLines) || inputLines.length === 0) {
    throw badRequest('Add at least one shareholder (or capture the shareholders under Secretarial first)');
  }
  if (inputLines.length > 200) throw badRequest('At most 200 shareholders per dividend');

  const lines = inputLines.map((l, i) => {
    const name = String(l.shareholder_name || '').trim();
    if (!name) throw badRequest(`Shareholder ${i + 1}: name is required`);
    const type = SHAREHOLDER_TYPES.includes(l.shareholder_type) ? l.shareholder_type : null;
    if (!type) throw badRequest(`${name}: type must be individual, company, trust or other`);
    const pct = Number(l.percentage);
    if (!(pct > 0 && pct <= 100)) throw badRequest(`${name}: percentage must be more than 0 and at most 100`);
    const def = defaultTreatment(type);
    const treatment = l.treatment ? String(l.treatment) : def.treatment;
    if (!TREATMENTS.includes(treatment)) throw badRequest(`${name}: treatment must be taxable, exempt or reduced`);
    let reason = l.exemption_reason != null && String(l.exemption_reason).trim() ? String(l.exemption_reason).trim() : null;
    let taxRate;
    if (treatment === 'taxable') { taxRate = rate; reason = null; }
    else if (treatment === 'exempt') {
      taxRate = 0;
      reason = reason || (type === 'company' ? COMPANY_EXEMPTION : null);
      if (!reason) throw badRequest(`${name}: give the reason for the exemption`);
    } else {
      taxRate = Number(l.tax_rate);
      if (!(taxRate > 0 && taxRate < rate)) throw badRequest(`${name}: a reduced rate must be more than 0% and below ${rate}%`);
      if (!reason) throw badRequest(`${name}: give the reason for the reduced rate (e.g. the tax treaty)`);
    }
    return {
      sort_order: i,
      shareholder_id: l.shareholder_id ? Number(l.shareholder_id) : null,
      shareholder_name: name.slice(0, 200),
      shareholder_type: type,
      percentage: Math.round(pct * 10000) / 10000,
      treatment, tax_rate: taxRate, exemption_reason: reason,
      declaration_received: !!l.declaration_received,
    };
  });

  const pctSum = Math.round(lines.reduce((s, l) => s + l.percentage, 0) * 10000) / 10000;
  if (Math.abs(pctSum - 100) > 0.01) throw badRequest(`The percentages add up to ${pctSum}% — they must add up to 100%`);

  // gross per line, rounding difference on the largest line
  for (const l of lines) l.gross_amount = r2(amount * l.percentage / 100);
  const diff = r2(amount - lines.reduce((s, l) => s + l.gross_amount, 0));
  if (diff !== 0) {
    const big = lines.reduce((a, b) => (b.percentage > a.percentage ? b : a));
    big.gross_amount = r2(big.gross_amount + diff);
  }
  for (const l of lines) {
    l.tax_amount = r2(l.gross_amount * l.tax_rate / 100);
    l.net_amount = r2(l.gross_amount - l.tax_amount);
  }

  const totalTax = r2(lines.reduce((s, l) => s + l.tax_amount, 0));
  const warnings = [];
  const missingDecl = lines.filter(l => l.treatment !== 'taxable' && !l.declaration_received);
  if (missingDecl.length) {
    warnings.push(`No written declaration yet from: ${missingDecl.map(l => l.shareholder_name).join(', ')}. ` +
      'Without it the company must withhold the full rate.');
  }
  return { standardRate: rate, dueDate: dueDate(paymentDate), lines, totalTax, totalNet: r2(amount - totalTax), warnings };
}

/** Shareholders from the Secretarial register → input lines (active, with a percentage). */
function linesFromShareholders(shareholders) {
  return (shareholders || [])
    .filter(s => s.status === 'active' && Number(s.percentage) > 0)
    .map(s => ({
      shareholder_id: s.id,
      shareholder_name: s.shareholder_name,
      shareholder_type: SHAREHOLDER_TYPES.includes(s.shareholder_type) ? s.shareholder_type : 'other',
      percentage: Number(s.percentage),
    }));
}

// ── The cycle ───────────────────────────────────────────────────────────────
const STEPS = ['declared', 'resolution_signed', 'paid_to_shareholders', 'return_submitted', 'tax_paid', 'completed'];
const STEP_LABELS = {
  declared: 'Declared', resolution_signed: 'Resolution signed', paid_to_shareholders: 'Paid to shareholders',
  return_submitted: 'DTR01 submitted', tax_paid: 'Tax paid to SARS', completed: 'Completed', cancelled: 'Cancelled',
};
const nextStep = status => { const i = STEPS.indexOf(status); return i >= 0 && i < STEPS.length - 1 ? STEPS[i + 1] : null; };
const prevStep = status => { const i = STEPS.indexOf(status); return i > 0 ? STEPS[i - 1] : null; };

module.exports = {
  RATE_HISTORY, SHAREHOLDER_TYPES, TREATMENTS, STEPS, STEP_LABELS, COMPANY_EXEMPTION,
  standardRate, dueDate, defaultTreatment, calculate, linesFromShareholders, nextStep, prevStep, isDate, r2,
};
