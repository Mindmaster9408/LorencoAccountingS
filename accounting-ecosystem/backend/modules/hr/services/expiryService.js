/**
 * ============================================================================
 * HR — Expiry / attention list
 * ============================================================================
 * Pure functions (no DB) so they are unit-testable. Turns HR rows into one
 * sorted list of things that need attention: documents and training that
 * expire, fixed-term contracts that end, probation that ends and warnings that
 * stop counting.
 *
 * Designed to be reused by the asset engine later (licence discs, roadworthy,
 * services): an item is just { kind, title, date, employee/asset ref }.
 * ============================================================================
 */

// Date maths is shared with the Assets module (shared/utils/expiry.js).
const { isIsoDate, daysBetween, urgencyFor } = require('../../../shared/utils/expiry');

const DEFAULT_WINDOW_DAYS = 60;

/**
 * @param {object} rows     { documents, training, contracts, profiles, disciplinary }
 * @param {object} opts     { today: 'YYYY-MM-DD', windowDays, includeDisciplinary, employeeNames: Map<id,name> }
 * @returns {Array} items sorted most urgent first
 */
function buildAttentionList(rows, opts) {
  const today = opts.today;
  const windowDays = Number.isFinite(opts.windowDays) ? opts.windowDays : DEFAULT_WINDOW_DAYS;
  const names = opts.employeeNames || new Map();
  const items = [];

  function push(kind, sourceId, employeeId, title, date) {
    if (!isIsoDate(date)) return;
    const daysLeft = daysBetween(today, date);
    if (daysLeft > windowDays) return;
    items.push({
      kind,
      sourceId,
      employeeId,
      employeeName: names.get(employeeId) || null,
      title,
      date,
      daysLeft,
      urgency: urgencyFor(daysLeft),
    });
  }

  for (const d of rows.documents || []) {
    if (d.status && d.status !== 'active') continue;
    push('document', d.id, d.employee_id, d.title, d.expiry_date);
  }
  for (const t of rows.training || []) {
    push('training', t.id, t.employee_id, t.course_name, t.expiry_date);
  }
  for (const c of rows.contracts || []) {
    if (c.status !== 'active') continue;
    push('contract', c.id, c.employee_id, `Contract ends (${c.contract_type.replace(/_/g, ' ')})`, c.end_date);
  }
  for (const p of rows.profiles || []) {
    push('probation', p.id, p.employee_id, 'Probation ends', p.probation_end_date);
  }
  if (opts.includeDisciplinary) {
    for (const w of rows.disciplinary || []) {
      if (w.status === 'withdrawn') continue;
      // A warning lapsing is information, not a problem: only show the coming ones.
      if (isIsoDate(w.valid_until) && daysBetween(today, w.valid_until) < 0) continue;
      push('warning', w.id, w.employee_id, `${w.action.replace(/_/g, ' ')} lapses`, w.valid_until);
    }
  }

  items.sort((a, b) => a.daysLeft - b.daysLeft || String(a.employeeName).localeCompare(String(b.employeeName)));
  return items;
}

module.exports = { buildAttentionList, daysBetween, urgencyFor, isIsoDate, DEFAULT_WINDOW_DAYS };
