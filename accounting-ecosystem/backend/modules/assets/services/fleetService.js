/**
 * ============================================================================
 * Assets — pure fleet logic (no DB): service due, attention list, metrics
 * ============================================================================
 */
const { isIsoDate, daysBetween, urgencyFor, addMonths } = require('../../../shared/utils/expiry');

const DEFAULT_WINDOW_DAYS = 60;

/**
 * When is the next service due, by date and/or meter?
 * A schedule with no previous service is due now (unknown history = check it).
 *
 * @returns {{ dueDate, dueMeter, daysLeft, meterLeft, urgency }}
 *   urgency: 'expired' (overdue) | 'due' | 'upcoming' | 'ok'
 */
function computeServiceDue(schedule, currentMeter, today) {
  const out = { dueDate: null, dueMeter: null, daysLeft: null, meterLeft: null, urgency: 'ok' };
  if (!schedule || schedule.is_active === false) return out;

  const hasHistory = isIsoDate(schedule.last_service_date) || schedule.last_service_meter != null;
  if (!hasHistory) {
    out.urgency = 'due';
    out.daysLeft = 0;
    return out;
  }

  const ranks = { ok: 0, upcoming: 1, due: 2, expired: 3 };
  let worst = 'ok';

  if (schedule.interval_months && isIsoDate(schedule.last_service_date)) {
    out.dueDate = addMonths(schedule.last_service_date, schedule.interval_months);
    out.daysLeft = daysBetween(today, out.dueDate);
    const u = out.daysLeft > DEFAULT_WINDOW_DAYS ? 'ok' : urgencyFor(out.daysLeft);
    if (ranks[u] > ranks[worst]) worst = u;
  }
  if (schedule.interval_meter && schedule.last_service_meter != null) {
    out.dueMeter = Number(schedule.last_service_meter) + Number(schedule.interval_meter);
    if (currentMeter != null) {
      out.meterLeft = Math.round((out.dueMeter - Number(currentMeter)) * 10) / 10;
      // "due" once inside 10% of the interval (at least 500 km / hours… capped to the interval)
      const dueBand = Math.min(Number(schedule.interval_meter), Math.max(500, Number(schedule.interval_meter) * 0.1));
      const upcomingBand = dueBand * 3;
      let u = 'ok';
      if (out.meterLeft < 0) u = 'expired';
      else if (out.meterLeft <= dueBand) u = 'due';
      else if (out.meterLeft <= upcomingBand) u = 'upcoming';
      if (ranks[u] > ranks[worst]) worst = u;
    }
  }
  out.urgency = worst;
  return out;
}

/**
 * One sorted list of what needs attention across the fleet.
 * @param {object} rows { assets, renewals, schedules, meters: Map<assetId, reading> }
 */
function buildAssetAttention(rows, opts) {
  const today = opts.today;
  const windowDays = Number.isFinite(opts.windowDays) ? opts.windowDays : DEFAULT_WINDOW_DAYS;
  const assets = new Map((rows.assets || []).map(a => [a.id, a]));
  const meters = rows.meters || new Map();
  const live = id => {
    const a = assets.get(id);
    return a && !['disposed', 'sold'].includes(a.status);
  };
  const label = a => [a.name, a.registration_number].filter(Boolean).join(' · ');
  const items = [];

  for (const r of rows.renewals || []) {
    if (r.status !== 'active' || !live(r.asset_id) || !isIsoDate(r.expiry_date)) continue;
    const daysLeft = daysBetween(today, r.expiry_date);
    if (daysLeft > windowDays) continue;
    items.push({
      kind: 'renewal', sourceId: r.id, assetId: r.asset_id, assetName: label(assets.get(r.asset_id)),
      title: r.renewal_type, date: r.expiry_date, daysLeft, meterLeft: null, urgency: urgencyFor(daysLeft),
    });
  }
  for (const s of rows.schedules || []) {
    if (!s.is_active || !live(s.asset_id)) continue;
    const due = computeServiceDue(s, meters.has(s.asset_id) ? meters.get(s.asset_id) : null, today);
    if (due.urgency === 'ok') continue;
    items.push({
      kind: 'service', sourceId: s.id, assetId: s.asset_id, assetName: label(assets.get(s.asset_id)),
      title: s.name, date: due.dueDate, daysLeft: due.daysLeft, meterLeft: due.meterLeft, dueMeter: due.dueMeter,
      urgency: due.urgency,
    });
  }

  const rank = { expired: 0, due: 1, upcoming: 2 };
  items.sort((a, b) => rank[a.urgency] - rank[b.urgency]
    || (a.daysLeft == null ? 9e9 : a.daysLeft) - (b.daysLeft == null ? 9e9 : b.daysLeft)
    || String(a.assetName).localeCompare(String(b.assetName)));
  return items;
}

const round2 = n => Math.round(n * 100) / 100;

/**
 * Cost + usage metrics for one asset over a period (all inputs already
 * filtered to the period by the caller, except `readings`, which may include
 * readings before the period to give a starting point).
 *
 * Fuel efficiency uses the full-tank method: between two full-tank fills with
 * meter readings, consumption = litres put in after the first (up to and
 * including the second) / distance between them. Partial fills in between are
 * counted; fills without a reading break the chain.
 */
function computeAssetMetrics({ fuel = [], services = [], renewals = [], readings = [], from, to }) {
  const fuelCost = fuel.reduce((s, f) => s + Number(f.cost || 0), 0);
  const litres = fuel.reduce((s, f) => s + Number(f.litres || 0), 0);
  const serviceCost = services.reduce((s, x) => s + Number(x.cost || 0), 0);
  const renewalCost = renewals.reduce((s, x) => s + Number(x.cost || 0), 0);
  const totalCost = fuelCost + serviceCost + renewalCost;

  // Distance in period: last reading on/before `to` minus last reading before `from`
  // (or the first reading inside the period when there is none before it).
  const sorted = readings
    .filter(r => r.reading != null && isIsoDate(r.reading_date))
    .sort((a, b) => a.reading_date.localeCompare(b.reading_date) || Number(a.reading) - Number(b.reading));
  const before = sorted.filter(r => r.reading_date < from);
  const inside = sorted.filter(r => r.reading_date >= from && r.reading_date <= to);
  let distance = null;
  if (inside.length) {
    const start = before.length ? Number(before[before.length - 1].reading) : Number(inside[0].reading);
    const end = Number(inside[inside.length - 1].reading);
    distance = end >= start ? round2(end - start) : null;
  }

  // Full-tank fuel efficiency
  let effLitres = 0, effDistance = 0, anchor = null, pending = 0;
  const byDate = fuel.slice().sort((a, b) => String(a.fill_date).localeCompare(String(b.fill_date)) || Number(a.meter_reading || 0) - Number(b.meter_reading || 0));
  for (const f of byDate) {
    if (f.meter_reading == null) { anchor = null; pending = 0; continue; } // unknown reading breaks the chain
    if (anchor === null) {
      if (f.full_tank) { anchor = Number(f.meter_reading); pending = 0; }
      continue;
    }
    pending += Number(f.litres);
    if (f.full_tank) {
      const dist = Number(f.meter_reading) - anchor;
      if (dist > 0) { effLitres += pending; effDistance += dist; }
      anchor = Number(f.meter_reading); pending = 0;
    }
  }

  return {
    fuelCost: round2(fuelCost),
    litres: round2(litres),
    serviceCost: round2(serviceCost),
    renewalCost: round2(renewalCost),
    totalCost: round2(totalCost),
    distance,
    costPerUnit: distance && distance > 0 ? round2(totalCost / distance) : null,
    litresPer100: effDistance > 0 ? round2((effLitres / effDistance) * 100) : null,
    fills: fuel.length,
    services: services.length,
  };
}

/** Sum costs per YYYY-MM for a fleet cost trend. */
function monthlyCosts({ fuel = [], services = [], renewals = [] }) {
  const map = new Map();
  const add = (date, key, amount) => {
    if (!isIsoDate(String(date).slice(0, 10))) return;
    const m = String(date).slice(0, 7);
    if (!map.has(m)) map.set(m, { month: m, fuel: 0, service: 0, renewal: 0 });
    map.get(m)[key] += Number(amount || 0);
  };
  fuel.forEach(f => add(f.fill_date, 'fuel', f.cost));
  services.forEach(s => add(s.service_date, 'service', s.cost));
  renewals.forEach(r => add(r.issue_date || r.created_at, 'renewal', r.cost));
  return [...map.values()]
    .map(r => ({ ...r, fuel: round2(r.fuel), service: round2(r.service), renewal: round2(r.renewal), total: round2(r.fuel + r.service + r.renewal) }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

module.exports = { computeServiceDue, buildAssetAttention, computeAssetMetrics, monthlyCosts, DEFAULT_WINDOW_DAYS };
