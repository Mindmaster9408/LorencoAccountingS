/**
 * HR — input validation (pure, unit-testable).
 *
 * Each record type has a field spec. `cleanRecord` returns { value, errors }:
 * only whitelisted fields survive, every value is type-checked, and required
 * fields are enforced on create. On update (partial), only sent fields are
 * checked, but a required field may not be blanked.
 */

const { cleanRecord: cleanSpec } = require('../../shared/utils/fieldSpec');

const CONTRACT_TYPES = ['permanent', 'fixed_term', 'part_time', 'temporary', 'internship', 'contractor'];
const DOC_CATEGORIES = ['id_document', 'contract', 'work_permit', 'drivers_licence', 'prdp',
  'qualification', 'certificate', 'medical', 'disciplinary', 'other'];
const DISC_CATEGORIES = ['misconduct', 'poor_performance', 'absenteeism', 'late_coming',
  'insubordination', 'dishonesty', 'safety', 'other'];
const DISC_ACTIONS = ['counselling', 'verbal_warning', 'written_warning', 'final_written_warning',
  'suspension', 'dismissal', 'no_action', 'pending'];

const SPECS = {
  profile: {
    emergency_contact_name: { type: 'text', max: 200 },
    emergency_contact_phone: { type: 'text', max: 50 },
    emergency_contact_relation: { type: 'text', max: 100 },
    manager_employee_id: { type: 'int' },
    probation_end_date: { type: 'date' },
    notes: { type: 'text', max: 5000 },
  },
  contract: {
    contract_type: { type: 'enum', values: CONTRACT_TYPES, required: true },
    job_title: { type: 'text', max: 200 },
    start_date: { type: 'date', required: true },
    end_date: { type: 'date' },
    hours_per_week: { type: 'number', min: 0.01, max: 168 },
    notice_period_days: { type: 'int', min: 0, max: 365 },
    document_id: { type: 'int' },
    status: { type: 'enum', values: ['draft', 'active', 'ended'] },
    note: { type: 'text', max: 5000 },
  },
  disciplinary: {
    incident_date: { type: 'date', required: true },
    category: { type: 'enum', values: DISC_CATEGORIES, required: true },
    description: { type: 'text', max: 10000, required: true },
    action: { type: 'enum', values: DISC_ACTIONS, required: true },
    hearing_date: { type: 'date' },
    chairperson: { type: 'text', max: 200 },
    outcome: { type: 'text', max: 10000 },
    valid_until: { type: 'date' },
    document_id: { type: 'int' },
    status: { type: 'enum', values: ['open', 'closed', 'withdrawn'] },
  },
  training: {
    course_name: { type: 'text', max: 300, required: true },
    provider: { type: 'text', max: 200 },
    completed_date: { type: 'date' },
    expiry_date: { type: 'date' },
    cost: { type: 'number', min: 0, max: 100000000 },
    document_id: { type: 'int' },
    note: { type: 'text', max: 5000 },
  },
  document: {
    category: { type: 'enum', values: DOC_CATEGORIES, required: true },
    title: { type: 'text', max: 300, required: true },
    issue_date: { type: 'date' },
    expiry_date: { type: 'date' },
    note: { type: 'text', max: 5000 },
  },
};

/**
 * @param {'profile'|'contract'|'disciplinary'|'training'|'document'} kind
 */
function cleanRecord(kind, body, opts) {
  return cleanSpec(SPECS[kind], body, opts);
}

/** Cross-field rules, checked against the merged (existing + update) record. */
function crossCheck(kind, rec) {
  const errors = [];
  const before = (a, b) => a && b && a > b;
  if (kind === 'contract') {
    if (before(rec.start_date, rec.end_date)) errors.push('end_date may not be before start_date');
    if (rec.contract_type === 'fixed_term' && !rec.end_date) errors.push('a fixed-term contract needs an end_date');
  }
  if (kind === 'disciplinary' && before(rec.incident_date, rec.valid_until)) {
    errors.push('valid_until may not be before incident_date');
  }
  if (kind === 'training' && before(rec.completed_date, rec.expiry_date)) {
    errors.push('expiry_date may not be before completed_date');
  }
  if (kind === 'document' && before(rec.issue_date, rec.expiry_date)) {
    errors.push('expiry_date may not be before issue_date');
  }
  return errors;
}

module.exports = { cleanRecord, crossCheck, SPECS, CONTRACT_TYPES, DOC_CATEGORIES, DISC_CATEGORIES, DISC_ACTIONS };
