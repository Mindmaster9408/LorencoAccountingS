/**
 * Historical customer / supplier documents (migration 209) — pure logic.
 * Parsing, validation, FIFO open items, statement assembly, template round-trip.
 * Fictional data only.
 */
jest.mock('../config/database', () => ({ supabase: {} }));

const XLSX = require('xlsx');
const H = require('../modules/accounting/services/historicalPartyDocs');
const { assembleStatement, movementLabel } = require('../modules/accounting/services/partyStatement');

function workbook(sheets) {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
const HDR = ['Code', 'Name', 'Date', 'Type', 'Reference', 'Description', 'Amount', 'Due date (optional)'];

describe('parseDate', () => {
  test('ISO, slashes, SA day-first and Excel serials', () => {
    expect(H.parseDate('2024-03-15')).toBe('2024-03-15');
    expect(H.parseDate('2024/3/5')).toBe('2024-03-05');
    expect(H.parseDate('15/03/2024')).toBe('2024-03-15');
    expect(H.parseDate('05-03-2024')).toBe('2024-03-05');
    expect(H.parseDate(45366)).toBe('2024-03-15'); // Excel serial
  });
  test('rejects impossible / ambiguous text', () => {
    expect(H.parseDate('2024-02-30')).toBeNull();
    expect(H.parseDate('31/31/2024')).toBeNull();
    expect(H.parseDate('March 2024')).toBeNull();
    expect(H.parseDate('')).toBeNull();
    expect(H.parseDate(null)).toBeNull();
  });
});

describe('parseAmount', () => {
  test('numbers and SA / international text formats', () => {
    expect(H.parseAmount(1150)).toBe(1150);
    expect(H.parseAmount('1 234,50')).toBe(1234.5);
    expect(H.parseAmount('1,234.50')).toBe(1234.5);
    expect(H.parseAmount('R 1 000.00')).toBe(1000);
    expect(H.parseAmount('(500.00)')).toBe(-500);
    expect(H.parseAmount('-45,5')).toBe(-45.5);
    expect(H.parseAmount('1.234,56')).toBe(1234.56);
  });
  test('rejects text', () => {
    expect(H.parseAmount('abc')).toBeNull();
    expect(H.parseAmount('')).toBeNull();
  });
});

describe('normaliseType', () => {
  test('English + Afrikaans aliases', () => {
    expect(H.normaliseType('Invoice')).toBe('invoice');
    expect(H.normaliseType('faktuur')).toBe('invoice');
    expect(H.normaliseType('Payment')).toBe('receipt');
    expect(H.normaliseType('Ontvangste')).toBe('receipt');
    expect(H.normaliseType('Credit Note')).toBe('credit_note');
    expect(H.normaliseType('Kredietnota')).toBe('credit_note');
    expect(H.normaliseType('Journal')).toBe('adjustment');
    expect(H.normaliseType('Aanpassing')).toBe('adjustment');
    expect(H.normaliseType('Quote')).toBeNull();
  });
});

describe('validateRows', () => {
  const row = (o) => ({ row: 2, code: 'C001', name: 'Fiktief BK', date: '2024-03-15', type: 'Invoice', reference: 'INV1', description: null, amount: 100, due_date: null, ...o });

  test('signs: invoice +, receipt / credit note −, adjustment as given', () => {
    const v = H.validateRows([
      row({ row: 2 }),
      row({ row: 3, type: 'Receipt', amount: 40 }),
      row({ row: 4, type: 'Credit note', amount: -10 }),      // negative given → still a reduction
      row({ row: 5, type: 'Adjustment', amount: -5 }),
      row({ row: 6, type: 'Adjustment', amount: 7 }),
    ], '2025-02-28');
    expect(v.errors).toEqual([]);
    expect(v.docs.map(d => d.amount)).toEqual([100, -40, -10, -5, 7]);
  });

  test('errors: after cutover, bad date, bad type, zero, negative invoice, no party', () => {
    const v = H.validateRows([
      row({ row: 2, date: '2025-03-01' }),
      row({ row: 3, date: '2024-13-01' }),
      row({ row: 4, type: 'Quote' }),
      row({ row: 5, amount: 0 }),
      row({ row: 6, amount: -100 }),
      row({ row: 7, code: null, name: null }),
      row({ row: 8, due_date: 'soon' }),
    ], '2025-02-28');
    expect(v.docs).toHaveLength(0);
    expect(v.errors.map(e => e.row)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(v.errors[0].message).toMatch(/after the cutover date/);
  });

  test('duplicate rows and code with two names are warnings, not errors', () => {
    const v = H.validateRows([row({ row: 2 }), row({ row: 3 }), row({ row: 4, name: 'Ander Naam', reference: 'INV2' })], '2025-02-28');
    expect(v.errors).toEqual([]);
    expect(v.docs).toHaveLength(3);
    expect(v.warnings.some(w => /duplicate of row 2/.test(w))).toBe(true);
    expect(v.warnings.some(w => /also appears with the name/.test(w))).toBe(true);
  });

  test('party key: code wins, name used without code', () => {
    const v = H.validateRows([row({ row: 2, code: ' c001 ' }), row({ row: 3, code: null, name: 'Fiktief  BK' })], '2025-02-28');
    expect(v.docs[0].partyKey).toBe('c:c001');
    expect(v.docs[1].partyKey).toBe('n:fiktief bk');
  });
});

describe('computeOpenItems (FIFO)', () => {
  const d = (date, type, amount, id) => ({ date, type, amount, id });

  test('receipts settle the oldest invoice first', () => {
    const r = H.computeOpenItems([
      d('2024-01-10', 'invoice', 1000, 1), d('2024-02-10', 'invoice', 500, 2), d('2024-03-01', 'receipt', -1200, 3),
    ]);
    expect(r.open).toHaveLength(1);
    expect(r.open[0].id).toBe(2);
    expect(r.open[0].remaining).toBe(300);
    expect(r.balance).toBe(300);
    expect(r.unappliedCredit).toBe(0);
  });

  test('overpayment becomes unapplied credit, then settles a later invoice', () => {
    let r = H.computeOpenItems([d('2024-01-10', 'invoice', 100, 1), d('2024-01-20', 'receipt', -150, 2)]);
    expect(r.open).toHaveLength(0);
    expect(r.unappliedCredit).toBe(50);
    expect(r.balance).toBe(-50);
    r = H.computeOpenItems([d('2024-01-10', 'invoice', 100, 1), d('2024-01-20', 'receipt', -150, 2), d('2024-02-01', 'invoice', 80, 3)]);
    expect(r.unappliedCredit).toBe(0);
    expect(r.open[0].remaining).toBe(30);
    expect(r.balance).toBe(30);
  });

  test('live unallocated receipts after cutover settle remaining history; leftover reported, not applied', () => {
    const r = H.computeOpenItems(
      [d('2024-01-10', 'invoice', 1000, 1), d('2024-02-10', 'invoice', 500, 2)],
      [{ date: '2025-03-05', amount: 1200 }, { date: '2025-03-20', amount: 600 }]);
    expect(r.open).toHaveLength(0);
    expect(r.consumedByLive).toBe(1500);
    expect(r.liveCreditLeft).toBe(300);
    expect(r.balance).toBe(0);
  });

  test('balance always = Σ amounts − consumedByLive (property check)', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
    const types = ['invoice', 'receipt', 'credit_note', 'adjustment'];
    for (let n = 0; n < 200; n++) {
      const docs = Array.from({ length: 1 + Math.floor(rnd() * 12) }, (_, i) => {
        const type = types[Math.floor(rnd() * 4)];
        const a = Math.round(rnd() * 100000) / 100 + 0.01;
        const amount = type === 'invoice' ? a : type === 'adjustment' ? (rnd() < 0.5 ? a : -a) : -a;
        return d(`2024-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}`, type, amount, i + 1);
      });
      const live = rnd() < 0.5 ? [{ date: '2025-04-01', amount: Math.round(rnd() * 50000) / 100 }] : [];
      const r = H.computeOpenItems(docs, live);
      const sum = docs.reduce((s, x) => s + x.amount, 0);
      expect(Math.abs(r.balance - (sum - r.consumedByLive))).toBeLessThan(0.011);
      expect(r.open.every(i => i.remaining > 0)).toBe(true);
      expect(r.unappliedCredit === 0 || r.open.length === 0).toBe(true);
    }
  });
});

describe('ageBucket', () => {
  test('same buckets as the live aged reports', () => {
    expect(H.ageBucket('2025-03-01', '2025-03-01')).toBe('current');
    expect(H.ageBucket('2025-02-01', '2025-03-01')).toBe('days30');
    expect(H.ageBucket('2025-01-15', '2025-03-01')).toBe('days60');
    expect(H.ageBucket('2024-12-15', '2025-03-01')).toBe('days90');
    expect(H.ageBucket('2021-03-01', '2025-03-01')).toBe('days90plus');
  });
});

describe('parseWorkbook', () => {
  test('reads Customers + Suppliers sheets, ignores Instructions, Afrikaans sheet names accepted', () => {
    const buf = workbook({
      Instructions: [['anything'], HDR, ['X', 'Y', '2024-01-01', 'Invoice', '', '', 999]],
      Klante: [HDR, ['C001', 'Fiktief BK', '2024-03-15', 'Invoice', 'INV1', '', 100], [], ['C001', 'Fiktief BK', 45366, 'Receipt', 'EFT', '', 100]],
      Suppliers: [HDR],
    });
    const p = H.parseWorkbook(buf);
    expect(p.errors).toEqual([]);
    expect(p.customer.rows).toHaveLength(2);
    expect(p.customer.rows[1].row).toBe(4); // blank row skipped, Excel row numbers kept
    expect(p.supplier.rows).toHaveLength(0);
  });

  test('missing columns and missing sheets are reported', () => {
    let p = H.parseWorkbook(workbook({ Customers: [['Code', 'Date', 'Amount']] }));
    expect(p.customer.errors[0].message).toMatch(/Missing column\(s\): type/);
    p = H.parseWorkbook(workbook({ Sheet1: [HDR] }));
    expect(p.errors[0]).toMatch(/No "Customers" or "Suppliers" sheet/);
    p = H.parseWorkbook(Buffer.from('not a workbook at all \u0000\u0001'));
    expect(p.customer).toBeNull();
  });

  test('the template parses back to empty sheets with no errors', () => {
    const p = H.parseWorkbook(H.buildTemplate());
    expect(p.errors).toEqual([]);
    expect(p.customer.rows).toHaveLength(0);
    expect(p.supplier.rows).toHaveLength(0);
    expect(p.customer.errors).toEqual([]);
  });
});

describe('assembleStatement with historical documents', () => {
  test('historical + live in one running balance, historical flagged, receipts as payments', () => {
    const s = assembleStatement({
      historical: [
        { date: '2021-03-15', type: 'invoice', reference: 'OLD1', amount: 1000 },
        { date: '2021-04-10', type: 'receipt', reference: 'EFT', amount: -1000 },
        { date: '2025-02-20', type: 'invoice', reference: 'OLD2', amount: 500 },
        { date: '2025-02-28', type: 'adjustment', reference: null, description: 'Interest', amount: 20 },
      ],
      invoices: [{ date: '2025-03-10', invoice_number: 'INV-1', total_amount: '230' }],
      payments: [{ id: 9, payment_date: '2025-03-20', amount: '520', reference: 'EFT2' }],
      creditNotes: [],
    }, '2021-03-01', '2025-03-31');
    expect(s.openingBalance).toBe(0);
    expect(s.movements.map(m => m.type)).toEqual(['invoice', 'payment', 'invoice', 'adjustment', 'invoice', 'payment']);
    expect(s.movements.filter(m => m.historical)).toHaveLength(4);
    expect(s.movements[3].reference).toBe('Interest');
    expect(s.closingBalance).toBe(230);
    expect(movementLabel('adjustment')).toBe('Adjustment');
  });

  test('history before the period start lands in the opening balance', () => {
    const s = assembleStatement({
      historical: [{ date: '2024-06-01', type: 'invoice', reference: 'OLD', amount: 700 }],
      invoices: [], payments: [], creditNotes: [],
    }, '2025-03-01', '2025-03-31');
    expect(s.openingBalance).toBe(700);
    expect(s.movements).toHaveLength(0);
    expect(s.closingBalance).toBe(700);
  });

  test('no history → identical to before', () => {
    const input = { invoices: [{ date: '2025-03-10', invoice_number: 'I', total_amount: '100' }], payments: [], creditNotes: [] };
    expect(assembleStatement(input, '2025-03-01', '2025-03-31')).toEqual(assembleStatement({ ...input, historical: [] }, '2025-03-01', '2025-03-31'));
  });
});
