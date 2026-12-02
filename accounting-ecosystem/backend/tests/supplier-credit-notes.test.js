'use strict';

/**
 * Supplier credit notes (migration 203), 2026-12-01. Fictional data only.
 */

const fs = require('fs');
const path = require('path');

jest.mock('../config/database', () => ({ supabase: {} }));
jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));

const svc = require('../modules/accounting/services/supplierCreditNoteService');
const { assembleStatement } = require('../modules/accounting/services/partyStatement');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('normaliseLines', () => {
  test('VAT exclusive and inclusive', () => {
    const ex = svc.normaliseLines([{ accountId: 7, unitPrice: 100, vatRate: 15 }, { accountId: 8, quantity: 2, unitPrice: 50, vatRate: 0 }], false);
    expect(ex.totals).toEqual({ subtotalExVat: 200, vatAmount: 15, totalIncVat: 215 });
    const inc = svc.normaliseLines([{ accountId: 7, unitPrice: 115, vatRate: 15 }], true);
    expect(inc.totals).toEqual({ subtotalExVat: 100, vatAmount: 15, totalIncVat: 115 });
  });

  test('bad input is refused', () => {
    expect(() => svc.normaliseLines([], false)).toThrow(/At least one line/);
    expect(() => svc.normaliseLines([{ unitPrice: -1 }], false)).toThrow(/amount must be 0 or more/);
    expect(() => svc.normaliseLines([{ unitPrice: 1, quantity: 0 }], false)).toThrow(/quantity/);
    expect(() => svc.normaliseLines([{ unitPrice: 1, vatRate: 150 }], false)).toThrow(/VAT rate/);
    expect(() => svc.normaliseLines([{ unitPrice: 1, accountId: 'abc' }], false)).toThrow(/invalid account/);
  });
});

describe('computeApplication', () => {
  test('applies up to what is still owed; the rest is unapplied credit', () => {
    expect(svc.computeApplication(1150, 0, 0, 230)).toEqual({ applied: 230, unapplied: 0 });
    expect(svc.computeApplication(1150, 1000, 0, 230)).toEqual({ applied: 150, unapplied: 80 });
    expect(svc.computeApplication(1150, 1150, 0, 230)).toEqual({ applied: 0, unapplied: 230 });
  });

  test('credit notes may never exceed the invoice total', () => {
    expect(() => svc.computeApplication(1000, 0, 900, 200)).toThrow(/exceed the invoice total of 1000\.00.*At most 100\.00/);
    expect(svc.computeApplication(1000, 0, 800, 200)).toEqual({ applied: 200, unapplied: 0 });
  });
});

describe('invoiceStatus + GL', () => {
  test('status from settled amount', () => {
    expect(svc.invoiceStatus(100, 100)).toBe('paid');
    expect(svc.invoiceStatus(100, 40)).toBe('part_paid');
    expect(svc.invoiceStatus(100, 0)).toBe('unpaid');
  });

  test('GL: DR creditors control total, CR expense ex VAT, CR VAT input — balanced', () => {
    const note = { credit_note_number: 'SCN-1', total_inc_vat: 230, vat_amount: 30 };
    const lines = [{ account_id: 7, subtotal_ex_vat: 150, description: 'Returned stock' }, { account_id: 8, subtotal_ex_vat: 50 }];
    const gl = svc.buildGlLines(note, lines, 2000, 1400, 'Fiktiewe Verskaffer');
    expect(gl.map(l => [l.accountId, l.debit, l.credit])).toEqual([[2000, 230, 0], [7, 0, 150], [8, 0, 50], [1400, 0, 30]]);
    const d = gl.reduce((s, l) => s + l.debit, 0), c = gl.reduce((s, l) => s + l.credit, 0);
    expect(d).toBe(c);
  });
});

describe('supplier statement includes posted credit notes', () => {
  test('invoice − credit note − payment', () => {
    const st = assembleStatement({
      invoices: [{ date: '2026-10-01', invoice_number: 'INV-9', total_amount: '1150' }],
      creditNotes: [{ id: 1, credit_note_date: '2026-10-05', credit_note_number: 'SCN-1', total_inc_vat: '230' }],
      payments: [{ id: 1, payment_date: '2026-10-10', amount: '920' }],
    }, '2026-10-01', '2026-10-31');
    expect(st.closingBalance).toBe(0);
    expect(st.movements.map(m => m.type)).toEqual(['invoice', 'credit_note', 'payment']);
    expect(read('backend/modules/accounting/services/partyStatement.js')).toMatch(/creditNoteTable: 'supplier_credit_notes'/);
  });
});

describe('wiring', () => {
  test('migration 203: statuses, applied ≤ total, unique live number, tenant triggers', () => {
    const sql = read('backend/config/migrations/203_supplier_credit_notes.sql');
    expect(sql).toMatch(/status IN \('draft', 'posted', 'void'\)/);
    expect(sql).toMatch(/applied_amount <= total_inc_vat/);
    expect(sql).toMatch(/uq_supplier_credit_notes_number[\s\S]*WHERE status <> 'void'/);
    expect(sql).toMatch(/supplier_credit_note_line_company_check/);
    expect(sql).toMatch(/supplier_credit_note_company_check/);
  });

  test('routes mounted before /suppliers, with their own permissions', () => {
    const idx = read('backend/modules/accounting/index.js');
    expect(idx.indexOf("'/suppliers/credit-notes'")).toBeGreaterThan(0);
    expect(idx.indexOf("'/suppliers/credit-notes'")).toBeLessThan(idx.indexOf("router.use('/suppliers', require"));
    const auth = read('backend/modules/accounting/middleware/auth.js');
    for (const p of ['view', 'create', 'post', 'void']) expect(auth).toContain(`'ap.credit_note.${p}'`);
    const routes = read('backend/modules/accounting/routes/supplier-credit-notes.js');
    expect(routes).toMatch(/'\/:id\/post', authenticate, hasPermission\('ap\.credit_note\.post'\)/);
    expect(routes).toMatch(/'\/:id\/void', authenticate, hasPermission\('ap\.credit_note\.void'\)/);
  });

  test('unapplied credit reaches balances, aged creditors and the AP reconciliation', () => {
    const sup = read('backend/modules/accounting/routes/suppliers.js');
    expect((sup.match(/unappliedCreditBySupplier\(/g) || []).length).toBeGreaterThanOrEqual(4);
    expect(read('backend/modules/accounting/routes/reports.js')).toMatch(/unappliedCreditBySupplier\(companyId, \{ asAt \}\)/);
  });

  test('VAT source breakdown files credit notes with their invoices', () => {
    const src = read('backend/modules/accounting/services/vatReportService.js');
    expect(src).toMatch(/sourceType === 'supplier_credit_note'/);
    expect(src).toMatch(/sourceType === 'customer_credit_note'/);
  });

  test('page: no browser storage; nav link; invoice list has a Credit note button', () => {
    const html = read('frontend-accounting/supplier-credit-notes.html');
    expect(html).not.toMatch(/localStorage\.setItem|sessionStorage|safeLocalStorage|indexedDB/);
    expect(read('frontend-accounting/js/navigation.js')).toMatch(/supplier-credit-notes\.html">Supplier Credit Notes/);
    expect(read('frontend-accounting/suppliers.html')).toMatch(/supplier-credit-notes\.html\?invoiceId=/);
  });
});
