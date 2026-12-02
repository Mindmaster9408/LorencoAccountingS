/**
 * Insights Phase 4 — saved groups + consolidation. Pure rules + one full
 * consolidation against a mocked Ledger Leo (fictional companies A and B).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';

// ── Fictional books: A (company 1, parent) sells R1 000 + VAT on credit to B (company 2, 60% owned) ──
const mockACC = {
  1: [
    { id: 10, type: 'income', sub_type: 'operating_income', reporting_group: 'operating_income' },
    { id: 11, type: 'expense', sub_type: 'operating_expense', reporting_group: 'admin' },
    { id: 12, type: 'asset', reporting_group: 'bank_cash' },
    { id: 13, type: 'asset', reporting_group: 'debtors' },
    { id: 14, type: 'equity', reporting_group: 'share_capital' },
    { id: 15, type: 'liability', reporting_group: 'vat_liability' },
  ],
  2: [
    { id: 20, type: 'income', sub_type: 'operating_income', reporting_group: 'operating_income' },
    { id: 21, type: 'expense', sub_type: 'cost_of_sales', reporting_group: 'cost_of_sales' },
    { id: 22, type: 'asset', reporting_group: 'bank_cash' },
    { id: 23, type: 'liability', reporting_group: 'creditors' },
    { id: 24, type: 'equity', reporting_group: 'share_capital' },
    { id: 25, type: 'asset', reporting_group: 'vat_asset' },
  ],
};
const mockL = (account_id, debit, credit, date = '2026-11-10') => ({ account_id, debit, credit, date });
const mockLINES = {
  1: [mockL(12, 1000, 0, '2026-01-05'), mockL(14, 0, 1000, '2026-01-05'),            // capital
      mockL(12, 5000, 0), mockL(10, 0, 5000),                                      // outside sale
      mockL(13, 1150, 0), mockL(10, 0, 1000), mockL(15, 0, 150),                       // sale to B (journal 100)
      mockL(11, 500, 0), mockL(12, 0, 500)],                                       // expense
  2: [mockL(22, 2000, 0, '2026-01-05'), mockL(24, 0, 2000, '2026-01-05'),
      mockL(21, 1000, 0), mockL(25, 150, 0), mockL(23, 0, 1150),                       // purchase from A (journal 200)
      mockL(22, 3000, 0), mockL(20, 0, 3000)],
};

jest.mock('../modules/accounting/services/glReportData', () => ({
  fetchAccountBalances: jest.fn(async (companyId, { fromDate, toDate, asOfDate, types }) => {
    const accounts = mockACC[companyId].filter(a => types.includes(a.type));
    const ids = new Set(accounts.map(a => a.id));
    const end = asOfDate || toDate;
    const lines = mockLINES[companyId].filter(l => ids.has(l.account_id) && (!fromDate || l.date >= fromDate) && (!end || l.date <= end));
    return { accounts, lines, journalCount: lines.length ? 1 : 0 };
  }),
  aggregateLines: lines => {
    const m = {};
    for (const l of lines) { m[l.account_id] = m[l.account_id] || { debit: 0, credit: 0 }; m[l.account_id].debit += l.debit; m[l.account_id].credit += l.credit; }
    return m;
  },
  fetchFyStartMonth: jest.fn(async () => 3),
  balanceOf: jest.fn(),
}));
// Phase 7: the consolidation sums per account in the database (financeData.accountSums) —
// mocked from the SAME fictional lines, so the expected group figures below are unchanged.
jest.mock('../modules/insights/services/financeData', () => {
  const add = (m, l) => { m[l.account_id] = m[l.account_id] || { debit: 0, credit: 0 }; m[l.account_id].debit += l.debit; m[l.account_id].credit += l.credit; };
  return {
    accountSums: jest.fn(async (companyId, windows, months) => {
      const ids = new Set(mockACC[companyId].map(a => a.id));
      const lines = mockLINES[companyId].filter(l => ids.has(l.account_id));
      const sums = {};
      for (const [name, w] of Object.entries(windows)) {
        sums[name] = {};
        for (const l of lines) if ((!w.from || l.date >= w.from) && l.date <= w.to) add(sums[name], l);
      }
      const byMonth = {};
      if (months) for (const l of lines) if (l.date >= months.from && l.date <= months.to) add(byMonth[l.date.slice(0, 7)] = byMonth[l.date.slice(0, 7)] || {}, l);
      return { accounts: mockACC[companyId], sums, months: byMonth };
    }),
    financeAggregates: jest.fn(),
  };
});
const mockTABLES = {
  customers: [{ id: 501, company_id: 1, name: 'B Ltd', linked_company_id: 2 }],
  suppliers: [{ id: 601, company_id: 2, name: 'A Ltd', supplier_name: 'A Ltd', linked_company_id: 1 }],
  customer_invoices: [{ company_id: 1, customer_id: 501, journal_id: 100 }],
  customer_credit_notes: [],
  supplier_invoices: [{ company_id: 2, supplier_id: 601, journal_id: 200 }],
  customer_payments: [],
  supplier_payments: [],
};
const mockSupaCalls = [];
jest.mock('../config/database', () => ({
  supabase: { from: table => {
    const calls = [];
    mockSupaCalls.push({ table, calls });
    const c = { then: (res, rej) => Promise.resolve({ data: mockTABLES[table] || [], error: null }).then(res, rej) };
    for (const m of ['select', 'in', 'not', 'eq', 'is', 'neq', 'order', 'limit', 'update', 'delete', 'insert']) c[m] = (...a) => { calls.push([m, ...a]); return c; };
    c.maybeSingle = () => Promise.resolve({ data: null, error: null });
    return c;
  } },
}));
jest.mock('../modules/accounting/config/database', () => ({
  query: jest.fn(async sql => {
    if (sql.includes("reporting_group IN ('debtors','creditors')")) {   // intercompany balances from the GL control lines
      return { rows: [
        { journal_id: 100, company_id: 1, reversal_of_journal_id: null, reporting_group: 'debtors', debit: 1150, credit: 0 },
        { journal_id: 200, company_id: 2, reversal_of_journal_id: null, reporting_group: 'creditors', debit: 0, credit: 1150 },
      ] };
    }
    if (/FROM journals j/.test(sql)) {
      return { rows: [
        { journal_id: 100, company_id: 1, date: '2026-11-10', reversal_of_journal_id: null, account_id: 10, debit: 0, credit: 1000 },
        { journal_id: 200, company_id: 2, date: '2026-11-10', reversal_of_journal_id: null, account_id: 21, debit: 1000, credit: 0 },
      ] };
    }
    return { rows: [] };
  }),
  getClient: jest.fn(),
}));

const C = require('../modules/insights/services/consolidationService');
const admin = require('../modules/insights/services/groupAdminService');
const access = require('../modules/insights/services/groupAccess');
const packs = require('../modules/insights/services/packService');
const { renderGroupPackPdf } = require('../modules/insights/services/packPdf');

const group = { id: 9, name: 'Test Group', parent_company_id: 1, members: [
  { companyId: 1, name: 'A Ltd', ownershipPct: 100, isParent: true },
  { companyId: 2, name: 'B Ltd', ownershipPct: 60, isParent: false },
] };

describe('full consolidation (mocked Leo)', () => {
  let c;
  beforeAll(async () => { c = await C.consolidate(group, '2026-11-01', '2026-11-30'); });
  const pl = k => c.pl.lines.find(l => l.key === k);
  const bsLine = (sec, k) => c.bs.sections.find(s => s.key === sec).lines.find(l => l.key === k);

  test('each company = its own Leo P&L', () => {
    expect(pl('operatingIncome').values).toEqual({ 1: 6000, 2: 3000 });
    expect(pl('netProfit').values).toEqual({ 1: 5500, 2: 2000 });
  });
  test('intercompany sale and purchase are eliminated', () => {
    expect(pl('operatingIncome')).toMatchObject({ own: 9000, elim: -1000, group: 8000 });
    expect(pl('costOfSales')).toMatchObject({ own: 1000, elim: -1000, group: 0 });
    expect(pl('netProfit')).toMatchObject({ own: 7500, elim: 0, group: 7500 });
  });
  test('minority share = 40% of B\'s own profit', () => {
    expect(c.pl.nci).toBe(800);
    expect(c.pl.parentShare).toBe(6700);
  });
  test('intercompany balances eliminated and the group balances', () => {
    expect(bsLine('assets', 'debtors')).toMatchObject({ own: 1150, elim: -1150, group: 0 });
    expect(bsLine('liabilities', 'creditors')).toMatchObject({ own: 1150, elim: -1150, group: 0 });
    expect(c.bs.totals).toEqual({ assets: 10650, liabilities: 150, equity: 10500 });
    expect(c.bs.balanced).toBe(true);
    expect(c.bs.nciEquity).toBe(1600);   // 40% × B's net assets 4 000
  });
  test('intercompany report shows a matched pair', () => {
    expect(c.intercompany.pairs).toEqual([expect.objectContaining({ seller: 1, buyer: 2, sellerPl: 1000, buyerPl: 1000, plDifference: 0, receivable: 1150, payable: 1150, bsDifference: 0 })]);
    expect(c.warnings.some(w => /does not match/.test(w))).toBe(false);
    expect(c.warnings.some(w => /investment/.test(w))).toBe(true);   // reminder: no manual BS elimination yet
  });
  test('group dashboard and ratios use the eliminated figures', () => {
    expect(c.dashboard).toMatchObject({ revenue: 8000, netProfit: 7500, nci: 800, cash: 10500, debtors: 0, creditors: 0 });
    expect(c.dashboard.trend.find(t => t.month === '2026-11')).toEqual({ month: '2026-11', revenue: 8000, netProfit: 7500 });
    expect(c.ratios.find(r => r.key === 'gross_margin_pct').value).toBe(100);
  });
});

describe('pure rules', () => {
  const I = C._internal;
  test('balance-sheet lines', () => {
    expect(I.bsLineOf({ type: 'asset', reporting_group: 'bank_cash' }, 0, 50)).toEqual({ line: 'overdraft', amount: 50 });
    expect(I.bsLineOf({ type: 'asset', reporting_group: 'bank_cash' }, 0, 50, { movement: true })).toEqual({ line: 'cash', amount: -50 });
    expect(I.bsLineOf({ type: 'liability', reporting_group: 'vat_liability' }, 0, 10).line).toBe('other_current_liabilities');
    expect(I.bsLineOf({ type: 'asset', reporting_group: 'fixed_assets' }, 10, 0).line).toBe('ppe');
    expect(I.bsLineOf({ type: 'equity', reporting_group: 'drawings' }, 10, 0)).toEqual({ line: 'reserves', amount: -10 });
  });
  test('manual elimination dates', () => {
    expect(I.manualApplies({ kind: 'pl', date_from: '2026-11-01' }, '2026-11-01', '2026-11-30')).toBe(true);
    expect(I.manualApplies({ kind: 'pl', date_from: '2026-10-01' }, '2026-11-01', '2026-11-30')).toBe(false);
    expect(I.manualApplies({ kind: 'pl', date_from: '2026-10-01' }, '2026-10-15', '2026-11-30')).toBe(true);
    expect(I.manualApplies({ kind: 'bs', date_from: '2026-03-01', date_to: null }, '2026-11-01', '2026-11-30')).toBe(true);
    expect(I.manualApplies({ kind: 'bs', date_from: '2026-03-01', date_to: '2026-10-01' }, '2026-11-01', '2026-11-30')).toBe(false);
    expect(I.manualApplies({ kind: 'bs', date_from: '2026-03-01', date_to: '2026-11-01' }, '2026-11-01', '2026-11-30')).toBe(true);
    expect(I.manualApplies({ kind: 'bs', date_from: '2026-12-01' }, '2026-11-01', '2026-11-30')).toBe(false);
  });
  test('minority share', () => {
    expect(I.minorityShare(1000, 60, false)).toBe(400);
    expect(I.minorityShare(1000, 100, false)).toBe(0);
    expect(I.minorityShare(1000, 50, true)).toBe(0);
  });
  test('members: parent forced to 100%, sane limits', () => {
    const V = admin._internal.validateMembers;
    expect(V([{ companyId: 2, ownershipPct: 60 }], 1)).toEqual([{ companyId: 1, ownershipPct: 100 }, { companyId: 2, ownershipPct: 60 }]);
    expect(V([{ companyId: 1, ownershipPct: 10 }, { companyId: 2, ownershipPct: 60 }], 1)[0].ownershipPct).toBe(100);
    expect(() => V([{ companyId: 2, ownershipPct: 0 }], 1)).toThrow(/Ownership/);
    expect(() => V([{ companyId: 2, ownershipPct: 101 }], 1)).toThrow(/Ownership/);
    expect(() => V([{ companyId: 2, ownershipPct: 50 }, { companyId: 2, ownershipPct: 50 }], 1)).toThrow(/twice/);
    expect(() => V([], 1)).toThrow(/at least one other/);
    expect(() => V(Array.from({ length: 25 }, (_, i) => ({ companyId: i + 2, ownershipPct: 50 })), 1)).toThrow(/at most 25/);
  });
  test('eliminations must balance and use group companies', () => {
    const V = admin._internal.validateElimination;
    const ok = { kind: 'pl', description: 'Mgmt fee', month: '2026-11', lines: [{ companyId: 1, accountId: 10, debit: 100 }, { companyId: 2, accountId: 21, credit: 100 }] };
    expect(V(ok, [1, 2])).toMatchObject({ kind: 'pl', dateFrom: '2026-11-01', dateTo: null });
    expect(() => V({ ...ok, lines: [ok.lines[0], { ...ok.lines[1], credit: 90 }] }, [1, 2])).toThrow(/does not balance/);
    expect(() => V({ ...ok, lines: [ok.lines[0], { ...ok.lines[1], companyId: 3 }] }, [1, 2])).toThrow(/company in the group/);
    expect(() => V({ ...ok, toMonth: '2026-12' }, [1, 2])).toThrow(/one month/);
    expect(() => V({ ...ok, lines: [ok.lines[0]] }, [1, 2])).toThrow(/2–50 lines/);
    expect(() => V({ ...ok, lines: [{ companyId: 1, accountId: 10, debit: 5, credit: 5 }, ok.lines[1]] }, [1, 2])).toThrow(/either a debit or a credit/);
    expect(V({ ...ok, kind: 'bs', toMonth: '2027-02' }, [1, 2]).dateTo).toBe('2027-02-01');
  });
  test('who may see / manage a group', () => {
    const A = access._internal;
    expect(A.canViewWith('owner_viewer')).toBe(true);
    expect(A.canViewWith('store_manager')).toBe(false);
    expect(A.canManageWith('accountant', false)).toBe(true);
    expect(A.canManageWith('business_owner', false)).toBe(false);   // a client's own owner reads only
    expect(A.canManageWith('business_owner', true)).toBe(true);     // practice owner via the practice
    expect(A.canManageWith('owner_viewer', true)).toBe(false);
    expect(A.passesGates({ is_active: true, modules_enabled: ['insights'] }, null, null)).toBe(true);
    expect(A.passesGates({ is_active: true, modules_enabled: ['accounting'] }, null, null)).toBe(false);
    expect(A.passesGates({ is_active: true, modules_enabled: ['insights'] }, ['payroll'], null)).toBe(false);
  });
});

describe('company packs and group packs never mix', () => {
  test('company calls filter group_id IS NULL, group calls group_id = id', async () => {
    mockSupaCalls.length = 0;
    await packs.listPacks(5, { includeDrafts: true });
    expect(mockSupaCalls[0].calls).toContainEqual(['is', 'group_id', null]);
    mockSupaCalls.length = 0;
    await packs.listPacks(5, { includeDrafts: true, groupId: 9 });
    expect(mockSupaCalls[0].calls).toContainEqual(['eq', 'group_id', 9]);
  });
});

describe('group pack PDF', () => {
  test('renders from a frozen consolidation', async () => {
    const snapshot = await C.consolidate(group, '2026-11-01', '2026-11-30');
    const buf = await renderGroupPackPdf({ pack: { title: 'Group pack', status: 'withdrawn', period_from: '2026-11-01', period_to: '2026-11-30',
      published_at: '2026-12-01T08:00:00Z', published_by_name: 'Test', withdrawn_at: '2026-12-02T08:00:00Z', withdraw_reason: 'Test', summary: 'Good month', section_notes: { finance: 'Note' }, snapshot }, groupName: 'Test Group' });
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
  });
});
