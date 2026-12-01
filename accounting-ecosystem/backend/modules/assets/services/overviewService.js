/**
 * ============================================================================
 * Assets — roles, fleet overview and running costs (shared by the Assets API
 * and Insights). Read-only.
 * ============================================================================
 * Running cost = fuel (fill_date) + services/repairs (service_date) +
 * renewal costs (issue_date, or the day it was captured when no issue date).
 * Purchase price is NOT a running cost (it is capital — Leo link is Phase 2).
 * ============================================================================
 */
const { supabase } = require('../../../config/database');
const { todaySA } = require('../../../shared/utils/expiry');
const { buildAssetAttention, monthlyCosts } = require('./fleetService');
// Supabase returns at most 1000 rows per request (even with .range) — read every page.
// Helper lives in Paytime's services (read-only import, file untouched).
const { fetchAllRows } = require('../../payroll/services/fetchAllRows');
const all = q => fetchAllRows(q);

const ASSET_ROLES = new Set(['super_admin', 'business_owner', 'practice_manager', 'administrator', 'admin',
  'accountant', 'store_manager', 'corporate_admin', 'corporate_ops', 'regional_manager']);

function canSeeAssets(user) { return !!user?.isSuperAdmin || ASSET_ROLES.has(user?.role); }
const round2 = n => Math.round(n * 100) / 100;
const LIVE = a => !['disposed', 'sold'].includes(a.status);
const renewalCostDate = r => r.issue_date || String(r.created_at || '').slice(0, 10);

async function currentMeters(companyId, assetIds) {
  const map = new Map();
  // chunks of 200 ids: keeps the URL short and each answer under the 1000-row cap
  for (let i = 0; i < assetIds.length; i += 200) {
    const { data, error } = await supabase.from('asset_current_meter').select('asset_id, reading, reading_date')
      .eq('company_id', companyId).in('asset_id', assetIds.slice(i, i + 200));
    if (error) throw error;
    for (const r of data || []) map.set(r.asset_id, Number(r.reading));
  }
  return map;
}

/** Cost rows dated within [from, to] (YYYY-MM-DD, inclusive). */
async function fetchCostRows(companyId, from, to) {
  const [fuel, services, renewals] = await Promise.all([
    all(() => supabase.from('asset_fuel_logs').select('asset_id, fill_date, cost, litres')
      .eq('company_id', companyId).gte('fill_date', from).lte('fill_date', to)),
    all(() => supabase.from('asset_service_logs').select('id, asset_id, service_date, cost')
      .eq('company_id', companyId).gte('service_date', from).lte('service_date', to)),
    all(() => supabase.from('asset_renewals').select('asset_id, issue_date, created_at, cost')
      .eq('company_id', companyId).not('cost', 'is', null)),
  ]);
  for (const r of [fuel, services, renewals]) if (r.error) throw r.error;
  const ren = (renewals.data || []).filter(r => { const d = renewalCostDate(r); return d >= from && d <= to; })
    .map(r => ({ ...r, issue_date: renewalCostDate(r) }));
  // Stockton parts drawn on a service count as service cost, dated by the service (Phase 2).
  const svc = services.data || [];
  const dateOf = new Map(svc.map(x => [x.id, x.service_date]));
  const ids = svc.map(x => x.id);
  const partRows = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase.from('asset_service_parts').select('asset_id, service_log_id, total_cost')
      .eq('company_id', companyId).eq('status', 'issued').in('service_log_id', ids.slice(i, i + 200));
    if (error) throw error;
    for (const p of data || []) partRows.push({ asset_id: p.asset_id, service_date: dateOf.get(p.service_log_id), cost: Number(p.total_cost), part: true });
  }
  return { fuel: fuel.data || [], services: svc.concat(partRows), renewals: ren };
}

function sumCosts(rows) {
  const fuel = rows.fuel.reduce((s, f) => s + Number(f.cost || 0), 0);
  const service = rows.services.reduce((s, x) => s + Number(x.cost || 0), 0);
  const renewal = rows.renewals.reduce((s, x) => s + Number(x.cost || 0), 0);
  return { fuel: round2(fuel), service: round2(service), renewal: round2(renewal), total: round2(fuel + service + renewal) };
}

/** Running costs for a period: { fuel, service, renewal, total }. */
async function fleetCosts(companyId, from, to) {
  return sumCosts(await fetchCostRows(companyId, from, to));
}

async function hasAssets(companyId) {
  const { count, error } = await supabase.from('assets').select('id', { count: 'exact', head: true }).eq('company_id', companyId);
  if (error) throw error;
  return (count || 0) > 0;
}

/**
 * Fleet overview: counts, attention list, 12-month cost trend, top-cost assets.
 * @param {object} opts { windowDays, today, trendFrom, trendTo }
 */
async function buildFleetOverview(companyId, { windowDays = 60, today = todaySA(), trendFrom, trendTo } = {}) {
  const from = trendFrom || `${Number(today.slice(0, 4)) - 1}-${today.slice(5, 7)}-01`;
  const to = trendTo || today;
  const [assets, renewals, schedules, costRows] = await Promise.all([
    all(() => supabase.from('assets').select('id, name, registration_number, asset_type, status').eq('company_id', companyId)),
    all(() => supabase.from('asset_renewals').select('id, asset_id, renewal_type, expiry_date, status').eq('company_id', companyId).eq('status', 'active')),
    all(() => supabase.from('asset_service_schedules').select('*').eq('company_id', companyId).eq('is_active', true)),
    fetchCostRows(companyId, from, to),
  ]);
  for (const r of [assets, renewals, schedules]) if (r.error) throw r.error;

  const allAssets = assets.data || [];
  const live = allAssets.filter(LIVE);
  const meters = await currentMeters(companyId, live.map(a => a.id));
  const items = buildAssetAttention({ assets: allAssets, renewals: renewals.data, schedules: schedules.data, meters }, { today, windowDays });
  const trend = monthlyCosts(costRows);

  const perAsset = new Map();
  const add = (id, amt) => perAsset.set(id, (perAsset.get(id) || 0) + Number(amt || 0));
  costRows.fuel.forEach(f => add(f.asset_id, f.cost));
  costRows.services.forEach(s => add(s.asset_id, s.cost));
  costRows.renewals.forEach(r => add(r.asset_id, r.cost));
  const names = new Map(allAssets.map(a => [a.id, [a.name, a.registration_number].filter(Boolean).join(' · ')]));
  const topAssets = [...perAsset.entries()].map(([id, total]) => ({ assetId: id, name: names.get(id) || `Asset ${id}`, total: round2(total) }))
    .sort((a, b) => b.total - a.total).slice(0, 10);

  return {
    today, windowDays, trendFrom: from, trendTo: to,
    counts: {
      live: live.length,
      vehicles: live.filter(a => ['vehicle', 'truck', 'motorcycle'].includes(a.asset_type)).length,
      inRepair: live.filter(a => a.status === 'in_repair' || a.status === 'out_of_service').length,
      expired: items.filter(i => i.urgency === 'expired').length,
      due: items.filter(i => i.urgency === 'due').length,
      upcoming: items.filter(i => i.urgency === 'upcoming').length,
    },
    costs12m: sumCosts(costRows).total,
    trend, topAssets, items,
  };
}

module.exports = { ASSET_ROLES, canSeeAssets, currentMeters, fleetCosts, hasAssets, buildFleetOverview, _internal: { renewalCostDate, sumCosts } };
