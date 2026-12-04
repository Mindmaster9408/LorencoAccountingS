/**
 * Stockton → Ledger Leo daily stock journal (2026-12-04, migration 212) — the pure
 * accounting core: direction, category and the journal lines. The DB path is covered
 * by scripts/e2e/stockton_leo_link_e2e.js (company 51).
 */
const L = require('../modules/inventory/services/leoLinkService');
const { ROLES } = require('../modules/accounting/services/accountRoles');

const ACC = { inventory: 1, grni: 2, cogs: 3, adjustment: 4 };
const mv = (source_type, prev, next, total_cost, movement_type = 'in') =>
  ({ source_type, previous_stock: prev, running_qty: next, total_cost, movement_type });
const sum = (lines, side) => Math.round(lines.reduce((t, l) => t + l[side], 0) * 100) / 100;

describe('direction', () => {
  test('from stock before/after (qty is stored unsigned)', () => {
    expect(L.directionOf(mv('po_receive', 0, 100, 1))).toBe('in');
    expect(L.directionOf(mv('sales_order', 100, 60, 1, 'out'))).toBe('out');
  });
  test('falls back to the movement type when before/after is missing', () => {
    expect(L.directionOf({ movement_type: 'count_adjustment_out' })).toBe('out');
    expect(L.directionOf({ movement_type: 'return' })).toBe('in');
    expect(L.directionOf({ movement_type: 'transfer' })).toBeNull();
  });
});

describe('category', () => {
  test.each([
    ['po_receive', 'receipt'], ['quick_receive', 'receipt'], ['sales_order', 'sale'],
    ['wo_issue', 'production'], ['wo_complete', 'production'], ['stock_count', 'adjustment'],
    ['manual', 'adjustment'], ['asset_service', 'adjustment'], [null, 'adjustment'],
    ['warehouse_transfer', 'transfer'],
  ])('%s → %s', (src, cat) => expect(L.categoryOf({ source_type: src, movement_type: 'in' })).toBe(cat));
  test('a transfer movement type is a transfer whatever the source', () => {
    expect(L.categoryOf({ source_type: 'manual', movement_type: 'transfer' })).toBe('transfer');
  });
});

describe('journal lines', () => {
  test('receipt: Dr Inventory / Cr GRNI', () => {
    const { lines, totalValue } = L.buildJournalLines([mv('po_receive', 0, 100, 1250), mv('po_receive', 0, 50, 1100)], ACC);
    expect(lines).toEqual([
      expect.objectContaining({ accountId: 1, debit: 2350, credit: 0 }),
      expect.objectContaining({ accountId: 2, debit: 0, credit: 2350 }),
    ]);
    expect(lines[0].description).toMatch(/2 movements/);
    expect(totalValue).toBe(2350);
  });

  test('sale: Dr Cost of sales / Cr Inventory', () => {
    const { lines } = L.buildJournalLines([mv('sales_order', 100, 90, 125, 'out')], ACC);
    expect(lines).toEqual([
      expect.objectContaining({ accountId: 3, debit: 125 }),
      expect.objectContaining({ accountId: 1, credit: 125 }),
    ]);
  });

  test('production: issue and completion both run through cost of sales (net = variance)', () => {
    const { lines } = L.buildJournalLines([
      mv('wo_issue', 100, 50, 625, 'out'), mv('wo_issue', 50, 45, 110, 'out'), mv('wo_complete', 0, 100, 735, 'in'),
    ], ACC);
    const cogsNet = lines.filter(l => l.accountId === 3).reduce((t, l) => t + l.debit - l.credit, 0);
    const invNet = lines.filter(l => l.accountId === 1).reduce((t, l) => t + l.debit - l.credit, 0);
    expect(Math.round(cogsNet * 100)).toBe(0);   // no wastage, no labour → no variance
    expect(Math.round(invNet * 100)).toBe(0);
  });

  test('count losses and gains go to stock adjustments', () => {
    const { lines } = L.buildJournalLines([
      mv('stock_count', 100, 98, 25, 'count_adjustment_out'), mv('stock_count', 10, 12, 10, 'count_adjustment_in'),
    ], ACC);
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: 1, debit: 10 }), expect.objectContaining({ accountId: 4, credit: 10 }),
      expect.objectContaining({ accountId: 4, debit: 25 }), expect.objectContaining({ accountId: 1, credit: 25 }),
    ]));
  });

  test('transfers and zero-cost movements create no lines', () => {
    expect(L.buildJournalLines([mv('warehouse_transfer', 100, 80, 250, 'transfer'), mv('manual', 0, 5, 0)], ACC).lines).toEqual([]);
  });

  test('always balanced, to the cent, with awkward amounts', () => {
    const rows = [];
    for (let i = 1; i <= 50; i++) rows.push(mv(['po_receive', 'sales_order', 'stock_count', 'wo_issue'][i % 4], 1000, i % 2 ? 1000 + i : 1000 - i, (i * 1.333).toFixed(4), 'in'));
    const { lines } = L.buildJournalLines(rows, ACC);
    expect(sum(lines, 'debit')).toBe(sum(lines, 'credit'));
    for (const l of lines) expect(l.debit > 0 !== l.credit > 0).toBe(true);
  });
});

describe('SA date', () => {
  test('a movement just after midnight SA belongs to that SA day', () => {
    expect(L.saDate('2026-12-03T22:30:00Z')).toBe('2026-12-04');
    expect(L.saDate('2026-12-04T21:59:00Z')).toBe('2026-12-04');
  });
});

describe('account roles', () => {
  test('the four roles exist, with standard codes, and are optional (no warning for other companies)', () => {
    expect(ROLES.inventory).toMatchObject({ code: '1200', type: 'asset', optional: true });
    expect(ROLES.grni).toMatchObject({ code: '2060', type: 'liability', optional: true });
    expect(ROLES.cogs).toMatchObject({ code: '5000', type: 'expense', optional: true });
    expect(ROLES.stock_adjustment).toMatchObject({ code: '5400', type: 'expense', optional: true });
  });
});

// ─── WIP (2026-12-04, migration 213) ────────────────────────────────────────
describe('work in progress', () => {
  const W = { ...ACC, wip: 5 };
  const issue = (wo, v) => ({ ...mv('wo_issue', 100, 90, v, 'out'), source_id: String(wo) });
  const done = (wo, v) => ({ ...mv('wo_complete', 0, 10, v, 'in'), source_id: String(wo) });

  test('the WIP role exists and is optional', () => {
    expect(ROLES.inventory_wip).toMatchObject({ code: '1210', type: 'asset', optional: true });
  });
  test('with a WIP account, production goes to WIP instead of cost of sales', () => {
    const { lines } = L.buildJournalLines([issue(7, 100), done(7, 90)], W);
    expect(lines.filter(l => l.accountId === 3)).toHaveLength(0);
    const wip = lines.filter(l => l.accountId === 5);
    expect(sum(wip, 'debit')).toBe(100);   // materials into WIP
    expect(sum(wip, 'credit')).toBe(90);   // finished goods out of WIP
    expect(sum(lines, 'debit')).toBe(sum(lines, 'credit'));
  });
  test('without a WIP account nothing changes (cost of sales)', () => {
    const { lines } = L.buildJournalLines([issue(7, 100)], ACC);
    expect(lines.find(l => l.accountId === 3 && l.debit === 100)).toBeTruthy();
  });
  test('sales and receipts never go to WIP', () => {
    const { lines } = L.buildJournalLines([mv('sales_order', 10, 5, 50, 'out'), mv('po_receive', 0, 5, 20)], W);
    expect(lines.filter(l => l.accountId === 5)).toHaveLength(0);
  });
  test('wipEffect: + for issue, − for completion, null for anything else', () => {
    expect(L.wipEffect(issue(7, 100))).toEqual({ wo_ref: '7', amount: 100 });
    expect(L.wipEffect(done(7, 90))).toEqual({ wo_ref: '7', amount: -90 });
    expect(L.wipEffect(mv('sales_order', 10, 5, 50, 'out'))).toBeNull();
    expect(L.wipEffect({ ...issue(7, 100), source_id: null })).toBeNull();
    expect(L.wipEffect(issue(7, 0))).toBeNull();
  });
  test('close-out: WIP left (wastage) goes to cost of sales, a credit balance comes back', () => {
    const { lines, totalValue } = L.buildCloseoutLines([{ wo_ref: '7', amount: 10 }, { wo_ref: '8', amount: -2.5 }, { wo_ref: '9', amount: 0 }], W);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({ accountId: 3, debit: 10 });
    expect(lines[1]).toMatchObject({ accountId: 5, credit: 10 });
    expect(lines[2]).toMatchObject({ accountId: 5, debit: 2.5 });
    expect(lines[3]).toMatchObject({ accountId: 3, credit: 2.5 });
    expect(totalValue).toBe(12.5);
    expect(sum(lines, 'debit')).toBe(sum(lines, 'credit'));
  });
});
