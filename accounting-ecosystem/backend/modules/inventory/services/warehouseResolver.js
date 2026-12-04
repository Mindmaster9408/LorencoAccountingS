'use strict';

/**
 * warehouseResolver — which warehouse does a stock-in belong to? (2026-12-04)
 *
 * Before this, PO receipts and quick receipts wrote stock_movements with
 * warehouse_id = null whenever the screen did not send one (the PO receive
 * screen never did). With more than one warehouse the stock then existed but
 * "nowhere" — the Movements list showed Location "—".
 *
 * Order of preference (first hit wins):
 *   1. an explicit warehouse id sent by the caller — must be this company's and active
 *   2. the item's own warehouse (inventory_items.warehouse_id) — if active
 *   3. the company's default warehouse (warehouses.is_default)
 *   4. the company's only active warehouse, when there is exactly one
 *   5. null — the company has no usable warehouse (behaviour unchanged)
 *
 * An explicit id that is not this company's is an error (never silently replaced):
 * the caller gets { error } and must return 400.
 */

async function loadActiveWarehouses(supabase, companyId) {
  const { data, error } = await supabase
    .from('warehouses')
    .select('id, is_default, is_active')
    .eq('company_id', companyId);
  if (error) throw error;
  return (data || []).filter(w => w.is_active !== false);
}

/**
 * Build a resolver for one request — the warehouse list is read once and reused
 * for every line.
 * @returns {Promise<(opts:{explicitId?:number|string|null, itemWarehouseId?:number|null}) => {warehouseId:number|null, error?:string}>}
 */
async function createWarehouseResolver(supabase, companyId) {
  const active = await loadActiveWarehouses(supabase, companyId);
  const activeIds = new Set(active.map(w => w.id));
  const def = active.find(w => w.is_default);
  const fallback = def ? def.id : (active.length === 1 ? active[0].id : null);

  return function resolve({ explicitId = null, itemWarehouseId = null } = {}) {
    if (explicitId !== null && explicitId !== undefined && explicitId !== '') {
      const id = parseInt(explicitId, 10);
      if (!activeIds.has(id)) return { warehouseId: null, error: `Warehouse ${explicitId} not found for this company` };
      return { warehouseId: id };
    }
    if (itemWarehouseId && activeIds.has(itemWarehouseId)) return { warehouseId: itemWarehouseId };
    return { warehouseId: fallback };
  };
}

module.exports = { createWarehouseResolver };
