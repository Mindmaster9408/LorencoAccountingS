/**
 * Stockton screen ↔ API contract (2026-12-04).
 * The 2026-09-01 QA bugs were almost all "the screen sends/reads a different field
 * name than the API" plus one route clash. These checks pin the agreed names so the
 * same class of bug cannot silently come back. The full cycle against the real DB is
 * scripts/e2e/stockton_cycle_e2e.js (company 51).
 */
const fs = require('fs');
const path = require('path');
const { createWarehouseResolver } = require('../modules/inventory/services/warehouseResolver');

const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const html = read('frontend-inventory/index.html');
const server = read('server.js');

describe('routing', () => {
  test('/api/inventory is mounted for Stockton only — no POS alias in front of it', () => {
    const mounts = server.split('\n').filter(l => /app\.use\(\s*'\/api\/inventory'/.test(l));
    expect(mounts).toHaveLength(1);
    expect(server).not.toMatch(/req\.url\s*=\s*'\/inventory'\s*\+\s*req\.url/);
  });
});

describe('screen sends / reads the API field names', () => {
  test('PO create sends unit_cost', () => {
    expect(html).toMatch(/lines\.push\(\{ item_id: parseInt\(item_id\), quantity, unit_cost:/);
  });
  test('PO detail reads suppliers + unit_cost; receipt lines come as purchase_receipt_lines', () => {
    expect(html).toContain('po.suppliers?.name');
    expect(html).not.toContain('po.supplier?.name');
    expect(html).toContain('fmtR(l.unit_cost)');
    expect(html).toContain('r.purchase_receipt_lines');
  });
  test('receive modal pre-fills the PO cost', () => {
    expect(html).toMatch(/id="rcvCost_\$\{l\.id\}" value="\$\{l\.unit_cost \?\? ''\}"/);
  });
  test('movements list reads movement_type', () => {
    expect(html).toContain('mv.movement_type');
    expect(html).not.toMatch(/typeColors\[mv\.type\]/);
  });
  test('items grid is reloaded after a PO receipt', () => {
    const fn = html.slice(html.indexOf('async function submitPoReceive'), html.indexOf('// PO LIFECYCLE ACTIONS'));
    expect(fn).toContain('loadItems(true)');
  });
  test('item form offers only item types the API/DB accept', () => {
    const form = html.slice(html.indexOf('<select id="iItemType">'), html.indexOf('</select>', html.indexOf('<select id="iItemType">')));
    const values = [...form.matchAll(/<option value="([a-z_]+)"/g)].map(m => m[1]).sort();
    expect(values).toEqual(['consumable', 'finished_good', 'raw_material', 'service', 'sub_assembly']);
  });
});

describe('API answers with what the screen checks', () => {
  const counts = read('modules/inventory/routes/stock-counts.js');
  test('stock-count list, create and line update return success: true', () => {
    expect(counts).toMatch(/res\.json\(\{ success: true, sessions, summary/);
    expect(counts).toMatch(/res\.status\(201\)\.json\(\{\s*success:\s*true,/);
    expect(counts).toMatch(/res\.json\(\{ success: true, line: result\.line \}\)/);
  });
  test('movement type filter uses the real column', () => {
    expect(read('modules/inventory/index.js')).toContain("q.eq('movement_type', type)");
  });
  test('PO create accepts unit_price from older callers', () => {
    expect(read('modules/inventory/routes/purchase-orders.js')).toMatch(/l\.unit_cost != null && l\.unit_cost !== '' \? l\.unit_cost : l\.unit_price/);
  });
});

describe('warehouseResolver', () => {
  const fakeDb = rows => ({ from: () => ({ select: () => ({ eq: async () => ({ data: rows, error: null }) }) }) });

  test('explicit → item → default, inactive warehouses ignored', async () => {
    const resolve = await createWarehouseResolver(fakeDb([
      { id: 1, is_default: false, is_active: true },
      { id: 2, is_default: true,  is_active: true },
      { id: 3, is_default: false, is_active: false },
    ]), 51);
    expect(resolve({ explicitId: '1' })).toEqual({ warehouseId: 1 });
    expect(resolve({ itemWarehouseId: 1 })).toEqual({ warehouseId: 1 });
    expect(resolve({ itemWarehouseId: 3 })).toEqual({ warehouseId: 2 }); // inactive item warehouse → default
    expect(resolve({})).toEqual({ warehouseId: 2 });
  });

  test('an explicit id that is not this company\'s is an error, never replaced', async () => {
    const resolve = await createWarehouseResolver(fakeDb([{ id: 2, is_default: true, is_active: true }]), 51);
    expect(resolve({ explicitId: 99 }).error).toMatch(/not found/);
  });

  test('no default: the only warehouse; several and no default: null', async () => {
    expect((await createWarehouseResolver(fakeDb([{ id: 7, is_default: false, is_active: true }]), 51))({}))
      .toEqual({ warehouseId: 7 });
    expect((await createWarehouseResolver(fakeDb([
      { id: 7, is_default: false, is_active: true }, { id: 8, is_default: false, is_active: true },
    ]), 51))({})).toEqual({ warehouseId: null });
  });
});

describe('migration 211', () => {
  test('allows every movement type the code writes', () => {
    const sql = read('config/migrations/211_stock_movement_types.sql');
    for (const t of ['in', 'out', 'adjustment', 'return', 'transfer', 'count_adjustment_in', 'count_adjustment_out']) {
      expect(sql).toContain(`'${t}'`);
    }
  });
});
