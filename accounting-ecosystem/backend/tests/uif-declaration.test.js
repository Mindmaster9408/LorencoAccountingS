'use strict';
/**
 * Paytime RS-08 — UIF declaration file (uFiling), Dept of Labour spec E031 (version code E03).
 * All people, numbers and companies here are fictional. The UIF reference 2648757 is the worked
 * example from the specification's Appendix A.
 */
const U = require('../modules/payroll/services/uifDeclaration');

function luhnId(base12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) { let d = +base12[i]; if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
  return base12 + ((10 - (sum % 10)) % 10);
}
const ID_A = luhnId('850101500008');
const ID_B = luhnId('900202000008');

const company = {
  id: 51, labour_uif_number: '264875/7', paye_reference_number: '', uif_registered: true,
  contact_person: 'Test Contact', contact_phone: '0120000000', contact_email: 'payroll@example.invalid'
};

const snap = (employee_id, out) => ({
  employee_id, period_key: '2026-11', created_at: '2026-11-25T00:00:00Z',
  calculation_input: { basic_salary: out.gross },
  calculation_output: Object.assign({ uif_employer: out.uif, uif_monthly_cap: 177.12, _meta: { taxTable: { uif: [0.01, 177.12] } } }, out)
});

const employees = [
  { id: 1, first_name: 'Anna', last_name: 'Alpha', employee_code: 'E001', id_number: ID_A, hire_date: '2020-03-01',
    is_active: true, branch_code: '250655', account_number: '62000000001', bank_account_type: 1 },
  { id: 2, first_name: 'Ben', last_name: 'Bravo', employee_code: 'E002', id_number: ID_B, hire_date: '2024-01-15',
    termination_date: '2026-11-20', is_active: false },
  { id: 3, first_name: 'Cara', last_name: 'Charlie', employee_code: 'E003', id_number: '', hire_date: '2025-06-01', is_active: true },
  { id: 4, first_name: 'Dan', last_name: 'Delta', employee_code: 'C001', is_contractor: true, is_active: true, hire_date: '2025-01-01' },
  { id: 5, first_name: 'Eve', last_name: 'Echo', employee_code: 'E005', id_number: 'A1234567', date_of_birth: '1990-07-07',
    hire_date: '2025-02-01', is_active: true },
  { id: 6, first_name: 'Finn', last_name: 'Fox', employee_code: 'E006', hire_date: '2026-12-01', is_active: true }
];
const snapshots = [
  snap(1, { gross: 20000, uifApplicableGross: 20000, uif: 177.12 }),
  snap(2, { gross: 9000.5, uifApplicableGross: 9000.5, uif: 90.01 }),
  snap(4, { gross: 15000, uifApplicableGross: 15000, uif: 0 }),
  snap(5, { gross: 5000, uifApplicableGross: 5000, uif: 0, uif_exempt: true })
];
const base = { company, employees, snapshots, codeSource: [], period: '2026-11', mode: 'LIVE' };
const byId = (r, id) => r.employees.find(e => e.employee_id === id);

describe('UIF reference (Appendix A check digit)', () => {
  test('the specification example 2648757 is valid and zero-filled to 9 digits', () => {
    expect(U.uifReference('264875/7')).toMatchObject({ ref: '002648757', valid: true, verified: true, problem: null });
  });
  test('a wrong check digit is refused', () => {
    expect(U.uifReference('2648758')).toMatchObject({ valid: false, verified: true });
  });
  test('missing → problem; a length the formula does not cover is accepted but not verified', () => {
    expect(U.uifReference('').problem).toMatch(/missing/);
    expect(U.uifReference('12345678')).toMatchObject({ ref: '012345678', valid: true, verified: false });
  });
});

describe('formatting (§5)', () => {
  test('money: bare, decimal point only with cents', () => {
    expect(U.money(17500)).toBe('17500');
    expect(U.money(354.24)).toBe('354.24');
    expect(U.money(117.9)).toBe('117.90');
  });
  test('record: alphanumeric quoted, numeric bare, blank and zero fields left out with their code', () => {
    expect(U.record([[8001, 'UIWK', 'a'], [8210, '', 'a'], [8280, '01', 'n'], [8300, '0', 'n'], [8320, '0.00', 'n'], [8330, '052838', 'n']]))
      .toBe('8001,"UIWK",8280,01,8330,052838');
  });
  test('file name = last 8 digits of the reference + 3-digit number; same month → same default number', () => {
    expect(U.fileName('002648757', '7')).toBe('02648757.007');
    expect(U.defaultFileNumber('2026-11')).toBe(U.defaultFileNumber('2026-11'));
    expect(U.defaultFileNumber('2026-11')).not.toBe(U.defaultFileNumber('2026-12'));
    expect(U.defaultFileNumber('2026-11')).toMatch(/^\d{3}$/);
  });
  test('bad period is refused', () => {
    expect(() => U.monthWindow('2026-13')).toThrow(/YYYY-MM/);
    expect(() => U.monthWindow('11/2026')).toThrow(/YYYY-MM/);
  });
});

describe('build', () => {
  const r = U.build(base);

  test('declares every employee of the month, not contractors or people hired later', () => {
    expect(r.employees.map(e => e.employee_id).sort()).toEqual([1, 2, 3, 5]);
  });

  test('active contributor: 8310 capped at R17 712, 8320 = employee + employer, bank details included', () => {
    const a = byId(r, 1);
    expect(a.ready).toBe(true);
    expect(a.amounts).toEqual({ gross: 20000, uifBase: 17712, uif: 354.24 });
    expect(U.record(a.fields)).toBe(`8001,"UIWK",8110,"002648757",8200,${ID_A},8220,"E001",8230,"Alpha",8240,"Anna",`
      + '8250,19850101,8260,20200301,8280,01,8300,20000,8310,17712,8320,354.24,8330,250655,8340,62000000001,8350,1');
  });

  test('leaver needs a status code; with one, 8270 is the termination date', () => {
    expect(byId(r, 2)).toMatchObject({ ready: false, needsStatus: true });
    const b = byId(U.build(Object.assign({}, base, { statusCodes: { 2: '06' } })), 2);
    expect(b.ready).toBe(true);
    expect(U.record(b.fields)).toContain('8260,20240115,8270,20261120,8280,06,8300,9000.50,8310,9000.50,8320,180.02');
  });

  test('a still-employed status with a termination date is refused', () => {
    expect(byId(U.build(Object.assign({}, base, { statusCodes: { 2: '01' } })), 2).ready).toBe(false);
  });

  test('active without a payslip: reason 06, amounts left out; no ID → the employee number identifies them', () => {
    const c = byId(r, 3);
    expect(c.ready).toBe(true);
    expect(c.nonContribution).toBe('06');
    const line = U.record(c.fields);
    expect(line).toContain('8280,01,8290,06');
    expect(line).not.toMatch(/8300|8310|8320|8200/);
  });

  test('paid but no UIF (exempt) needs a non-contribution reason; passport goes to 8210', () => {
    expect(byId(r, 5)).toMatchObject({ ready: false, needsReason: true });
    const e = byId(U.build(Object.assign({}, base, { nonContributionCodes: { 5: '01' } })), 5);
    expect(e.ready).toBe(true);
    expect(U.record(e.fields)).toContain('8210,"A1234567",8220,"E005"');
    expect(U.record(e.fields)).toContain('8250,19900707');
    expect(U.record(e.fields)).toContain('8290,01,8300,5000');
  });

  test('invalid codes are refused', () => {
    const x = U.build(Object.assign({}, base, { statusCodes: { 2: '18' }, nonContributionCodes: { 5: '07' } }));
    expect(byId(x, 2).ready).toBe(false);
    expect(byId(x, 5).ready).toBe(false);
  });

  test('whole file: creator, ready employees, employer totals; CR LF after every record', () => {
    const full = U.build(Object.assign({}, base, { statusCodes: { 2: '06' }, nonContributionCodes: { 5: '01' } }));
    expect(full.summary).toMatchObject({ employees: 4, ready: 4, blocked: 0 });
    const text = U.writeFile(full);
    const lines = text.split('\r\n');
    expect(lines[lines.length - 1]).toBe('');
    expect(lines[0]).toBe('8000,"UICR",8010,"U1",8015,"E03",8020,"002648757",8030,"LIVE",8040,"Test Contact",8050,"0120000000",8060,"payroll@example.invalid",8070,202611');
    expect(lines.length).toBe(1 + 4 + 1 + 1);
    expect(lines[5]).toBe('8002,"UIEM",8115,"002648757",8130,34000.50,8135,26712.50,8140,534.26,8150,4,8160,"payroll@example.invalid"');
    expect(/^[\x20-\x7E\r\n]*$/.test(text)).toBe(true);
  });

  test('only ready employees are counted in the totals', () => {
    const t = U.build(base);
    expect(t.summary).toMatchObject({ ready: 2, blocked: 2 });
    const last = U.writeFile(t).trim().split('\r\n').pop();
    expect(last).toContain('8150,2');
    expect(last).toContain('8140,354.24');
  });

  test('company problems: not registered, missing or wrong reference', () => {
    expect(U.build(Object.assign({}, base, { company: Object.assign({}, company, { uif_registered: false }) })).companyIssues.length).toBe(1);
    expect(U.build(Object.assign({}, base, { company: Object.assign({}, company, { labour_uif_number: '' }) })).companyIssues[0]).toMatch(/missing/);
    expect(U.build(Object.assign({}, base, { company: Object.assign({}, company, { labour_uif_number: '2648758' }) })).companyIssues[0]).toMatch(/check digit/);
  });

  test('a PAYE number that fails the SARS check is left out, not sent', () => {
    const x = U.build(Object.assign({}, base, { company: Object.assign({}, company, { paye_reference_number: '7123456789' }) }));
    expect(x.companyWarnings.join(' ')).toMatch(/PAYE/);
    expect(U.record(x.employer)).not.toContain('8120');
  });

  test('TEST mode', () => {
    expect(U.record(U.build(Object.assign({}, base, { mode: 'test' })).creator)).toContain('8030,"TEST"');
  });

  test('UIF base uses the cap and rate frozen in the snapshot (older snapshots fall back to gross)', () => {
    const old = { employee_id: 1, calculation_input: {}, calculation_output: { gross: 30000, uif: 177.12 } };
    expect(U.monthAmounts([old], [])).toMatchObject({ uifBase: 17712, uif: 354.24 });
    const capped = snap(1, { gross: 30000, uifApplicableGross: 12000, uif: 120 });
    expect(U.monthAmounts([capped], [])).toMatchObject({ uifBase: 12000, uif: 240 });
  });
});
