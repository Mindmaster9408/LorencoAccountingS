/**
 * Shared expiry / due-date helpers (pure). Used by HR (documents, training,
 * contracts) and Assets (licence discs, roadworthy, insurance, services) so
 * "expired / due / upcoming" means the same thing in every app.
 */

/** Days ahead that count as "due soon" rather than merely "upcoming". */
const DUE_SOON_DAYS = 14;

function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}

/** Whole days from `today` to `date` (negative = already past). Both YYYY-MM-DD. */
function daysBetween(today, date) {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
}

/** 'expired' (past), 'due' (≤ 14 days), 'upcoming' (further away). */
function urgencyFor(daysLeft) {
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= DUE_SOON_DAYS) return 'due';
  return 'upcoming';
}

/** YYYY-MM-DD + whole months, clamped to the month end (31 Jan + 1 month = 28/29 Feb). */
function addMonths(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Today's date in South Africa (business dates are SAST, not UTC). */
function todaySA() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(new Date());
}

module.exports = { DUE_SOON_DAYS, isIsoDate, daysBetween, urgencyFor, addMonths, todaySA };
