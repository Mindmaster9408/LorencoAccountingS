'use strict';

/**
 * ============================================================================
 * Assets — Stockton parts drawn on a service
 * ============================================================================
 * Stock moves ONLY through Stockton's forensic engine (inventory
 * stockMutationService.adjustStockTx → adjust_inventory_stock RPC): row lock,
 * stock movement, valuation ledger, average cost. Assets never writes stock
 * tables itself.
 *   issue  : delta −qty, movement 'out',    source 'asset_service'
 *   return : delta +qty, movement 'return', source 'asset_service_return'
 * The part's unit cost is Stockton's average cost at the moment of issue; the
 * part cost counts as a running cost of the asset (services & repairs).
 * Only for companies that use Stockton ('inventory' module enabled).
 * Stockton does not post to Ledger Leo, so neither does this (follow-up).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { companyHasModule } = require('../../../config/modules');
const { adjustStockTx } = require('../../inventory/services/stockMutationService');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

function companyUsesStockton(companyId) {
  return companyHasModule(supabase, companyId, 'inventory');
}

async function searchItems(companyId, q) {
  let query = supabase.from('inventory_items')
    .select('id, name, sku, unit, current_stock, average_cost, cost_price')
    .eq('company_id', companyId).eq('is_active', true).order('name').limit(20);
  const term = String(q || '').trim().replace(/[%,()]/g, ' ').slice(0, 60);
  if (term) query = query.or(`name.ilike.%${term}%,sku.ilike.%${term}%`);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(i => ({ ...i, unit_cost: Number(i.average_cost || i.cost_price || 0) }));
}

async function issuePart({ companyId, userId, asset, service, itemId, quantity }) {
  const { data: item, error } = await supabase.from('inventory_items')
    .select('id, name, sku, average_cost, cost_price, is_active').eq('id', itemId).eq('company_id', companyId).maybeSingle();
  if (error) throw error;
  if (!item || item.is_active === false) throw Object.assign(new Error('Stock item not found in this company'), { code: 'BAD_INPUT' });
  const unitCost = Number(item.average_cost || item.cost_price || 0);

  const { data: part, error: pErr } = await supabase.from('asset_service_parts').insert({
    company_id: companyId, asset_id: asset.id, service_log_id: service.id, inventory_item_id: item.id,
    item_name: [item.name, item.sku ? `(${item.sku})` : ''].filter(Boolean).join(' '),
    quantity, unit_cost: unitCost, total_cost: r2(unitCost * quantity), created_by_user_id: userId,
  }).select().single();
  if (pErr) throw pErr;

  const res = await adjustStockTx(supabase, {
    companyId, itemId: item.id, delta: -quantity, movementType: 'out',
    reference: `Asset service: ${asset.name}${asset.registration_number ? ' ' + asset.registration_number : ''}`,
    notes: `Service ${service.service_date} — ${String(service.description || '').slice(0, 120)}`,
    unitCost, createdBy: userId, sourceType: 'asset_service', sourceId: part.id,
  });
  if (!res.success) {
    await supabase.from('asset_service_parts').delete().eq('id', part.id);   // nothing moved → no part
    const why = res.available != null ? `only ${res.available} in stock` : res.error;
    throw Object.assign(new Error(`Stock not issued: ${why}`), { code: 'BAD_INPUT' });
  }
  const { data: done } = await supabase.from('asset_service_parts')
    .update({ issue_movement_id: res.movement_id || null }).eq('id', part.id).select().single();
  return done || part;
}

async function returnPart({ companyId, userId, part }) {
  if (part.status !== 'issued') throw Object.assign(new Error('This part was already returned'), { code: 'BAD_INPUT' });
  const res = await adjustStockTx(supabase, {
    companyId, itemId: part.inventory_item_id, delta: Number(part.quantity), movementType: 'return',
    reference: `Return from asset service (part ${part.id})`, notes: part.item_name,
    unitCost: Number(part.unit_cost), createdBy: userId, sourceType: 'asset_service_return', sourceId: part.id,
  });
  if (!res.success) throw Object.assign(new Error(`Stock not returned: ${res.error}`), { code: 'BAD_INPUT' });
  const { data, error } = await supabase.from('asset_service_parts').update({
    status: 'returned', return_movement_id: res.movement_id || null, returned_at: new Date().toISOString(),
  }).eq('id', part.id).eq('company_id', companyId).select().single();
  if (error) throw error;
  return data;
}

module.exports = { companyUsesStockton, searchItems, issuePart, returnPart };
