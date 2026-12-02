/**
 * Insights Phase 8 — owner experience: drill-down adds up to the card, pack
 * automation settings, e-mails without figures. Pure logic; fictional values.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

jest.mock('../modules/accounting/config/database', () => ({ query: jest.fn(), getClient: jest.fn() }));
jest.mock('../config/database', () => ({ supabase: {} }));

const { classifyAccountBalance, buildProfitLossTotals } = require('../modules/accounting/services/profitLossService');
const { _internal: D } = require('../modules/insights/services/drillService');
const { _internal: A, AutomationError } = require('../modules/insights/services/packAutomationService');
const { ownerHeadlines } = require('../modules/insights/services/commentaryService');
const { _internal: O } = require('../modules/insights/services/overviewService');

const accounts = [
  { id: 1, code: '4000', name: 'Sales', type: 'income', sub_type: 'operating_income' },
  { id: 2, code: '4100', name: 'Interest received', type: 'income', sub_type: 'other_income' },
  { id: 3, code: '4200', name: 'Odd income (no sub type)', type: 'income' },
  { id: 4, code: '5000', name: 'Purchases', type: 'expense', sub_type: 'cost_of_sales' },
  { id: 5, code: '6000', name: 'Rent', type: 'expense', sub_type: 'operating_expense' },
  { id: 6, code: '6100', name: 'Misc (no sub type)', type: 'expense' },
  { id: 7, code: '6900', name: 'Depreciation', type: 'expense', sub_type: 'depreciation_amort' },
  { id: 8, code: '7000', name: 'Bank charges & interest', type: 'expense', sub_type: 'finance_cost' },
  { id: 10, code: '1000', name: 'Bank', type: 'asset', reporting_group: 'bank_cash' },
  { id: 11, code: '2010', name: 'Overdraft', type: 'liability', reporting_group: 'bank_cash' },
  { id: 12, code: '1100', name: 'Debtors', type: 'asset', reporting_group: 'debtors' },
  { id: 13, code: '2000', name: 'Creditors', type: 'liability', reporting_group: 'creditors' },
];
const period = { 1: { debit: 0, credit: 90000 }, 2: { debit: 0, credit: 500 }, 3: { debit: 0, credit: 1500 }, 4: { debit: 40000, credit: 1000 },
  5: { debit: 12000, credit: 0 }, 6: { debit: 800, credit: 0 }, 7: { debit: 2000, credit: 0 }, 8: { debit: 300, credit: 0 } };
const upto = { 10: { debit: 70000, credit: 20000 }, 11: { debit: 1000, credit: 9000 }, 12: { debit: 60000, credit: 35000 }, 13: { debit: 10000, credit: 26000 } };

describe('drill-down adds up to the dashboard card (Leo’s own P&L grouping)', () => {
  const totals = buildProfitLossTotals(accounts.filter(a => a.type === 'income' || a.type === 'expense').map(a => classifyAccountBalance(a, period[a.id]))).totals;
  test.each([
    ['revenue', 'operatingIncome'], ['costOfSales', 'costOfSales'], ['grossProfit', 'grossProfit'], ['otherIncome', 'otherIncome'],
    ['operatingExpenses', 'operatingExpenses'], ['depreciation', 'depreciation'], ['financeCosts', 'financeCosts'], ['netProfit', 'netProfit'],
  ])('%s = P&L %s', (line, key) => {
    expect(D.accountsFor(line, accounts, period, upto).total).toBeCloseTo(totals[key], 2);
  });
  test('an income account without a sub type counts as revenue; an expense without one as operating expense', () => {
    expect(D.accountsFor('revenue', accounts, period, upto).accounts.map(a => a.id)).toEqual([1, 3]);
    expect(D.accountsFor('operatingExpenses', accounts, period, upto).accounts.map(a => a.id)).toEqual([5, 6]);
  });
  test('balances: cash nets the overdraft; debtors / creditors as on the cards', () => {
    const bs = accounts.filter(a => a.type === 'asset' || a.type === 'liability');
    const card = O.balanceGroups(bs, upto);
    expect(D.accountsFor('cash', accounts, period, upto).total).toBe(card.cash);           // 50 000 − 8 000
    expect(D.accountsFor('debtors', accounts, period, upto).total).toBe(card.debtors);
    expect(D.accountsFor('creditors', accounts, period, upto).total).toBe(card.creditors);
    expect(D.accountsFor('cash', accounts, period, upto).accounts.find(a => a.id === 11).amount).toBe(-8000);
  });
  test('largest first', () => {
    const r = D.accountsFor('netProfit', accounts, period, upto).accounts;
    expect(Math.abs(r[0].amount)).toBeGreaterThanOrEqual(Math.abs(r[1].amount));
  });
});

describe('pack automation settings', () => {
  test('valid save', () => {
    expect(A.validateAutomation({ auto_draft_enabled: true, auto_draft_day: 3, draft_sections: { finance: true, forecast: true }, owner_summary_enabled: true, owner_summary_day: 7, owner_recipients: 'a@x.co; b@y.co a@x.co' }))
      .toEqual({ auto_draft_enabled: true, auto_draft_day: 3, draft_sections: { finance: true, sales: false, people: false, fleet: false, forecast: true },
        owner_summary_enabled: true, owner_summary_day: 7, owner_recipients: ['a@x.co', 'b@y.co'] });
  });
  test.each([
    [{ auto_draft_day: 0 }], [{ auto_draft_day: 29 }], [{ owner_summary_day: 2.5 }], [{ draft_sections: { finance: false } }],
    [{ draft_sections: { magic: true } }], [{ owner_recipients: ['nope'] }],
  ])('refused: %j', body => { expect(() => A.validateAutomation(body)).toThrow(AutomationError); });
});

describe('e-mails hold no figures', () => {
  const fin = { available: true, kpis: { grossMarginPct: { value: 40, changePts: -3 }, cash: { value: 85000, previous: 100000 } }, budget: { revenue: { budget: 110000, variance: -10000 } } };
  const heads = ownerHeadlines({ finance: fin, raw: { pl: { operatingIncome: 100000, netProfit: 20000 }, prevPl: { operatingIncome: 90000, netProfit: 22000 } },
    kpis: { available: true, items: [{ label: 'Gross margin', status: 'red' }] } });
  test('headlines are directions only', () => {
    expect(heads).toEqual([
      'Revenue was higher than the previous period.',
      'Gross margin was weaker than the previous period.',
      'The business made a profit, weaker than the previous period.',
      'Revenue was below budget.',
      'There was less cash in the bank than at the end of the previous period.',
      'Off target: Gross margin.',
    ]);
    expect(heads.join(' ')).not.toMatch(/\d/);
  });
  test('owner e-mail and draft notice: month + words, no amounts', () => {
    const o = A.renderOwnerSummary('Fictional Bakery', '2026-11', heads, true, 'https://app.example');
    expect(o.subject).toBe('Fictional Bakery: your November 2026 figures are ready');
    expect(o.html + o.text).not.toMatch(/R\s?\d/);
    expect(o.text).toMatch('report pack');
    const d = A.renderDraftNotice('Fictional Bakery', '2026-11', 'https://app.example');
    expect(d.subject).toMatch('draft report pack for November 2026');
    expect(d.html + d.text).not.toMatch(/R\s?\d/);
    expect(d.text).toMatch('Nothing is sent to the owner until you publish');
  });
});
