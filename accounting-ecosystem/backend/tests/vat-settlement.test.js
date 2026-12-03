'use strict';

/**
 * VAT page fixes (2026-12-03): payments to / refunds from SARS are not part of the
 * return; refund shown as refund; entries reversed in the same period left out.
 * Fictional account ids and amounts only.
 */

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const fs = require('fs');
const path = require('path');
const { isSettlementJournal, settlementSql } = require('../modules/accounting/services/vatSettlement');
const { sameperiodReversalIds, settlementRow } = require('../modules/accounting/services/vatDetailReportService');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const VAT = { inputId: 10, outputId: 20 };
const BANKS = new Set([90, 91]);

describe('isSettlementJournal', () => {
  test('bank against VAT Output (payment) or VAT Input (refund) = settlement', () => {
    expect(isSettlementJournal([{ account_id: 20 }, { account_id: 90 }], VAT, BANKS)).toBe(true);
    expect(isSettlementJournal([{ account_id: 10 }, { account_id: 91 }], VAT, BANKS)).toBe(true);
    expect(isSettlementJournal([{ account_id: '20' }, { account_id: '90' }], VAT, BANKS)).toBe(true); // bigint as text
  });

  test('anything else in the journal = a real VAT transaction', () => {
    // bank allocation with an expense line
    expect(isSettlementJournal([{ account_id: 10 }, { account_id: 90 }, { account_id: 500 }], VAT, BANKS)).toBe(false);
    // bad-debt relief: VAT against debtors (no bank) still counts
    expect(isSettlementJournal([{ account_id: 10 }, { account_id: 1100 }], VAT, BANKS)).toBe(false);
    // VAT-only journal (no bank) and bank-only journal
    expect(isSettlementJournal([{ account_id: 10 }, { account_id: 20 }], VAT, BANKS)).toBe(false);
    expect(isSettlementJournal([{ account_id: 90 }, { account_id: 91 }], VAT, BANKS)).toBe(false);
    expect(isSettlementJournal([], VAT, BANKS)).toBe(false);
  });

  test('SQL predicate needs bank + VAT and nothing else', () => {
    const sql = settlementSql('$6', '$7');
    expect(sql).toMatch(/JOIN bank_accounts vb1 ON vb1\.ledger_account_id = vs1\.account_id AND vb1\.company_id = j\.company_id/);
    expect(sql).toMatch(/vs2\.account_id IN \(\$6, \$7\)/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM journal_lines vs3/);
  });
});

describe('settlementRow', () => {
  test('payment to SARS on VAT Output', () => {
    const r = settlementRow({ id: 1, date: '2026-10-30', description: 'SARS VAT payment' }, [
      { vat_role: 'output', debit: '1000.00', credit: '0' },
      { vat_role: null, debit: '0', credit: '1000.00' },
    ]);
    expect(r).toMatchObject({ kind: 'payment', amount: 1000, outputVat: 1000, inputVat: 0 });
  });
  test('refund from SARS on VAT Input', () => {
    const r = settlementRow({ id: 2, date: '2026-10-30' }, [
      { vat_role: 'input', debit: '0', credit: '250.50' },
      { vat_role: null, debit: '250.50', credit: '0' },
    ]);
    expect(r).toMatchObject({ kind: 'refund', amount: 250.5, outputVat: 0, inputVat: 250.5 });
  });
});

describe('sameperiodReversalIds', () => {
  const j = (id, status, rev = null) => ({ header: { id, status, reversal_of_journal_id: rev } });
  test('original + reversal both in the period are hidden', () => {
    expect([...sameperiodReversalIds([j(1, 'reversed'), j(2, 'posted', 1), j(3, 'posted')])]).toEqual([1, 2]);
  });
  test('reversal without its original in the period stays (it moves the figures)', () => {
    expect(sameperiodReversalIds([j(2, 'posted', 1), j(3, 'posted')]).size).toBe(0);
  });
  test('original not marked reversed is not hidden', () => {
    expect(sameperiodReversalIds([j(1, 'posted'), j(2, 'posted', 1)]).size).toBe(0);
  });
});

describe('wiring', () => {
  test('headline, out-of-period, sources, causes and category report leave settlements out', () => {
    const rep = read('backend/modules/accounting/services/vatReportService.js');
    expect((rep.match(/AND NOT \$\{settlementSql\(/g) || []).length).toBe(4);
    expect(rep).toMatch(/async calculateSettlements\(/);
    expect(rep).toMatch(/settlements,\s+\/\/ payments to \/ refunds from SARS/);
    expect(read('backend/modules/accounting/services/vatReturnsService.js')).toMatch(/AND NOT \$\{settlementSql\('\$6', '\$7'\)\}/);
    expect(read('backend/modules/accounting/services/vatCategoryReportService.js')).toMatch(/settlementIds\.has\(Number\(line\.journal_id\)\)/);
    const det = read('backend/modules/accounting/services/vatDetailReportService.js');
    expect(det).toMatch(/if \(hiddenIds\.has\(j\.header\.id\)\) continue;/);
    expect(det).toMatch(/if \(isSettlementJournal\(j\.lines, vatIds, bankIds\)\)/);
  });

  test('VAT page: refund titled as refund, tie-out adds settlements back, signed TB', () => {
    const html = read('frontend-accounting/vat.html');
    expect(html).toMatch(/'VAT Payable to SARS' : net < -0\.005 \? 'VAT Refundable by SARS' : 'No VAT due'/);
    expect(html).toMatch(/\+ \(Number\(st\.outputVat\) \|\| 0\)/);
    expect(html).toMatch(/vatOutput = -signed/);
    expect(html).toMatch(/not part of the return<\/h3>/);
  });
});

describe('PDF + Excel downloads', () => {
  const XLSX = require('xlsx');
  const det = require('../modules/accounting/services/vatDetailReportService');
  const blank = () => ({ count: 0, exclusive: 0, vat: 0, inclusive: 0 });
  const report = {
    periodKey: '2026-10', dateFrom: '2026-10-01', dateTo: '2026-10-31', generatedAt: '2026-12-03T08:00:00Z',
    rows: [], warnings: [], notVatRelatedCount: 0, reversedInPeriodCount: 4,
    settlements: [{ date: '2026-10-30', reference: '', description: 'SARS VAT payment', kind: 'payment', amount: 1000 }],
    summary: {
      rate: 15,
      totals: { output_standard: blank(), output_no_vat: blank(), input_standard: blank(), input_no_vat: blank(), vat_adjustment: blank() },
      calculation: { netVat: 0, result: 'nil' }, tieOut: { ties: true }, corrections: { items: [] },
    },
  };

  test('Excel lists the SARS payment and the reversed note', () => {
    const { buildVatDetailWorkbook } = require('../modules/accounting/routes/vat-report');
    const wb = XLSX.read(buildVatDetailWorkbook(report, 'Fictional Co'));
    const text = XLSX.utils.sheet_to_json(wb.Sheets['VAT Detail'], { header: 1 }).map(r => r.join('|')).join('\n');
    expect(text).toContain(det.SETTLEMENT_TITLE);
    expect(text).toMatch(/SARS VAT payment\|Payment to SARS\|\|\|1000/);
    expect(text).toContain('4 entries (2 reversed together');
  });

  test('PDF builds with settlements and reversed note', async () => {
    const { generateVatDetailPdf } = require('../modules/accounting/services/vatDetailPdfService');
    const buf = await generateVatDetailPdf(report, 'Fictional Co');
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
    const src = read('backend/modules/accounting/services/vatDetailPdfService.js');
    expect(src).toMatch(/cell\(settlementKindLabel\(r\.kind\), cols\[3\]\)/);
    expect(src).toMatch(/reversedInPeriodNote\(report\.reversedInPeriodCount\)/);
  });
});
