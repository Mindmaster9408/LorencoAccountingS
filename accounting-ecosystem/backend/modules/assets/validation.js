/**
 * Assets — field specs + cross-field rules (pure, unit-testable).
 * Engine: shared/utils/fieldSpec.js (same as HR).
 */
const { cleanRecord: cleanSpec } = require('../../shared/utils/fieldSpec');

const ASSET_TYPES = ['vehicle', 'truck', 'trailer', 'motorcycle', 'forklift', 'machinery', 'equipment', 'generator', 'it', 'furniture', 'other'];
const ASSET_STATUSES = ['active', 'in_repair', 'out_of_service', 'disposed', 'sold'];
const RENEWAL_TYPES = ['licence_disc', 'roadworthy', 'insurance', 'operating_permit', 'cross_border_permit',
  'warranty', 'service_plan', 'tracker', 'inspection', 'calibration', 'other'];
const SERVICE_TYPES = ['scheduled', 'repair', 'tyres', 'breakdown', 'inspection', 'accident', 'other'];
const DOC_CATEGORIES = ['registration', 'licence_disc', 'roadworthy', 'insurance', 'invoice',
  'service_record', 'warranty', 'manual', 'photo', 'other'];
const MAX_METER = 99999999;

const SPECS = {
  asset: {
    asset_type: { type: 'enum', values: ASSET_TYPES, required: true },
    name: { type: 'text', max: 200, required: true },
    asset_code: { type: 'text', max: 50 },
    status: { type: 'enum', values: ASSET_STATUSES },
    make: { type: 'text', max: 100 },
    model: { type: 'text', max: 100 },
    model_year: { type: 'int', min: 1900, max: 2100 },
    colour: { type: 'text', max: 50 },
    serial_number: { type: 'text', max: 100 },
    registration_number: { type: 'text', max: 20 },
    vin: { type: 'text', max: 30 },
    engine_number: { type: 'text', max: 50 },
    fuel_type: { type: 'enum', values: ['petrol', 'diesel', 'electric', 'hybrid', 'lpg', 'none'] },
    meter_unit: { type: 'enum', values: ['km', 'hours', 'none'] },
    assigned_employee_id: { type: 'int', min: 1 },
    location: { type: 'text', max: 200 },
    purchase_date: { type: 'date' },
    purchase_cost: { type: 'number', min: 0, max: 1e12 },
    supplier_name: { type: 'text', max: 200 },
    disposed_date: { type: 'date' },
    disposal_amount: { type: 'number', min: 0, max: 1e12 },
    notes: { type: 'text', max: 5000 },
    // Phase 2 — depreciation + Ledger Leo links (only roles that may post journals)
    depreciation_method: { type: 'enum', values: ['none', 'straight_line', 'reducing_balance'] },
    useful_life_months: { type: 'int', min: 1, max: 1200 },
    reducing_rate_pct: { type: 'number', min: 0.01, max: 100 },
    residual_value: { type: 'number', min: 0, max: 1e12 },
    depreciation_start_date: { type: 'date' },
    opening_accumulated_depreciation: { type: 'number', min: 0, max: 1e12 },
    opening_as_of_date: { type: 'date' },
    leo_asset_account_id: { type: 'int', min: 1 },
    leo_accum_account_id: { type: 'int', min: 1 },
    leo_expense_account_id: { type: 'int', min: 1 },
  },
  settings: {
    auto_depreciation: { type: 'bool' },
    disposal_clearing_account_id: { type: 'int', min: 1 },
    disposal_gain_loss_account_id: { type: 'int', min: 1 },
    reminders_enabled: { type: 'bool' },
    reminder_recipients: { type: 'text', max: 2000 },
  },
  part: {
    inventory_item_id: { type: 'int', min: 1, required: true },
    quantity: { type: 'number', min: 0.001, max: 1e6, required: true },
  },
  renewal: {
    renewal_type: { type: 'enum', values: RENEWAL_TYPES, required: true },
    reference: { type: 'text', max: 100 },
    provider: { type: 'text', max: 200 },
    issue_date: { type: 'date' },
    expiry_date: { type: 'date', required: true },
    cost: { type: 'number', min: 0, max: 1e10 },
    document_id: { type: 'int', min: 1 },
    note: { type: 'text', max: 5000 },
  },
  schedule: {
    name: { type: 'text', max: 200, required: true },
    interval_months: { type: 'int', min: 1, max: 120 },
    interval_meter: { type: 'number', min: 1, max: MAX_METER },
    last_service_date: { type: 'date' },
    last_service_meter: { type: 'number', min: 0, max: MAX_METER },
    is_active: { type: 'bool' },
    note: { type: 'text', max: 5000 },
  },
  service: {
    service_date: { type: 'date', required: true },
    service_type: { type: 'enum', values: SERVICE_TYPES, required: true },
    description: { type: 'text', max: 5000, required: true },
    schedule_id: { type: 'int', min: 1 },
    meter_reading: { type: 'number', min: 0, max: MAX_METER },
    supplier_name: { type: 'text', max: 200 },
    invoice_reference: { type: 'text', max: 100 },
    cost: { type: 'number', min: 0, max: 1e10 },
    document_id: { type: 'int', min: 1 },
  },
  fuel: {
    fill_date: { type: 'date', required: true },
    litres: { type: 'number', min: 0.01, max: 100000, required: true },
    cost: { type: 'number', min: 0, max: 1e9, required: true },
    meter_reading: { type: 'number', min: 0, max: MAX_METER },
    full_tank: { type: 'bool' },
    station: { type: 'text', max: 200 },
    driver_employee_id: { type: 'int', min: 1 },
    note: { type: 'text', max: 2000 },
  },
  reading: {
    reading_date: { type: 'date', required: true },
    reading: { type: 'number', min: 0, max: MAX_METER, required: true },
    note: { type: 'text', max: 2000 },
  },
  document: {
    category: { type: 'enum', values: DOC_CATEGORIES, required: true },
    title: { type: 'text', max: 300, required: true },
    note: { type: 'text', max: 5000 },
  },
};

function cleanRecord(kind, body, opts) {
  return cleanSpec(SPECS[kind], body, opts);
}

/** Cross-field rules against the merged (existing + update) record. */
function crossCheck(kind, rec, { today } = {}) {
  const errors = [];
  const before = (a, b) => a && b && a > b;
  if (kind === 'asset') {
    if (['disposed', 'sold'].includes(rec.status) && !rec.disposed_date) errors.push('a disposed or sold asset needs a disposed_date');
    if (before(rec.purchase_date, rec.disposed_date)) errors.push('disposed_date may not be before purchase_date');
    if (rec.depreciation_method === 'straight_line' && !rec.useful_life_months) errors.push('straight-line depreciation needs useful_life_months');
    if (rec.depreciation_method === 'reducing_balance' && !rec.reducing_rate_pct) errors.push('reducing balance needs reducing_rate_pct');
    if (rec.depreciation_method && rec.depreciation_method !== 'none' && !(Number(rec.purchase_cost) > 0)) errors.push('depreciation needs a purchase cost');
    const cost = Number(rec.purchase_cost) || 0;
    if (Number(rec.residual_value) > cost && cost > 0) errors.push('residual_value may not be more than the purchase cost');
    if (Number(rec.opening_accumulated_depreciation) > 0) {
      if (!rec.opening_as_of_date) errors.push('opening accumulated depreciation needs the date it is as of (opening_as_of_date)');
      if (Number(rec.opening_accumulated_depreciation) > cost - (Number(rec.residual_value) || 0)) errors.push('opening accumulated depreciation may not exceed cost minus residual value');
    }
  }
  if (kind === 'renewal' && before(rec.issue_date, rec.expiry_date)) errors.push('expiry_date may not be before issue_date');
  if (kind === 'schedule' && !rec.interval_months && !rec.interval_meter) errors.push('give an interval in months and/or km/hours');
  // Logs may not be dated in the future (a typo there would break meter history).
  if (today) {
    const dateField = { service: 'service_date', fuel: 'fill_date', reading: 'reading_date' }[kind];
    if (dateField && rec[dateField] && rec[dateField] > today) errors.push(`${dateField} may not be in the future`);
  }
  return errors;
}

/**
 * A new meter reading must fit the existing history: not lower than any
 * reading on an earlier date, not higher than any reading on a later date.
 * @param {Array<{reading_date, reading}>} history
 */
function checkMeterFits(history, date, reading) {
  for (const h of history || []) {
    const v = Number(h.reading);
    if (h.reading_date < date && v > reading) return `reading ${reading} is lower than ${v} recorded on ${h.reading_date}`;
    if (h.reading_date > date && v < reading) return `reading ${reading} is higher than ${v} recorded later on ${h.reading_date}`;
  }
  return null;
}

/** Fields that link the asset to the books — only roles that may post journals may set them. */
const LEO_FIELDS = ['depreciation_method', 'useful_life_months', 'reducing_rate_pct', 'residual_value', 'depreciation_start_date',
  'opening_accumulated_depreciation', 'opening_as_of_date', 'leo_asset_account_id', 'leo_accum_account_id', 'leo_expense_account_id'];
/** Fields frozen once depreciation has been posted (history would no longer match the books). */
const FROZEN_AFTER_POSTING = ['depreciation_start_date', 'opening_accumulated_depreciation', 'opening_as_of_date', 'leo_asset_account_id', 'leo_accum_account_id'];
/** Fields frozen while a disposal journal is live in Leo. */
const FROZEN_AFTER_DISPOSAL = ['status', 'disposed_date', 'disposal_amount', 'purchase_cost', ...LEO_FIELDS];

module.exports = {
  LEO_FIELDS, FROZEN_AFTER_POSTING, FROZEN_AFTER_DISPOSAL,
  cleanRecord, crossCheck, checkMeterFits, SPECS,
  ASSET_TYPES, ASSET_STATUSES, RENEWAL_TYPES, SERVICE_TYPES, DOC_CATEGORIES,
};
