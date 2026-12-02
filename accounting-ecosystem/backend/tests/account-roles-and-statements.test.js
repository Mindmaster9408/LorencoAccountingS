'use strict';

/**
 * Audit R8 (statements include credit notes, voided supplier invoices out) and
 * R9 (account roles instead of hard-coded codes), 2026-11-30. Fictional data only.
 */

jest.mock('../config/database', () => ({ supabase: {} }));

const { decideRoles } = require('../modules/accounting/services/accountRoles');
const { assembleStatement, movementLabel } = require('../modules/accounting/services/partyStatement');
const { classifyJournal } = require('../modules/accounting/services/vatDetailReportService');

const STD = [
  { id: 1, code: '1100', name: 'Accounts Receivable', type: 'asset', is_active: true },
  { id: 2, code: '2000', name: 'Accounts Payable', type: 'liability', is_active: true },
  { id: 3, code: '1400', name: 'VAT Input', type: 'asset', is_active: true },
  { id: 4, code: '2300', name: 'VAT Output', type: 'liability', is_active: true },
  { id: 5, code: '3100', name: 'Retained Earnings', type: 'equity', is_active: true },
];

describe('decideRoles (R9)', () => {
  test('standard chart: every role resolves to its standard code, no warnings', () => {
    const { roles, warnings } = decideRoles([], STD);
    expect(roles.ar_control).toMatchObject({ id: 1, source: 'standard' });
    expect(roles.ap_control).toMatchObject({ id: 2, source: 'standard' });
    expect(roles.vat_input).toMatchObject({ id: 3, source: 'standard' });
    expect(roles.vat_output).toMatchObject({ id: 4, source: 'standard' });
    expect(roles.retained_earnings).toMatchObject({ id: 5, source: 'standard' }); // migration 202
    expect(warnings).toEqual([]);
  });

  test('a standard code on an account of the wrong type is NOT used (1100 = income)', () => {
    const accounts = [{ id: 9, code: '1100', name: 'Rental Income', type: 'income', is_active: true }];
    const { roles, warnings } = decideRoles([], accounts);
    expect(roles.ar_control).toBeNull();
    expect(warnings.join(' ')).toMatch(/1100 "Rental Income" is a\(n\) income account/);
  });

  test('an explicit choice wins over the standard code, whatever its code', () => {
    const accounts = [...STD, { id: 20, code: '8200', name: 'Debtors Control', type: 'asset', is_active: true }];
    const { roles } = decideRoles([{ role: 'ar_control', account_id: 20 }], accounts);
    expect(roles.ar_control).toMatchObject({ id: 20, code: '8200', source: 'set' });
  });

  test('an explicit choice of an inactive account is missing, not a silent fallback', () => {
    const accounts = [...STD, { id: 21, code: '8300', name: 'Old VAT', type: 'liability', is_active: false }];
    const { roles, warnings } = decideRoles([{ role: 'vat_output', account_id: 21 }], accounts);
    expect(roles.vat_output).toBeNull();
    expect(warnings.some(w => /VAT Output: the account chosen/.test(w))).toBe(true);
  });

  test('an empty chart reports every role missing', () => {
    const { roles, warnings } = decideRoles([], []);
    expect(Object.values(roles).every(r => r === null)).toBe(true);
    expect(warnings).toHaveLength(5);
  });
});

describe('assembleStatement (R8)', () => {
  const docs = {
    invoices:    [{ date: '2026-01-10', invoice_number: 'INV-1', total_amount: '1150.00' },
                  { date: '2026-02-05', invoice_number: 'INV-2', total_amount: '575.00' }],
    creditNotes: [{ id: 7, credit_note_date: '2026-02-05', credit_note_number: 'CN-1', total_inc_vat: '115.00' }],
    payments:    [{ id: 3, payment_date: '2026-02-05', amount: '500.00', reference: 'EFT' }],
  };

  test('a posted credit note reduces the balance', () => {
    const s = assembleStatement(docs, '2026-02-01', '2026-02-28');
    expect(s.openingBalance).toBe(1150);
    expect(s.movements.map(m => [m.type, m.amount, m.runningBalance])).toEqual([
      ['invoice', 575, 1725], ['credit_note', -115, 1610], ['payment', -500, 1110],
    ]);
    expect(s.closingBalance).toBe(1110);
  });

  test('credit notes before the period count in the opening balance', () => {
    const s = assembleStatement(docs, '2026-03-01', '2026-03-31');
    expect(s.openingBalance).toBe(1110);
    expect(s.movements).toEqual([]);
    expect(s.closingBalance).toBe(1110);
  });

  test('movement labels', () => {
    expect(movementLabel('credit_note')).toBe('Credit Note');
    expect(movementLabel('invoice')).toBe('Invoice');
    expect(movementLabel('payment')).toBe('Payment');
  });
});

describe('VAT detail uses the line VAT role, not the code (R9)', () => {
  const J = () => ({ id: 1, date: '2026-02-10', reference: 'R', description: 'D' });
  const L = (code, type, debit, credit, vat_role) => ({ code, name: code, type, sub_type: null, debit, credit, vat_role });

  test('a VAT output account with a non-standard code is still output VAT', () => {
    const rows = classifyJournal(J(), [
      L('8100', 'asset', 115, 0, null), L('4000', 'income', 0, 100, null), L('9300', 'liability', 0, 15, 'output'),
    ]);
    expect(rows).toEqual([expect.objectContaining({ section: 'output_standard', vat: 15, exclusive: 100 })]);
  });

  test('code 2300 that is NOT the VAT role is not treated as VAT', () => {
    const rows = classifyJournal(J(), [
      L('1000', 'asset', 15, 0, null), L('2300', 'liability', 0, 15, null),
    ]);
    expect(rows).toEqual([]);
  });

  test('a VAT adjustment row carries its side and the real account code', () => {
    const rows = classifyJournal(J(), [L('9400', 'asset', 50, 0, 'input'), L('3000', 'equity', 0, 50, null)]);
    expect(rows).toEqual([expect.objectContaining({ section: 'vat_adjustment', vatSide: 'input', account: 'VAT Input (9400)', vat: 50 })]);
  });
});
