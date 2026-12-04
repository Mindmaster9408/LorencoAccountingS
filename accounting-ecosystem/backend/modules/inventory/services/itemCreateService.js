'use strict';

/**
 * Stockton — create stock items (2026-12-04, sellable round).
 *
 * One path for "new item", used by POST /items (the item form) and by
 * POST /items/import (CSV onboarding), so both follow the same rules:
 *   - the item row is always created with current_stock 0;
 *   - opening stock goes in through adjustStockTx (source_type 'opening_stock'),
 *     so it has a stock movement, a valuation row (average cost), a warehouse
 *     row and is picked up by the Leo link like any other stock change;
 *   - if the opening stock cannot be booked, the item is removed again — no
 *     half-made items.
 *
 * parseImportRows() is pure (no I/O) and unit-tested in
 * tests/stockton-item-import.test.js.
 */

const { adjustStockTx } = require('./stockMutationService');

const ITEM_TYPES = ['raw_material', 'finished_good', 'sub_assembly', 'consumable', 'service'];
const COSTING = ['average', 'fifo', 'standard'];
const MAX_IMPORT_ROWS = 2000;

function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  // "R 1 234,50", "1234.50", "1,234.50" → 1234.5. A comma is a decimal comma
  // only when there is no dot; with both, the comma is a thousands separator.
  let t = String(v).trim().replace(/^R\s*/i, '').replace(/\s/g, '');
  t = t.includes('.') ? t.replace(/,/g, '') : t.replace(',', '.');
  if (!/^-?\d*\.?\d+$/.test(t)) return NaN;
  return parseFloat(t);
}

/**
 * Validate CSV rows (already split into objects with lower-case header keys).
 *
 * @param {object[]} rows
 * @param {object} ctx
 * @param {{id:number, name:string, warehouse_code?:string}[]} ctx.warehouses active warehouses
 * @param {Set<string>} ctx.existingSkus   lower-case SKUs already in the company
 * @param {Set<string>} ctx.existingNames  lower-case names already in the company
 * @returns {{ valid: {row:number, body:object}[], errors: {row:number, name:string, error:string}[] }}
 */
function parseImportRows(rows, { warehouses = [], existingSkus = new Set(), existingNames = new Set() } = {}) {
  const valid = [], errors = [];
  const seenSku = new Set(), seenName = new Set();
  const whByKey = new Map();
  for (const w of warehouses) {
    if (w.warehouse_code) whByKey.set(String(w.warehouse_code).trim().toLowerCase(), w.id);
    if (w.name) whByKey.set(String(w.name).trim().toLowerCase(), w.id);
  }

  (rows || []).forEach((raw, i) => {
    const row = i + 2; // spreadsheet row number (row 1 = headings)
    const g = (k) => (raw[k] === undefined || raw[k] === null ? '' : String(raw[k]).trim());
    const name = g('name');
    const fail = (error) => errors.push({ row, name, error });
    if (!name && Object.values(raw || {}).every(v => String(v == null ? '' : v).trim() === '')) return; // blank line
    if (!name) return fail('Name is required');
    if (name.length > 200) return fail('Name is longer than 200 characters');

    const sku = g('sku');
    const skuKey = sku.toLowerCase(), nameKey = name.toLowerCase();
    if (sku) {
      if (existingSkus.has(skuKey)) return fail(`SKU "${sku}" already exists — not imported again`);
      if (seenSku.has(skuKey)) return fail(`SKU "${sku}" appears twice in the file`);
    } else {
      if (existingNames.has(nameKey)) return fail(`An item called "${name}" already exists — add a SKU if it is a different item`);
      if (seenName.has(nameKey)) return fail(`"${name}" appears twice in the file without a SKU`);
    }

    const itemType = (g('item_type') || 'finished_good').toLowerCase().replace(/[\s-]+/g, '_');
    if (!ITEM_TYPES.includes(itemType)) return fail(`item_type must be one of: ${ITEM_TYPES.join(', ')}`);
    const costing = (g('costing_method') || 'average').toLowerCase();
    if (!COSTING.includes(costing)) return fail(`costing_method must be one of: ${COSTING.join(', ')}`);

    const cost = num(raw.cost_price), sell = num(raw.sell_price), minS = num(raw.min_stock), open = num(raw.opening_stock);
    for (const [label, v] of [['cost_price', cost], ['sell_price', sell], ['min_stock', minS], ['opening_stock', open]]) {
      if (Number.isNaN(v)) return fail(`${label} is not a number`);
      if (v !== null && v < 0) return fail(`${label} cannot be negative`);
    }
    if (open > 0 && itemType === 'service') return fail('A service item cannot have opening stock');

    let warehouseId = null;
    const wh = g('warehouse');
    if (wh) {
      warehouseId = whByKey.get(wh.toLowerCase()) || null;
      if (!warehouseId) return fail(`Warehouse "${wh}" not found — use its code or exact name`);
    }

    if (sku) seenSku.add(skuKey); else seenName.add(nameKey);
    valid.push({
      row,
      body: {
        name, sku: sku || null, barcode: g('barcode') || null, category: g('category') || null,
        description: g('description') || null, unit: g('unit') || 'unit', item_type: itemType, costing_method: costing,
        cost_price: cost || 0, sell_price: sell || 0, min_stock: minS || 0, current_stock: open || 0,
        warehouse_id: warehouseId,
      },
    });
  });
  return { valid, errors };
}

/**
 * Create one item (+ opening stock). Never throws for business errors.
 * @returns {Promise<{ item?: object, status?: number, error?: string }>}
 */
async function createItem(supabase, { companyId, userId, body, resolveWarehouse }) {
  const b = body || {};
  if (!b.name) return { status: 400, error: 'Item name is required' };
  if (b.item_type && !ITEM_TYPES.includes(b.item_type)) {
    return { status: 400, error: `item_type must be one of: ${ITEM_TYPES.join(', ')}` };
  }
  const openingQty = parseFloat(b.current_stock) || 0;
  if (openingQty < 0) return { status: 400, error: 'Opening stock cannot be negative' };
  const openingCost = parseFloat(b.cost_price) || 0;
  let openingWh = { warehouseId: null };
  if (openingQty > 0) {
    openingWh = resolveWarehouse({ explicitId: b.warehouse_id || null });
    if (openingWh.error) return { status: 400, error: openingWh.error };
  }

  const { data, error } = await supabase
    .from('inventory_items')
    .insert({
      company_id:     companyId,
      name:           b.name,
      sku:            b.sku || null,
      description:    b.description || null,
      category:       b.category || null,
      unit:           b.unit || 'unit',
      cost_price:     parseFloat(b.cost_price) || 0,
      sell_price:     parseFloat(b.sell_price) || 0,
      current_stock:  0,   // opening stock goes in via adjustStockTx below
      min_stock:      parseFloat(b.min_stock) || 0,
      warehouse_id:   b.warehouse_id ? parseInt(b.warehouse_id, 10) : null,
      is_active:      true,
      item_type:      b.item_type || 'finished_good',
      barcode:        b.barcode || null,
      track_lots:     b.track_lots === true || b.track_lots === 'true',
      track_serials:  b.track_serials === true || b.track_serials === 'true',
      costing_method: b.costing_method || 'average',
      lead_time_days: parseInt(b.lead_time_days, 10) || 0,
      base_unit:             b.base_unit             || null,
      default_purchase_unit: b.default_purchase_unit || null,
      default_recipe_unit:   b.default_recipe_unit   || null,
      default_output_unit:   b.default_output_unit   || null,
    })
    .select().single();
  if (error) return { status: 500, error: error.message };

  if (openingQty <= 0) return { item: data };

  const result = await adjustStockTx(supabase, {
    companyId,
    itemId:       data.id,
    delta:        openingQty,
    movementType: 'in',
    warehouseId:  openingWh.warehouseId,
    reference:    'Opening stock',
    notes:        'Opening stock entered when the item was created',
    unitCost:     openingCost > 0 ? openingCost : null,
    createdBy:    userId,
    sourceType:   'opening_stock',
    sourceId:     data.id,
  });
  if (!result.success) {
    await supabase.from('inventory_items').delete().eq('id', data.id).eq('company_id', companyId);
    return { status: 500, error: 'Item not created — opening stock could not be booked: ' + (result.error || 'stock update failed') };
  }
  const { data: fresh } = await supabase.from('inventory_items').select('*').eq('id', data.id).eq('company_id', companyId).maybeSingle();
  return { item: fresh || data };
}

module.exports = { createItem, parseImportRows, ITEM_TYPES, MAX_IMPORT_ROWS };
