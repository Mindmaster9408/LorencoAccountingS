/**
 * HR Phase 1 — pure logic: input validation and the attention (expiry) list.
 */
const { cleanRecord, crossCheck } = require('../modules/hr/validation');
const { buildAttentionList, daysBetween, urgencyFor } = require('../modules/hr/services/expiryService');
const { _internal: { buildStoragePath } } = require('../modules/hr/services/storageService');

describe('HR validation', () => {
  test('contract create needs type and start date', () => {
    const { errors } = cleanRecord('contract', {});
    expect(errors).toEqual(expect.arrayContaining(['contract_type is required', 'start_date is required']));
  });

  test('unknown fields are dropped, values are typed', () => {
    const { value, errors } = cleanRecord('contract', {
      contract_type: 'permanent', start_date: '2026-03-01', hours_per_week: '40', company_id: 999, employee_id: 5,
    });
    expect(errors).toEqual([]);
    expect(value).toEqual({ contract_type: 'permanent', start_date: '2026-03-01', hours_per_week: 40 });
  });

  test('bad enum, date and number are rejected', () => {
    const { errors } = cleanRecord('contract', { contract_type: 'forever', start_date: '01/03/2026', hours_per_week: 200 });
    expect(errors.length).toBe(3);
  });

  test('partial update may not blank a required field', () => {
    expect(cleanRecord('training', { course_name: '  ' }, { partial: true }).errors).toEqual(['course_name is required']);
    expect(cleanRecord('training', { provider: 'X' }, { partial: true }).errors).toEqual([]);
  });

  test('fixed-term contract needs an end date; end not before start', () => {
    expect(crossCheck('contract', { contract_type: 'fixed_term', start_date: '2026-01-01' }))
      .toContain('a fixed-term contract needs an end_date');
    expect(crossCheck('contract', { contract_type: 'permanent', start_date: '2026-05-01', end_date: '2026-04-01' }))
      .toContain('end_date may not be before start_date');
    expect(crossCheck('contract', { contract_type: 'fixed_term', start_date: '2026-01-01', end_date: '2026-12-31' })).toEqual([]);
  });

  test('disciplinary needs description, action, category, date', () => {
    const { errors } = cleanRecord('disciplinary', { incident_date: '2026-11-01' });
    expect(errors).toEqual(expect.arrayContaining(['category is required', 'description is required', 'action is required']));
  });

  test('text longer than allowed is rejected', () => {
    expect(cleanRecord('document', { category: 'other', title: 'x'.repeat(301) }).errors[0]).toMatch(/at most 300/);
  });
});

describe('HR attention list', () => {
  const today = '2026-12-01';
  const names = new Map([[1, 'Anna'], [2, 'Ben']]);

  test('days and urgency', () => {
    expect(daysBetween(today, '2026-12-11')).toBe(10);
    expect(daysBetween(today, '2026-11-30')).toBe(-1);
    expect(urgencyFor(-1)).toBe('expired');
    expect(urgencyFor(14)).toBe('due');
    expect(urgencyFor(15)).toBe('upcoming');
  });

  test('collects items inside the window, most urgent first', () => {
    const items = buildAttentionList({
      documents: [
        { id: 10, employee_id: 1, title: 'Work permit', expiry_date: '2026-12-20', status: 'active' },
        { id: 11, employee_id: 1, title: 'Old', expiry_date: '2026-11-01', status: 'removed' },
        { id: 12, employee_id: 2, title: 'Licence', expiry_date: '2027-06-01', status: 'active' },
      ],
      training: [{ id: 20, employee_id: 2, course_name: 'First aid', expiry_date: '2026-11-25' }],
      contracts: [
        { id: 30, employee_id: 2, contract_type: 'fixed_term', end_date: '2027-01-15', status: 'active' },
        { id: 31, employee_id: 1, contract_type: 'fixed_term', end_date: '2026-12-05', status: 'ended' },
      ],
      profiles: [{ id: 40, employee_id: 1, probation_end_date: '2026-12-03' }],
      disciplinary: [{ id: 50, employee_id: 2, action: 'written_warning', valid_until: '2026-12-10', status: 'open' }],
    }, { today, windowDays: 60, includeDisciplinary: false, employeeNames: names });

    expect(items.map(i => `${i.kind}:${i.sourceId}`)).toEqual(['training:20', 'probation:40', 'document:10', 'contract:30']);
    expect(items[0]).toMatchObject({ urgency: 'expired', daysLeft: -6, employeeName: 'Ben' });
  });

  test('warnings only when allowed, and lapsed warnings are not shown', () => {
    const rows = { disciplinary: [
      { id: 1, employee_id: 1, action: 'final_written_warning', valid_until: '2026-12-10', status: 'open' },
      { id: 2, employee_id: 1, action: 'verbal_warning', valid_until: '2026-11-01', status: 'closed' },
      { id: 3, employee_id: 1, action: 'written_warning', valid_until: '2026-12-12', status: 'withdrawn' },
    ] };
    expect(buildAttentionList(rows, { today, includeDisciplinary: false })).toEqual([]);
    const shown = buildAttentionList(rows, { today, includeDisciplinary: true });
    expect(shown.map(i => i.sourceId)).toEqual([1]);
  });
});

describe('HR storage path', () => {
  test('scoped by company and employee, extension sanitised', () => {
    const p = buildStoragePath({ companyId: 51, employeeId: 7, originalFilename: 'my id.P"DF' });
    expect(p).toMatch(/^51\/7\/[0-9a-f-]{36}\.pdf$/);
  });
});
