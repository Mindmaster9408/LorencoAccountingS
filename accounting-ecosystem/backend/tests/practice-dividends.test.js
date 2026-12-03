'use strict';

/**
 * Firmflow dividends + Dividends Tax (2026-12-03, migration 207). Fictional names/amounts.
 */

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (q, r, n) => n(), requireCompany: (q, r, n) => n() }));
jest.mock('../middleware/audit', () => ({ auditFromReq: jest.fn() }));

const fs = require('fs');
const path = require('path');
const tax = require('../modules/practice/lib/dividend-tax');
const { stepUpdate, UNDO_CLEARS } = require('../modules/practice/dividends');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('rates and due date', () => {
  test('rate by payment date: 15% from 1 Apr 2012, 20% from 22 Feb 2017; STC before', () => {
    expect(tax.standardRate('2026-10-31')).toBe(20);
    expect(tax.standardRate('2017-02-22')).toBe(20);
    expect(tax.standardRate('2017-02-21')).toBe(15);
    expect(tax.standardRate('2012-04-01')).toBe(15);
    expect(() => tax.standardRate('2012-03-31')).toThrow(/STC/);
    expect(() => tax.standardRate('31/10/2026')).toThrow(/YYYY-MM-DD/);
  });

  test('due = last day of the month after payment (incl. year-end and leap year)', () => {
    expect(tax.dueDate('2026-10-15')).toBe('2026-11-30');
    expect(tax.dueDate('2026-12-01')).toBe('2027-01-31');
    expect(tax.dueDate('2028-01-31')).toBe('2028-02-29');
    expect(tax.dueDate('2026-01-31')).toBe('2026-02-28');
  });
});

describe('calculate', () => {
  test('individual + trust taxed at 20%, SA company exempt; totals add up', () => {
    const r = tax.calculate(100000, '2026-11-15', [
      { shareholder_name: 'Person A', shareholder_type: 'individual', percentage: 50 },
      { shareholder_name: 'Family Trust', shareholder_type: 'trust', percentage: 30 },
      { shareholder_name: 'Holdco (Pty) Ltd', shareholder_type: 'company', percentage: 20, declaration_received: true },
    ]);
    expect(r.standardRate).toBe(20);
    expect(r.dueDate).toBe('2026-12-31');
    expect(r.lines.map(l => [l.gross_amount, l.tax_amount, l.net_amount])).toEqual([[50000, 10000, 40000], [30000, 6000, 24000], [20000, 0, 20000]]);
    expect(r.lines[2]).toMatchObject({ treatment: 'exempt', tax_rate: 0 });
    expect(r.lines[2].exemption_reason).toMatch(/s64F/);
    expect(r.totalTax).toBe(16000);
    expect(r.totalNet).toBe(84000);
    expect(r.warnings).toEqual([]);
  });

  test('rounding difference goes to the largest line so lines add up exactly', () => {
    const r = tax.calculate(1000, '2026-11-15', [
      { shareholder_name: 'A', shareholder_type: 'individual', percentage: 33.3333 },
      { shareholder_name: 'B', shareholder_type: 'individual', percentage: 33.3333 },
      { shareholder_name: 'C', shareholder_type: 'individual', percentage: 33.3334 },
    ]);
    const sum = r.lines.reduce((s, l) => s + l.gross_amount, 0);
    expect(Math.round(sum * 100) / 100).toBe(1000);
    expect(Math.round((r.totalTax + r.totalNet) * 100) / 100).toBe(1000);
  });

  test('reduced treaty rate needs a rate below standard and a reason', () => {
    const ok = tax.calculate(10000, '2026-11-15', [
      { shareholder_name: 'Foreign Co', shareholder_type: 'company', percentage: 100, treatment: 'reduced', tax_rate: 5, exemption_reason: 'DTA 5%' },
    ]);
    expect(ok.lines[0]).toMatchObject({ tax_rate: 5, tax_amount: 500, net_amount: 9500 });
    expect(ok.warnings[0]).toMatch(/declaration/);
    expect(() => tax.calculate(10000, '2026-11-15', [{ shareholder_name: 'X', shareholder_type: 'other', percentage: 100, treatment: 'reduced', tax_rate: 20, exemption_reason: 'r' }])).toThrow(/below 20%/);
    expect(() => tax.calculate(10000, '2026-11-15', [{ shareholder_name: 'X', shareholder_type: 'other', percentage: 100, treatment: 'reduced', tax_rate: 5 }])).toThrow(/reason/);
    expect(() => tax.calculate(10000, '2026-11-15', [{ shareholder_name: 'X', shareholder_type: 'individual', percentage: 100, treatment: 'exempt' }])).toThrow(/reason/);
  });

  test('refuses bad input', () => {
    const one = [{ shareholder_name: 'A', shareholder_type: 'individual', percentage: 100 }];
    expect(() => tax.calculate(0, '2026-11-15', one)).toThrow(/more than R 0,00/);
    expect(() => tax.calculate(100, '2026-11-15', [])).toThrow(/at least one shareholder/);
    expect(() => tax.calculate(100, '2026-11-15', [{ ...one[0], percentage: 90 }])).toThrow(/add up to 90%/);
    expect(() => tax.calculate(100, '2026-11-15', [{ ...one[0], shareholder_name: ' ' }])).toThrow(/name is required/);
    expect(() => tax.calculate(100, '2026-11-15', [{ ...one[0], shareholder_type: 'partnership' }])).toThrow(/type must be/);
  });

  test('register → lines: active shareholders with a percentage only', () => {
    expect(tax.linesFromShareholders([
      { id: 1, shareholder_name: 'A', shareholder_type: 'individual', percentage: '60', status: 'active' },
      { id: 2, shareholder_name: 'B', shareholder_type: 'company', percentage: '40', status: 'active' },
      { id: 3, shareholder_name: 'Old', shareholder_type: 'individual', percentage: '10', status: 'transferred' },
      { id: 4, shareholder_name: 'NoPct', shareholder_type: 'trust', percentage: null, status: 'active' },
    ])).toEqual([
      { shareholder_id: 1, shareholder_name: 'A', shareholder_type: 'individual', percentage: 60 },
      { shareholder_id: 2, shareholder_name: 'B', shareholder_type: 'company', percentage: 40 },
    ]);
  });
});

describe('cycle steps', () => {
  const row = { declaration_date: '2026-11-01', standard_rate: 20, total_tax: '1000.00' };
  test('order and back', () => {
    expect(tax.nextStep('declared')).toBe('resolution_signed');
    expect(tax.nextStep('tax_paid')).toBe('completed');
    expect(tax.nextStep('completed')).toBeNull();
    expect(tax.prevStep('declared')).toBeNull();
    expect(tax.prevStep('return_submitted')).toBe('paid_to_shareholders');
  });

  test('paid: moves the due date; blocks missing declarations until confirmed', () => {
    const lines = [{ shareholder_name: 'Holdco', treatment: 'exempt', declaration_received: false }];
    expect(() => stepUpdate('paid_to_shareholders', { date: '2026-11-20' }, row, lines)).toThrow(/declaration/);
    expect(stepUpdate('paid_to_shareholders', { date: '2026-11-20', confirm_without_declarations: true }, row, lines))
      .toEqual({ paid_date: '2026-11-20', payment_date: '2026-11-20', due_date: '2026-12-31' });
    expect(() => stepUpdate('paid_to_shareholders', { date: '2026-10-01' }, row, [])).toThrow(/before the declaration/);
  });

  test('tax paid: amount defaults to the tax; a difference needs confirmation', () => {
    expect(stepUpdate('tax_paid', { date: '2026-12-10' }, row, [])).toMatchObject({ tax_paid_amount: 1000 });
    expect(() => stepUpdate('tax_paid', { date: '2026-12-10', amount: 900 }, row, [])).toThrow(/Confirm/);
    expect(stepUpdate('tax_paid', { date: '2026-12-10', amount: 900, confirm_difference: true }, row, [])).toMatchObject({ tax_paid_amount: 900 });
    expect(() => stepUpdate('return_submitted', {}, row, [])).toThrow(/required/);
  });

  test('undo clears what the step set', () => {
    expect(UNDO_CLEARS.tax_paid).toEqual(['tax_paid_date', 'tax_paid_amount', 'tax_payment_reference']);
    expect(UNDO_CLEARS.paid_to_shareholders).toEqual(['paid_date']);
  });
});

describe('wiring', () => {
  test('migration 207: tables, checks, tenant trigger', () => {
    const sql = read('backend/config/migrations/207_practice_dividends.sql');
    for (const t of ['practice_dividends', 'practice_dividend_lines', 'practice_dividend_events']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
      expect(sql).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).toMatch(/CHECK \(round\(total_tax \+ total_net, 2\) = total_amount\)/);
    expect(sql).toMatch(/CHECK \(treatment <> 'exempt'  OR exemption_reason IS NOT NULL\)/);
    expect(sql).toMatch(/practice_dividend_line_company_check/);
  });

  test('routes mounted, transactional writes, company-scoped, nothing posted in Leo', () => {
    expect(read('backend/modules/practice/index.js')).toMatch(/router\.use\('\/dividends', dividendsRouter\)/);
    const src = read('backend/modules/practice/dividends.js');
    expect((src.match(/await client\.query\('BEGIN'\)/g) || []).length).toBe(5);   // declare, change, step, undo, cancel
    expect(src).toMatch(/WHERE d\.id = \$1 AND d\.company_id = \$2/);
    expect(src).not.toMatch(/journals|journal_lines|createJournal/);
  });

  test('page: nav entry, no browser storage', () => {
    expect(read('backend/frontend-practice/js/layout.js')).toMatch(/key: 'dividends'.*\/practice\/dividends\.html/);
    const js = read('backend/frontend-practice/js/dividends.js');
    expect(js).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    expect(read('backend/frontend-practice/dividends.html')).toMatch(/LAYOUT\.init\('dividends'\)/);
  });
});

describe('Phase 2 — check against Ledger Leo (pure)', () => {
  const recon = require('../modules/practice/lib/dividend-leo-recon');
  const PAY = 26, DT = 27, BANK = 90;
  const ids = { payableId: PAY, dtId: DT, bankIds: new Set([BANK]) };
  const div = { status: 'tax_paid', declaration_date: '2026-11-01', payment_date: '2026-11-15', paid_date: '2026-11-15',
    due_date: '2026-12-31', total_amount: 100000, total_tax: 16000, total_net: 84000, tax_paid_amount: 16000 };
  const line = (id, date, account_id, debit, credit, extra) => ({ id, date, reference: 'J' + id, description: 'x', status: 'posted', account_id, debit, credit, ...(extra || {}) });
  const books = [
    // declare: Dr retained earnings 100 000 / Cr dividends payable 84 000 + Cr dividends tax payable 16 000
    line(1, '2026-11-01', 3100, 100000, 0), line(1, '2026-11-01', PAY, 0, 84000), line(1, '2026-11-01', DT, 0, 16000),
    // pay shareholders from the bank
    line(2, '2026-11-15', PAY, 84000, 0), line(2, '2026-11-15', BANK, 0, 84000),
    // pay SARS
    line(3, '2026-12-20', DT, 16000, 0), line(3, '2026-12-20', BANK, 0, 16000),
  ];

  test('everything booked → reconciled', () => {
    const r = recon.evaluate(div, recon.summariseJournals(books, ids), [], ids);
    expect(r.overall).toBe('reconciled');
    expect(r.checks.declared).toMatchObject({ status: 'match', found: 100000 });
    expect(r.checks.paid).toMatchObject({ status: 'match', found: 84000 });
    expect(r.checks.tax_paid).toMatchObject({ status: 'match', found: 16000 });
  });

  test('gross booked to payable, tax split off at payment — still agrees', () => {
    const b = [
      line(1, '2026-11-01', 3100, 100000, 0), line(1, '2026-11-01', PAY, 0, 100000),
      line(2, '2026-11-15', PAY, 100000, 0), line(2, '2026-11-15', BANK, 0, 84000), line(2, '2026-11-15', DT, 0, 16000),
      line(3, '2026-12-20', DT, 16000, 0), line(3, '2026-12-20', BANK, 0, 16000),
    ];
    const r = recon.evaluate(div, recon.summariseJournals(b, ids), [], ids);
    expect(r.overall).toBe('reconciled');
  });

  test('tax not paid yet in the books → missing (step reached) / waiting (not reached)', () => {
    const b = books.filter(l => l.id !== 3);
    expect(recon.evaluate(div, recon.summariseJournals(b, ids), [], ids).checks.tax_paid.status).toBe('missing');
    expect(recon.evaluate({ ...div, status: 'return_submitted' }, recon.summariseJournals(b, ids), [], ids).checks.tax_paid.status).toBe('waiting');
  });

  test('wrong amount → difference; reversed entry drops out', () => {
    const b = books.map(l => (l.id === 2 && l.account_id === BANK ? { ...l, credit: 80000 } : l.id === 2 ? { ...l, debit: 80000 } : l));
    const r = recon.evaluate(div, recon.summariseJournals(b, ids), [], ids);
    expect(r.checks.paid).toMatchObject({ status: 'difference', difference: -4000 });
    expect(r.overall).toBe('attention');
    const rev = [...books, line(4, '2026-11-16', PAY, 0, 84000, { status: 'posted', reversal_of_journal_id: 2 }), line(4, '2026-11-16', BANK, 84000, 0, { reversal_of_journal_id: 2 })]
      .map(l => (l.id === 2 ? { ...l, status: 'reversed' } : l));
    expect(recon.evaluate(div, recon.summariseJournals(rev, ids), [], ids).checks.paid.status).toBe('missing');
  });

  test('no roles set → declared "not set up", bank lines by description are only "possible"', () => {
    const none = { payableId: null, dtId: null, bankIds: new Set([BANK]) };
    const fb = recon.summariseJournals([
      { ...line(5, '2026-11-15', 500, 84000, 0), description: 'Dividend payment shareholders' }, { ...line(5, '2026-11-15', BANK, 0, 84000), description: 'Dividend payment shareholders' },
      { ...line(6, '2026-12-20', 501, 16000, 0), description: 'SARS dividends tax DTR01' }, { ...line(6, '2026-12-20', BANK, 0, 16000), description: 'SARS dividends tax DTR01' },
    ], none);
    const r = recon.evaluate(div, [], fb, none);
    expect(r.checks.declared.status).toBe('not_set_up');
    expect(r.checks.paid).toMatchObject({ status: 'possible', found: 84000, by_description: true });
    expect(r.checks.tax_paid).toMatchObject({ status: 'possible', found: 16000 });
    expect(r.overall).toBe('partial');
  });

  test('all exempt → tax check not needed', () => {
    const r = recon.evaluate({ ...div, total_tax: 0, total_net: 100000, tax_paid_amount: 0 }, [], [], ids);
    expect(r.checks.tax_paid.status).toBe('not_needed');
  });

  test('wiring: optional roles, migration 208, route, no writes', () => {
    const roles = require('../modules/accounting/services/accountRoles');
    expect(roles.ROLES.dividends_payable).toMatchObject({ code: '2600', type: 'liability', optional: true });
    const d = roles.decideRoles([], []);
    expect(d.warnings.some(w => /Dividends/.test(w))).toBe(false);     // optional → no warning
    expect(d.warnings.some(w => /VAT Input/.test(w))).toBe(true);
    expect(read('backend/config/migrations/208_account_roles_dividends.sql')).toMatch(/'dividends_payable', 'dividends_tax_payable'/);
    expect(read('backend/modules/practice/dividends.js')).toMatch(/router\.get\('\/:id\/leo-recon'/);
    const src = read('backend/modules/practice/lib/dividend-leo-recon.js');
    expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    expect(src).toMatch(/isOwnerRole\(m\.role\)/);
    expect(src).toMatch(/Number\(link\.company_id\) !== Number\(practiceId\)/);
  });
});
