/**
 * Leo company banking details (2026-12-04): bank list + universal branch codes,
 * the invoice BANKING DETAILS line, and the Company page wiring. Fictional values.
 */
const fs = require('fs');
const path = require('path');
const saBanks = require('../modules/accounting/services/saBanks');
const { bankingLine } = require('../modules/accounting/services/invoicePdfService');

describe('SA banks', () => {
  test('universal branch codes (checked 2026-12-04)', () => {
    const code = v => saBanks.find(v).code;
    expect(code('absa')).toBe('632005');
    expect(code('fnb')).toBe('250655');
    expect(code('nedbank')).toBe('198765');
    expect(code('standard')).toBe('051001');
    expect(code('capitec')).toBe('470010');
    expect(code('capitec_business')).toBe('450105');
    expect(code('discovery')).toBe('679000');
    expect(saBanks.find('other').code).toBeNull();
  });
  test('Capitec Business is its own bank with a business account', () => {
    expect(saBanks.find('Capitec Business').value).toBe('capitec_business');
    expect(saBanks.find('Capitec').value).toBe('capitec');
    expect(saBanks.find('capitec_business').accountType).toBe('business');
  });
  test('the values the Company page always stored still work', () => {
    for (const v of ['absa', 'fnb', 'nedbank', 'standard', 'capitec', 'investec', 'african', 'other']) expect(saBanks.find(v)).not.toBeNull();
  });
  test('typed names match; unknown names print as typed', () => {
    expect(saBanks.find('FNB').value).toBe('fnb');
    expect(saBanks.find('First National Bank (FNB)')).toBeNull();
    expect(saBanks.label('standard')).toBe('Standard Bank');
    expect(saBanks.label('Some Mutual Bank')).toBe('Some Mutual Bank');
    expect(saBanks.label('other')).toBe('');
    expect(saBanks.label('')).toBe('');
  });
  test('every value and code is unique', () => {
    expect(new Set(saBanks.BANKS.map(b => b.value)).size).toBe(saBanks.BANKS.length);
    const codes = saBanks.BANKS.filter(b => b.code).map(b => b.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(saBanks.isUniversalCode('450105')).toBe(true);
    expect(saBanks.isUniversalCode('632505')).toBe(false);
  });
  test('incomplete details are explained, complete or empty are not', () => {
    expect(saBanks.incompleteWarning('Capitec Business', '1234567890')).toBeNull();
    expect(saBanks.incompleteWarning(null, null)).toBeNull();
    expect(saBanks.incompleteWarning('ABSA', null)).toMatch(/account number/);
    expect(saBanks.incompleteWarning(null, '1234567890')).toMatch(/Choose the bank/);
  });
});

describe('invoice BANKING DETAILS line', () => {
  const base = { trading_name: 'Test Trading', bank_account_holder: 'Test Holder (Pty) Ltd', bank_account_number: '1234567890', bank_branch_code: '450105' };
  test('prints the bank name, not the stored key', () => {
    expect(bankingLine({ ...base, bank_name: 'Capitec Business' })).toBe('Capitec Business   |   Test Holder (Pty) Ltd   |   Acc: 1234567890   |   Branch: 450105');
    expect(bankingLine({ ...base, bank_name: 'standard' })).toMatch(/^Standard Bank /);
  });
  test('nothing prints without a bank or an account number', () => {
    expect(bankingLine({ ...base, bank_name: null })).toBeNull();
    expect(bankingLine({ ...base, bank_name: 'ABSA', bank_account_number: '' })).toBeNull();
    expect(bankingLine({})).toBeNull();
  });
  test('empty parts are left out', () => {
    expect(bankingLine({ bank_name: 'ABSA', bank_account_number: '123', bank_branch_code: null, trading_name: 'T' })).toBe('ABSA   |   T   |   Acc: 123');
  });
});

describe('BANKING DETAILS on invoices, quotes and statements', () => {
  const PDFDocument = require('pdfkit');
  const pdf = require('../modules/accounting/services/invoicePdfService');
  const company = { company_name: 'Test Co (Pty) Ltd', trading_name: 'Test Co', bank_name: 'Capitec Business', bank_account_holder: 'Test Co (Pty) Ltd', bank_account_number: '1234567890', bank_branch_code: '450105' };
  const noBank = { company_name: 'Test Co (Pty) Ltd', trading_name: 'Test Co' };
  const customer = { name: 'Test Customer', email: 'customer@example.com' };
  let texts, spy;
  beforeEach(() => { texts = []; spy = jest.spyOn(PDFDocument.prototype, 'text').mockImplementation(function (t) { texts.push(String(t)); return this; }); });
  afterEach(() => spy.mockRestore());
  const printed = () => texts.join('\n');
  const make = {
    invoice: c => pdf.generateInvoicePdf({ invoice_number: 'INV-0001', date: '2026-12-01', due_date: '2026-12-31', subtotal: 100, vat_amount: 15, total_amount: 115, status: 'sent' },
      [{ description: 'Item', quantity: 1, unit_price: 100, vat_rate: 15, line_total: 115 }], c, customer),
    quote: c => pdf.generateQuotePdf({ quote_number: 'QUO-0001', quote_date: '2026-12-01', expiry_date: '2026-12-31', subtotal_ex_vat: 100, vat_amount: 15, total_inc_vat: 115 },
      [{ description: 'Item', quantity: 1, unit_price: 100, vat_rate: 15, total_inc_vat: 115 }], c, customer),
    statement: c => pdf.generateStatementPdf({ customer, company: c, periodStart: '2026-11-01', periodEnd: '2026-11-30', openingBalance: 0,
      movements: [{ date: '2026-11-05', type: 'invoice', reference: 'INV-0001', amount: 115, runningBalance: 115 }] }),
  };
  const refs = { invoice: 'Reference: INV-0001', quote: 'Reference: QUO-0001', statement: 'Reference: Test Customer' };
  for (const kind of Object.keys(make)) {
    test(`${kind}: printed with its reference when filled in`, async () => {
      await make[kind](company);
      expect(printed()).toContain('BANKING DETAILS');
      expect(printed()).toContain('Capitec Business   |   Test Co (Pty) Ltd   |   Acc: 1234567890   |   Branch: 450105');
      expect(printed()).toContain(refs[kind]);
    });
    test(`${kind}: not printed when not filled in`, async () => {
      await make[kind](noBank);
      expect(printed()).not.toContain('BANKING DETAILS');
    });
  }
  test('a long statement still gets the block (new page when needed)', async () => {
    const movements = Array.from({ length: 60 }, (_, i) => ({ date: '2026-11-05', type: 'invoice', reference: 'INV-' + i, amount: 10, runningBalance: 10 * (i + 1) }));
    await pdf.generateStatementPdf({ customer, company, periodStart: '2026-11-01', periodEnd: '2026-11-30', openingBalance: 0, movements });
    expect(printed()).toContain('BANKING DETAILS');
  });
});

describe('long PDFs (page breaks)', () => {
  const pdf = require('../modules/accounting/services/invoicePdfService');
  const pages = b => (b.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
  const company = { company_name: 'Test Co', bank_name: 'ABSA', bank_account_number: '123', bank_branch_code: '632005' };
  test('a 60-line statement is 2 pages, not one page per line', async () => {
    const movements = Array.from({ length: 60 }, (_, i) => ({ date: '2026-11-05', type: 'invoice', reference: 'INV-' + i, amount: 10, runningBalance: 10 * (i + 1) }));
    const b = await pdf.generateStatementPdf({ customer: { name: 'Test Customer' }, company, periodStart: '2026-11-01', periodEnd: '2026-11-30', openingBalance: 0, movements });
    expect(pages(b)).toBe(2);
  });
  test('a 90-line invoice and quote are 3 pages', async () => {
    const lines = Array.from({ length: 90 }, (_, i) => ({ description: 'Item ' + i, quantity: 1, unit_price: 10, vat_rate: 15, line_total: 11.5, total_inc_vat: 11.5 }));
    const inv = await pdf.generateInvoicePdf({ invoice_number: 'INV-1', date: '2026-12-01', due_date: '2026-12-31', subtotal: 900, vat_amount: 135, total_amount: 1035 }, lines, company, { name: 'Test Customer' });
    const quo = await pdf.generateQuotePdf({ quote_number: 'QUO-1', quote_date: '2026-12-01', expiry_date: '2026-12-31', subtotal_ex_vat: 900, vat_amount: 135, total_inc_vat: 1035 }, lines, company, { name: 'Test Customer' });
    expect(pages(inv)).toBe(3);
    expect(pages(quo)).toBe(3);
  });
});

describe('Company page', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend-accounting', 'company.html'), 'utf8');
  test('inline scripts compile', () => {
    const scripts = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    scripts.forEach(s => expect(() => new Function(s)).not.toThrow());
  });
  test('bank list from the server, branch code fill, kept typed values, warning', () => {
    expect(html).toContain('/api/accounting/company/banks');
    expect(html).toContain('<option value="capitec_business">Capitec Business</option>');
    expect(html).toContain('<option value="business">Business Account</option>');
    expect(html).toMatch(/bankName: bankNameForSave\(\)/);
    expect(html).toContain('setBankValue(data.bankName)');
    expect(html).toContain('(as entered)');
    expect(html).toContain("showAlert(warn, 'warning')");
  });
  test('no banking data goes to browser storage', () => {
    const block = html.slice(html.indexOf('// ── Banks + universal branch codes'), html.indexOf('async function loadCompanies'));
    expect(block).not.toMatch(/localStorage\.setItem|sessionStorage|indexedDB/);
  });
});
