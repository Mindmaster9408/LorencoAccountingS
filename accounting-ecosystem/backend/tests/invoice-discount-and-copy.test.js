'use strict';

// 2026-12-04 (Ruan):
//  1. Negative (discount) invoice lines post as a DEBIT on their account, so the
//     journal balances (they were skipped before → unbalanced → post failed).
//  2. Sending an invoice also sends a SEPARATE copy (not cc/bcc) to the
//     company's own contact email.

const mockState = {};

function mockResolve(table, ops, single) {
  const op = ops.find(o => ['update', 'insert', 'delete'].includes(o[0]));
  if (op) { mockState.writes.push({ table, op: op[0], value: op[1], ops }); return { data: single ? {} : [], error: null }; }
  const rows = mockState.tables[table] || [];
  return { data: single ? (rows[0] || null) : rows, error: null };
}

jest.mock('../config/database', () => {
  const builder = (table) => {
    const ops = [];
    const b = {};
    ['select', 'eq', 'in', 'order', 'neq', 'not', 'is', 'limit', 'gte', 'lte', 'or', 'filter'].forEach(m => {
      b[m] = (...a) => { ops.push([m, ...a]); return b; };
    });
    ['update', 'insert', 'delete', 'upsert'].forEach(m => {
      b[m] = (v) => { ops.push([m, v]); return b; };
    });
    b.maybeSingle = () => Promise.resolve(mockResolve(table, ops, true));
    b.single = b.maybeSingle;
    b.then = (ok, bad) => Promise.resolve(mockResolve(table, ops, false)).then(ok, bad);
    return b;
  };
  return { supabase: { from: builder } };
});

jest.mock('../modules/accounting/services/accountRoles', () => ({
  roleAccountId: jest.fn(async (_c, role) => ({ ar_control: 1100, vat_output: 2300 }[role] || null)),
  missingRoleMessage: (r) => `missing ${r}`,
}));
jest.mock('../modules/accounting/services/journalService', () => ({
  createDraftJournal: jest.fn(async (j) => { mockState.journal = j; return { id: 777 }; }),
  postJournal: jest.fn(async () => ({})),
  reverseJournal: jest.fn(async () => ({})),
}));
jest.mock('../modules/accounting/services/auditLogger', () => ({ log: jest.fn(async (e) => { mockState.audit.push(e); }) }));
jest.mock('../modules/accounting/services/invoicePdfService', () => ({ generateInvoicePdf: jest.fn(async () => Buffer.from('pdf')) }));
jest.mock('../shared/services/email', () => ({ sendEmail: jest.fn() }));

const { sendEmail } = require('../shared/services/email');
const { postCustomerInvoice, emailCustomerInvoice } = require('../modules/accounting/services/customerInvoiceCore');

function sums(lines) {
  return {
    dr: Math.round(lines.reduce((s, l) => s + (l.debit || 0), 0) * 100) / 100,
    cr: Math.round(lines.reduce((s, l) => s + (l.credit || 0), 0) * 100) / 100,
  };
}

beforeEach(() => {
  mockState.tables = {};
  mockState.writes = [];
  mockState.audit = [];
  mockState.journal = null;
  sendEmail.mockReset();
});

describe('discount lines', () => {
  test('negative line posts as a debit and the journal balances', async () => {
    mockState.tables.customer_invoices = [{ id: 5, company_id: 51, status: 'draft', journal_id: null, customer_id: 9,
      invoice_number: 'INV-1', date: '2026-12-04', total_amount: '1035.00', vat_amount: '135.00' }];
    mockState.tables.customer_invoice_lines = [
      { id: 1, account_id: 4000, line_total: '1000.00', description: 'Service' },
      { id: 2, account_id: 4000, line_total: '-100.00', description: 'Discount' },
    ];
    const r = await postCustomerInvoice({ companyId: 51, invoiceId: 5 });
    expect(r.status).toBe(200);
    const lines = mockState.journal.lines;
    expect(lines).toContainEqual(expect.objectContaining({ accountId: 4000, debit: 100, credit: 0 }));
    expect(lines).toContainEqual(expect.objectContaining({ accountId: 4000, debit: 0, credit: 1000 }));
    expect(lines).toContainEqual(expect.objectContaining({ accountId: 2300, credit: 135 }));
    const s = sums(lines);
    expect(s.dr).toBe(s.cr);
    expect(s.dr).toBe(1135);
  });

  test('invoice total of zero or less is refused (use a credit note)', async () => {
    mockState.tables.customer_invoices = [{ id: 6, company_id: 51, status: 'draft', journal_id: null, customer_id: 9,
      invoice_number: 'INV-2', date: '2026-12-04', total_amount: '0.00', vat_amount: '0.00' }];
    mockState.tables.customer_invoice_lines = [
      { id: 3, account_id: 4000, line_total: '100.00' },
      { id: 4, account_id: 4000, line_total: '-100.00' },
    ];
    const r = await postCustomerInvoice({ companyId: 51, invoiceId: 6 });
    expect(r.status).toBe(422);
    expect(r.body.errorCode).toBe('INVOICE_TOTAL_NOT_POSITIVE');
    expect(mockState.journal).toBeNull();
  });

  test('line without an account is refused with the line named', async () => {
    mockState.tables.customer_invoices = [{ id: 7, company_id: 51, status: 'draft', journal_id: null, customer_id: 9,
      invoice_number: 'INV-3', date: '2026-12-04', total_amount: '50.00', vat_amount: '0.00' }];
    mockState.tables.customer_invoice_lines = [{ id: 5, account_id: null, item_id: null, line_total: '50.00', description: 'Widget' }];
    const r = await postCustomerInvoice({ companyId: 51, invoiceId: 7 });
    expect(r.status).toBe(422);
    expect(r.body.errorCode).toBe('LINE_ACCOUNT_MISSING');
    expect(r.body.error).toContain('"Widget"');
    expect(mockState.journal).toBeNull();
  });
});

describe('own copy of the invoice email', () => {
  const mockSendOk = () => sendEmail.mockResolvedValue({ success: true });
  function setup(contactEmail, copyOn = true) {
    mockState.tables.customer_invoices = [{ id: 8, company_id: 51, status: 'sent', customer_id: 9,
      invoice_number: 'INV-4', total_amount: '100.00', email_count: 0 }];
    mockState.tables.customers = [{ id: 9, name: 'Test Customer', email: 'customer@example.com' }];
    mockState.tables.customer_invoice_lines = [];
    mockState.tables.companies = [{ company_name: 'Sandbox Co', contact_email: contactEmail, invoice_copy_to_self: copyOn }];
  }

  test('a separate copy goes to the company email, not cc/bcc', async () => {
    setup('office@example.com');
    sendEmail.mockResolvedValue({ success: true });
    const r = await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(r.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const [first, second] = sendEmail.mock.calls.map(c => c[0]);
    expect(first.to).toBe('customer@example.com');
    expect(second.to).toBe('office@example.com');
    for (const m of [first, second]) { expect(m.cc).toBeUndefined(); expect(m.bcc).toBeUndefined(); }
    expect(second.attachments[0].filename).toBe('Invoice-INV-4.pdf');
    expect(r.body.copySentTo).toBe('office@example.com');
  });

  test('no company email → only the customer email', async () => {
    setup('');
    sendEmail.mockResolvedValue({ success: true });
    const r = await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(r.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(r.body.copySentTo).toBeNull();
  });

  test('a failed copy never fails the send and is reported', async () => {
    setup('office@example.com');
    sendEmail.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, message: 'quota' });
    const r = await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(r.status).toBe(200);
    expect(r.body.copyError).toBe('quota');
    expect(mockState.audit.find(a => a.actionType === 'CUSTOMER_INVOICE_EMAILED').afterJson.copyError).toBe('quota');
  });

  test('customer send fails → no copy is sent', async () => {
    setup('office@example.com');
    sendEmail.mockResolvedValue({ success: false, message: 'smtp down' });
    const r = await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(r.status).toBe(502);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test('switch OFF (the default) → only the customer email', async () => {
    setup('office@example.com', false);
    mockSendOk();
    const r = await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(r.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(r.body.copySentTo).toBeNull();
  });

  test('customer address is the company address → sent once only', async () => {
    setup('Customer@example.com');
    sendEmail.mockResolvedValue({ success: true });
    await emailCustomerInvoice({ companyId: 51, invoiceId: 8 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
