/**
 * Stockton CSV item import — pure validation rules (2026-12-04).
 * DB path: scripts/e2e/stockton_sellable_e2e.js (company 51).
 */
const { parseImportRows } = require('../modules/inventory/services/itemCreateService');

const WH = [{ id: 7, name: 'Main Store', warehouse_code: 'MAIN' }, { id: 8, name: 'Klerksdorp', warehouse_code: 'KLD' }];

describe('parseImportRows', () => {
  test('minimal row: only a name, defaults filled in', () => {
    const { valid, errors } = parseImportRows([{ name: 'Flour' }], { warehouses: WH });
    expect(errors).toEqual([]);
    expect(valid[0]).toEqual({ row: 2, body: expect.objectContaining({ name: 'Flour', sku: null, unit: 'unit', item_type: 'finished_good', costing_method: 'average', cost_price: 0, current_stock: 0, warehouse_id: null }) });
  });
  test('SA number formats: decimal comma, space thousands, R prefix, US thousands', () => {
    const { valid } = parseImportRows([
      { name: 'A', cost_price: '125,50', opening_stock: '20' },
      { name: 'B', cost_price: 'R 1 234,00' },
      { name: 'C', cost_price: '1,234.50' },
    ]);
    expect(valid.map(v => v.body.cost_price)).toEqual([125.5, 1234, 1234.5]);
    expect(valid[0].body.current_stock).toBe(20);
  });
  test('warehouse by code or name, case-insensitive; unknown refused', () => {
    const { valid, errors } = parseImportRows([
      { name: 'A', warehouse: 'kld' }, { name: 'B', warehouse: 'main store' }, { name: 'C', warehouse: 'Nowhere' },
    ], { warehouses: WH });
    expect(valid.map(v => v.body.warehouse_id)).toEqual([8, 7]);
    expect(errors).toEqual([{ row: 4, name: 'C', error: expect.stringMatching(/Warehouse "Nowhere" not found/) }]);
  });
  test('re-import is safe: existing SKU / existing name without SKU refused', () => {
    const { valid, errors } = parseImportRows([
      { name: 'Flour', sku: 'F1' }, { name: 'Sugar' }, { name: 'Sugar', sku: 'S-NEW' },
    ], { existingSkus: new Set(['f1']), existingNames: new Set(['sugar']) });
    expect(errors.map(e => e.row)).toEqual([2, 3]);
    expect(valid.map(v => v.body.sku)).toEqual(['S-NEW']); // same name, different SKU = a different item
  });
  test('duplicates inside the file refused', () => {
    const { errors } = parseImportRows([{ name: 'A', sku: 'X' }, { name: 'B', sku: 'x' }, { name: 'C' }, { name: 'c' }]);
    expect(errors.map(e => e.row)).toEqual([3, 5]);
  });
  test('bad values refused with the row number; blank lines ignored', () => {
    const { valid, errors } = parseImportRows([
      { name: '' , sku: 'Z' }, { name: '', sku: '' }, { name: 'Neg', opening_stock: '-5' }, { name: 'Txt', cost_price: 'abc' },
      { name: 'Svc', item_type: 'service', opening_stock: '3' }, { name: 'Type', item_type: 'gadget' }, { name: 'Ok', item_type: 'Raw Material' },
    ]);
    expect(errors.map(e => [e.row, e.error.slice(0, 18)])).toEqual([
      [2, 'Name is required'], [4, 'opening_stock cann'], [5, 'cost_price is not '], [6, 'A service item can'], [7, 'item_type must be '],
    ]);
    expect(valid.map(v => v.body.item_type)).toEqual(['raw_material']);
  });
});
