'use strict';

/**
 * ============================================================================
 * Assets — depreciation + disposal maths (pure, no DB)
 * ============================================================================
 * Conventions (documented in the UI as well):
 *   - Monthly depreciation, a FULL month in the month depreciation starts.
 *   - No depreciation in the month of disposal (up to the month before).
 *   - Straight-line: (cost − residual) ÷ useful life per month, rounded to the
 *     cent; the last month takes the remainder so the total is exactly
 *     cost − residual.
 *   - Reducing balance: carrying value at the start of the month × rate ÷ 12,
 *     never below the residual value.
 *   - Existing assets: opening accumulated depreciation "as of" a date; the
 *     register then depreciates from the month AFTER that date. The useful life
 *     still counts from the depreciation start date.
 *
 * SARS wear-and-tear periods (Binding General Ruling 7 / Interpretation Note 47)
 * are offered as EDITABLE defaults only — the accountant decides.
 * ============================================================================
 */

// Suggested useful life in months per asset type (editable per asset).
const SARS_DEFAULT_LIFE_MONTHS = Object.freeze({
  vehicle: 60,      // passenger vehicles 5 years
  truck: 48,        // delivery vehicles 4 years (heavy trucks may be shorter)
  trailer: 60,
  motorcycle: 48,
  forklift: 48,
  machinery: 72,
  equipment: 60,
  generator: 72,
  it: 36,           // computers 3 years
  furniture: 72,    // furniture & fittings 6 years
  other: 60,
});

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

function monthIndex(key) { const [y, m] = key.split('-').map(Number); return y * 12 + (m - 1); }
function keyOf(index) { const y = Math.floor(index / 12); const m = index % 12 + 1; return `${y}-${String(m).padStart(2, '0')}`; }
function monthOf(isoDate) { return String(isoDate).slice(0, 7); }
function addMonthsKey(key, n) { return keyOf(monthIndex(key) + n); }
function lastDayOf(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
/** The last fully completed month before `today` (YYYY-MM-DD). */
function lastCompleteMonth(today) { return addMonthsKey(monthOf(today), -1); }

/** Is the asset set up to be depreciated in the books? Returns a reason when not. */
function eligibility(asset) {
  if (!asset || asset.depreciation_method === 'none' || !asset.depreciation_method) return 'no depreciation method';
  if (!(Number(asset.purchase_cost) > 0)) return 'no purchase cost';
  if (!asset.depreciation_start_date && !asset.purchase_date) return 'no start date';
  if (!asset.leo_asset_account_id || !asset.leo_accum_account_id || !asset.leo_expense_account_id) return 'Leo accounts not linked';
  if (asset.depreciation_method === 'straight_line' && !asset.useful_life_months) return 'no useful life';
  if (asset.depreciation_method === 'reducing_balance' && !asset.reducing_rate_pct) return 'no reducing-balance rate';
  return null;
}

function startMonth(asset) { return monthOf(asset.depreciation_start_date || asset.purchase_date); }

/** First month the REGISTER posts (after the opening balance date, if any). */
function firstPostingMonth(asset) {
  const start = startMonth(asset);
  if (asset.opening_as_of_date) {
    const afterOpening = addMonthsKey(monthOf(asset.opening_as_of_date), 1);
    return monthIndex(afterOpening) > monthIndex(start) ? afterOpening : start;
  }
  return start;
}

/** Last month that may be depreciated given `throughMonth` and any disposal. */
function lastPostingMonth(asset, throughMonth) {
  let last = throughMonth;
  if (asset.disposed_date && ['disposed', 'sold'].includes(asset.status)) {
    const beforeDisposal = addMonthsKey(monthOf(asset.disposed_date), -1);
    if (monthIndex(beforeDisposal) < monthIndex(last)) last = beforeDisposal;
  }
  return last;
}

/** Depreciation for one month given what was accumulated before it. */
function amountForMonth(asset, periodKey, accumulatedBefore) {
  const cost = Number(asset.purchase_cost) || 0;
  const residual = Number(asset.residual_value) || 0;
  const remaining = r2(cost - residual - accumulatedBefore);
  if (remaining <= 0) return 0;

  if (asset.depreciation_method === 'straight_line') {
    const life = Number(asset.useful_life_months);
    const monthNo = monthIndex(periodKey) - monthIndex(startMonth(asset)) + 1;   // 1-based
    if (monthNo < 1) return 0;
    if (monthNo >= life) return remaining;                                      // last month (or overdue): the rest
    return Math.min(r2((cost - residual) / life), remaining);
  }
  if (asset.depreciation_method === 'reducing_balance') {
    const carrying = cost - accumulatedBefore;
    const amt = r2(carrying * (Number(asset.reducing_rate_pct) / 100) / 12);
    return amt >= 0.01 ? Math.min(amt, remaining) : 0;
  }
  return 0;
}

/**
 * Month-by-month schedule up to `throughMonth`, using posted amounts where
 * they exist and calculated amounts otherwise.
 * @param {Map<string, number>} posted  periodKey → posted amount (live entries only)
 * @returns {{ rows: [{ period, amount, posted, accumulated, carrying }], accumulated, pending: string[] }}
 */
function buildSchedule(asset, posted, throughMonth) {
  const rows = [];
  const pending = [];
  let acc = Number(asset.opening_accumulated_depreciation) || 0;
  const cost = Number(asset.purchase_cost) || 0;
  if (eligibility(asset) === 'no purchase cost' || !asset.depreciation_method || asset.depreciation_method === 'none') {
    return { rows, accumulated: r2(acc), pending };
  }
  const first = firstPostingMonth(asset);
  const last = lastPostingMonth(asset, throughMonth);
  for (let i = monthIndex(first); i <= monthIndex(last); i++) {
    const period = keyOf(i);
    const isPosted = posted && posted.has(period);
    const amount = isPosted ? Number(posted.get(period)) : amountForMonth(asset, period, acc);
    if (!isPosted && amount <= 0) break;            // fully depreciated
    acc = r2(acc + amount);
    rows.push({ period, amount: r2(amount), posted: !!isPosted, accumulated: acc, carrying: r2(cost - acc) });
    if (!isPosted) pending.push(period);
  }
  return { rows, accumulated: r2(acc), pending };
}

/**
 * Disposal journal lines (Dr accumulated, Dr clearing for proceeds,
 * Cr asset cost, gain/loss as the balancing line).
 */
function buildDisposalLines(asset, accumulated, settings) {
  const cost = r2(asset.purchase_cost);
  const acc = r2(accumulated);
  const proceeds = r2(asset.disposal_amount || 0);
  const name = [asset.name, asset.registration_number].filter(Boolean).join(' ');
  const lines = [];
  if (acc > 0) lines.push({ accountId: asset.leo_accum_account_id, debit: acc, credit: 0, description: `Accumulated depreciation — ${name}` });
  if (proceeds > 0) lines.push({ accountId: settings.disposal_clearing_account_id, debit: proceeds, credit: 0, description: `Disposal proceeds — ${name}` });
  lines.push({ accountId: asset.leo_asset_account_id, debit: 0, credit: cost, description: `Cost of asset disposed — ${name}` });
  const diff = r2(proceeds + acc - cost);           // > 0 = profit, < 0 = loss
  if (diff > 0) lines.push({ accountId: settings.disposal_gain_loss_account_id, debit: 0, credit: diff, description: `Profit on disposal — ${name}` });
  if (diff < 0) lines.push({ accountId: settings.disposal_gain_loss_account_id, debit: -diff, credit: 0, description: `Loss on disposal — ${name}` });
  return { lines, gainLoss: diff };
}

module.exports = {
  SARS_DEFAULT_LIFE_MONTHS, eligibility, amountForMonth, buildSchedule, buildDisposalLines,
  firstPostingMonth, lastPostingMonth, lastCompleteMonth, lastDayOf, monthIndex, keyOf, addMonthsKey, monthOf,
};
