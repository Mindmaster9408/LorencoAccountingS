'use strict';

/**
 * ============================================================================
 * Insights Phase 3b — KPIs: settings, targets, the dashboard section
 * ============================================================================
 * The library and the maths are in kpiLibrary.js (pure). This file:
 *   * reads/writes the company's KPI settings and targets (migration 198),
 *     logging every change in insights_kpi_changes (append-only);
 *   * builds the "Key ratios" dashboard section from figures the other
 *     sections already fetched (Leo, Paytime, Assets) plus two small Charlie
 *     reads for the retail pack (items per sale, trading days), using
 *     Charlie's own completed-sales rule (salesAnalyticsService).
 * Targets apply per financial year: the year that contains the period end.
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { fetchFyStartMonth } = require('../../accounting/services/glReportData');
const { financialYearKeyFromMonth } = require('../../accounting/services/profitLossService');
const sales = require('../../pos/services/salesAnalyticsService');
const lib = require('./kpiLibrary');

class KpiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const pad = n => String(n).padStart(2, '0');

function userName(user) {
  return (user && (user.fullName || user.username || user.email)) || 'Unknown user';
}

/** First day of the financial year that contains `date` ('YYYY-MM-DD'). */
function fyStartFor(date, startMonth) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const year = m >= startMonth ? y : y - 1;
  return `${year}-${pad(startMonth)}-01`;
}
function fyLabel(fyStart) {
  return financialYearKeyFromMonth(fyStart.slice(0, 7), Number(fyStart.slice(5, 7)));
}
function daysInclusive(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
}

// ─── Settings + targets ──────────────────────────────────────────────────────

const DEFAULT_SETTINGS = { disabled_kpis: [], alerts_enabled: false, alert_recipients: [], alert_day: 5 };

async function loadSettings(companyId) {
  const { rows } = await db.query(
    'SELECT disabled_kpis, alerts_enabled, alert_recipients, alert_day, updated_at FROM insights_kpi_settings WHERE company_id = $1', [companyId]);
  return rows[0] ? { ...DEFAULT_SETTINGS, ...rows[0] } : { ...DEFAULT_SETTINGS };
}

async function loadTargets(companyId, fyStart) {
  const { rows } = await db.query(
    'SELECT kpi_key, target, warning, updated_at FROM insights_kpi_targets WHERE company_id = $1 AND fy_start = $2', [companyId, fyStart]);
  const map = new Map();
  for (const r of rows) map.set(r.kpi_key, { target: Number(r.target), warning: r.warning == null ? null : Number(r.warning), updated_at: r.updated_at });
  return map;
}

/** Library + this company's settings and targets for one financial year (the settings screen). */
async function getConfig(companyId, fyStartArg) {
  const startMonth = await fetchFyStartMonth(companyId);
  const today = new Date().toISOString().slice(0, 10);
  const fyStart = fyStartArg || fyStartFor(today, startMonth);
  if (!/^\d{4}-\d{2}-01$/.test(fyStart) || Number(fyStart.slice(5, 7)) !== startMonth) {
    throw new KpiError(400, `This company's financial year starts in month ${startMonth}.`);
  }
  const [settings, targets] = await Promise.all([loadSettings(companyId), loadTargets(companyId, fyStart)]);
  const disabled = new Set(settings.disabled_kpis || []);
  return {
    fyStart, fyLabel: fyLabel(fyStart), fyStartMonth: startMonth,
    settings: { alertsEnabled: settings.alerts_enabled, alertRecipients: settings.alert_recipients || [], alertDay: settings.alert_day },
    packs: lib.PACKS,
    kpis: lib.KPIS.map(d => ({
      key: d.key, label: d.label, pack: d.pack, source: d.source, unit: d.unit, direction: d.direction, how: d.how,
      enabled: !disabled.has(d.key),
      target: targets.has(d.key) ? targets.get(d.key).target : null,
      warning: targets.has(d.key) ? targets.get(d.key).warning : null,
    })),
  };
}

/**
 * Saves targets for one financial year + (optionally) enabled KPIs and alert
 * settings, in ONE transaction, logging every change.
 * body: { fyStart, targets: [{ key, target|null, warning|null }], enabled: { key: bool }, alerts: { enabled, recipients[], day } }
 */
async function saveConfig(companyId, user, body = {}) {
  const startMonth = await fetchFyStartMonth(companyId);
  const { fyStart, cleanTargets, disabled, alerts } = cleanConfigBody(body, startMonth);
  return writeConfig(companyId, user, fyStart, cleanTargets, disabled, alerts);
}

/**
 * Pure (Phase 7 — shared with group targets): validates a targets/settings save.
 * allowedKeys limits which KPIs may appear (a group only has the finance ones).
 * @returns {{ fyStart, cleanTargets, disabled, alerts }}
 */
function cleanConfigBody(body, startMonth, allowedKeys = null, whose = "the company's") {
  body = body || {};
  const allowed = k => !allowedKeys || allowedKeys.has(k);
  const fyStart = String(body.fyStart || '');
  if (!/^\d{4}-\d{2}-01$/.test(fyStart) || Number(fyStart.slice(5, 7)) !== startMonth) {
    throw new KpiError(400, `fyStart must be the first day of ${whose} financial year (month ${startMonth}).`);
  }
  const year = Number(fyStart.slice(0, 4));
  if (year < 2000 || year > 2100) throw new KpiError(400, 'Choose a financial year between 2000 and 2100');

  // validate targets
  const targets = Array.isArray(body.targets) ? body.targets : [];
  if (targets.length > lib.KPIS.length) throw new KpiError(400, 'Too many targets');
  const seen = new Set();
  const cleanTargets = targets.map(t => {
    const def = lib.BY_KEY.get(t && t.key);
    if (!def || !allowed(def.key)) throw new KpiError(400, `Unknown KPI "${t && t.key}"`);
    if (seen.has(def.key)) throw new KpiError(400, `${def.label} appears twice`);
    seen.add(def.key);
    const blank = v => v === null || v === undefined || v === '';
    if (blank(t.target)) {
      if (!blank(t.warning)) throw new KpiError(400, `${def.label}: a warning level needs a target`);
      return { key: def.key, target: null, warning: null };
    }
    const target = Number(t.target), warning = blank(t.warning) ? null : Number(t.warning);
    const err = lib.validateTarget(def, target, warning);
    if (err) throw new KpiError(400, err);
    return { key: def.key, target: Math.round(target * 10000) / 10000, warning: warning == null ? null : Math.round(warning * 10000) / 10000 };
  });

  // validate enabled flags + alerts
  let disabled = null;
  if (body.enabled && typeof body.enabled === 'object') {
    for (const k of Object.keys(body.enabled)) if (!lib.BY_KEY.has(k) || !allowed(k)) throw new KpiError(400, `Unknown KPI "${k}"`);
    disabled = lib.KPIS.filter(d => allowed(d.key) && body.enabled[d.key] === false).map(d => d.key);
  }
  let alerts = null;
  if (body.alerts && typeof body.alerts === 'object') {
    const recips = (Array.isArray(body.alerts.recipients) ? body.alerts.recipients : []).map(s => String(s).trim()).filter(Boolean);
    if (recips.length > 20) throw new KpiError(400, 'At most 20 alert recipients');
    const bad = recips.find(e => !EMAIL_RE.test(e) || e.length > 200);
    if (bad) throw new KpiError(400, `"${bad}" is not a valid e-mail address`);
    const day = Number(body.alerts.day == null ? 5 : body.alerts.day);
    if (!Number.isInteger(day) || day < 1 || day > 28) throw new KpiError(400, 'The alert day must be 1–28');
    alerts = { enabled: body.alerts.enabled === true, recipients: [...new Set(recips)], day };
  }
  return { fyStart, cleanTargets, disabled, alerts };
}

/** The transaction part of saveConfig (unchanged behaviour). */
async function writeConfig(companyId, user, fyStart, cleanTargets, disabled, alerts) {

  const uid = user?.userId || null, uname = userName(user);
  const client = await db.getClient();
  let changed = 0;
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO insights_kpi_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`, [companyId]);
    const { rows: [cur] } = await client.query('SELECT * FROM insights_kpi_settings WHERE company_id = $1 FOR UPDATE', [companyId]);
    const { rows: existing } = await client.query(
      'SELECT kpi_key, target, warning FROM insights_kpi_targets WHERE company_id = $1 AND fy_start = $2', [companyId, fyStart]);
    const old = new Map(existing.map(r => [r.kpi_key, { target: Number(r.target), warning: r.warning == null ? null : Number(r.warning) }]));

    for (const t of cleanTargets) {
      const o = old.get(t.key) || null;
      if (t.target === null) {
        if (!o) continue;
        await client.query('DELETE FROM insights_kpi_targets WHERE company_id = $1 AND kpi_key = $2 AND fy_start = $3', [companyId, t.key, fyStart]);
        await client.query(
          `INSERT INTO insights_kpi_changes (company_id, event, kpi_key, fy_start, old_target, old_warning, user_id, user_name)
           VALUES ($1, 'removed', $2, $3, $4, $5, $6, $7)`, [companyId, t.key, fyStart, o.target, o.warning, uid, uname]);
        changed++;
        continue;
      }
      if (o && o.target === t.target && o.warning === t.warning) continue;
      await client.query(
        `INSERT INTO insights_kpi_targets (company_id, kpi_key, fy_start, target, warning, updated_by_user_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (company_id, kpi_key, fy_start) DO UPDATE SET target = EXCLUDED.target, warning = EXCLUDED.warning,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
        [companyId, t.key, fyStart, t.target, t.warning, uid]);
      await client.query(
        `INSERT INTO insights_kpi_changes (company_id, event, kpi_key, fy_start, old_target, new_target, old_warning, new_warning, user_id, user_name)
         VALUES ($1, 'target', $2, $3, $4, $5, $6, $7, $8, $9)`,
        [companyId, t.key, fyStart, o ? o.target : null, t.target, o ? o.warning : null, t.warning, uid, uname]);
      changed++;
    }

    const notes = [];
    const nextDisabled = disabled === null ? cur.disabled_kpis : disabled;
    const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
    if (!same(nextDisabled, cur.disabled_kpis)) {
      const off = nextDisabled.filter(k => !(cur.disabled_kpis || []).includes(k));
      const on = (cur.disabled_kpis || []).filter(k => !nextDisabled.includes(k));
      if (off.length) notes.push('switched off: ' + off.join(', '));
      if (on.length) notes.push('switched on: ' + on.join(', '));
    }
    const nextAlerts = alerts || { enabled: cur.alerts_enabled, recipients: cur.alert_recipients || [], day: cur.alert_day };
    if (nextAlerts.enabled !== cur.alerts_enabled) notes.push(`alerts ${nextAlerts.enabled ? 'on' : 'off'}`);
    if (!same(nextAlerts.recipients, cur.alert_recipients)) notes.push(`alert recipients: ${nextAlerts.recipients.length ? nextAlerts.recipients.length + ' address(es)' : 'owners/accountants (default)'}`);
    if (nextAlerts.day !== cur.alert_day) notes.push(`alert day: ${nextAlerts.day}`);
    if (notes.length) {
      await client.query(
        `UPDATE insights_kpi_settings SET disabled_kpis = $2, alerts_enabled = $3, alert_recipients = $4, alert_day = $5,
           updated_by_user_id = $6, updated_at = NOW() WHERE company_id = $1`,
        [companyId, nextDisabled, nextAlerts.enabled, nextAlerts.recipients, nextAlerts.day, uid]);
      await client.query(
        `INSERT INTO insights_kpi_changes (company_id, event, detail, user_id, user_name) VALUES ($1, 'settings', $2, $3, $4)`,
        [companyId, notes.join('; ').slice(0, 1000), uid, uname]);
      changed++;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { changed, ...(await getConfig(companyId, fyStart)) };
}

async function listChanges(companyId, limit = 200) {
  const { rows } = await db.query(
    `SELECT id, event, kpi_key, to_char(fy_start, 'YYYY-MM-DD') AS fy_start, old_target, new_target, old_warning, new_warning, detail, user_name, created_at
       FROM insights_kpi_changes WHERE company_id = $1 ORDER BY id DESC LIMIT $2`,
    [companyId, Math.min(Math.max(Number(limit) || 200, 1), 1000)]);
  const num = v => (v == null ? null : Number(v));
  return rows.map(r => ({ ...r, label: r.kpi_key ? (lib.BY_KEY.get(r.kpi_key)?.label || r.kpi_key) : null,
    old_target: num(r.old_target), new_target: num(r.new_target), old_warning: num(r.old_warning), new_warning: num(r.new_warning) }));
}

// ─── Charlie retail extras (items per sale, trading days) ────────────────────

async function retailStats(companyId, from, to) {
  const { sql, params } = sales._internal.filteredSalesCte(companyId, from, to, {});
  const { rows } = await db.query(
    `WITH ${sql}
     SELECT COALESCE(SUM(fs.total_amount), 0) AS sales, COUNT(*)::int AS orders,
            COUNT(DISTINCT fs.created_at::date)::int AS trading_days,
            (SELECT COALESCE(SUM(si.quantity), 0) FROM sale_items si INNER JOIN fs f2 ON f2.id = si.sale_id) AS items
       FROM fs`, params);
  const ret = await sales.getReturns(companyId, from, to);
  const r0 = rows[0] || {};
  return { sales: Number(r0.sales) || 0, orders: r0.orders || 0, tradingDays: r0.trading_days || 0, items: Number(r0.items) || 0, returns: ret.amount };
}

// ─── Dashboard section ───────────────────────────────────────────────────────

/**
 * @param {object} a
 *   companyId, period, compare
 *   finance:  the finance section (or unavailable)
 *   raw:      { pl, prevPl, bal, balPrev, monthly: [{ month, pl, bal }] } from financeSection
 *   people, fleet, sales: the dashboard sections
 */
async function buildKpiSection({ companyId, period, compare, finance, raw, people, fleet, sales: salesSec }) {
  const available = {
    finance: !!(finance && finance.available && raw),
    sales: !!(salesSec && salesSec.available),
    people: !!(people && people.available),
    fleet: !!(fleet && fleet.available),
  };
  if (!available.finance && !available.sales) return { available: false, reason: 'no_data' };

  const startMonth = await fetchFyStartMonth(companyId);
  const fyStart = fyStartFor(period.to, startMonth);
  const [settings, targets] = await Promise.all([loadSettings(companyId), loadTargets(companyId, fyStart)]);
  const disabled = new Set(settings.disabled_kpis || []);

  const retail = available.sales && lib.KPIS.some(d => d.pack === 'retail' && !disabled.has(d.key))
    ? await retailStats(companyId, period.from, period.to) : null;
  const payroll = people && people.payroll
    ? { cost: people.payroll.costToCompany.value, complete: people.payroll.finalizedMonths === people.payroll.months.length && people.payroll.months.length > 0 }
    : null;

  const input = {
    days: daysInclusive(period.from, period.to),
    pl: raw ? raw.pl : null, prevPl: raw ? raw.prevPl : null, bal: raw ? raw.bal : null,
    payroll, headcount: people && people.available ? people.headcount : null,
    fleetCost: fleet && fleet.available ? fleet.runningCosts.value : null,
    retail,
  };
  const prevInput = raw ? {
    days: daysInclusive(compare.from, compare.to), pl: raw.prevPl, prevPl: null, bal: raw.balPrev,
    payroll: people && people.payroll ? { cost: people.payroll.costToCompany.previous, complete: payroll && payroll.complete } : null,
    headcount: input.headcount,
    fleetCost: fleet && fleet.available ? fleet.runningCosts.previous : null,
    retail: salesSec && salesSec.available ? { sales: salesSec.kpis.sales.previous, orders: salesSec.kpis.orders.previous } : null,
  } : null;

  // Monthly inputs for the sparklines (only what is cheap: Leo + payroll + fleet + basket)
  const monthly = (raw && raw.monthly) || [];
  const payTrend = people && people.payroll ? people.payroll.trend : null;
  const fleetTrend = fleet && fleet.available ? new Map((fleet.trend || []).map(t => [t.month, (t.fuel || 0) + (t.service || 0) + (t.renewal || 0)])) : null;
  const salesTrend = salesSec && salesSec.available ? salesSec.trend : null;
  const monthInputs = monthly.map((m, i) => {
    const [y, mm] = m.month.split('-').map(Number);
    const pi = payTrend ? payTrend.months.indexOf(m.month) : -1;
    const si = salesTrend ? salesTrend.months.indexOf(m.month) : -1;
    return {
      days: new Date(Date.UTC(y, mm, 0)).getUTCDate(),
      pl: m.pl, prevPl: i > 0 ? monthly[i - 1].pl : null, bal: m.bal,
      payroll: pi >= 0 ? { cost: payTrend.costToCompany[pi], complete: payTrend.costToCompany[pi] > 0 } : null,
      headcount: pi >= 0 ? payTrend.employeesPaid[pi] : null,
      fleetCost: fleetTrend ? (fleetTrend.get(m.month) || 0) : null,
      retail: si >= 0 ? { sales: salesTrend.sales[si], orders: salesTrend.orders[si] } : null,
    };
  });

  const items = lib.computeAll(input, available, disabled).map(({ def, value }) => {
    const t = targets.get(def.key) || null;
    let previous = null;
    if (prevInput) { try { previous = def.compute(prevInput); } catch (e) { previous = null; } }
    const series = monthInputs.map(mi => { try { return def.compute(mi); } catch (e) { return null; } });
    return {
      key: def.key, label: def.label, pack: def.pack, source: def.source, unit: def.unit, direction: def.direction, how: def.how,
      value, previous,
      target: t ? t.target : null, warning: t ? t.warning : null,
      status: lib.statusOf(def, value, t && t.target, t && t.warning),
      series: series.some(v => v != null) ? series : null,
    };
  });
  if (!items.length) return { available: false, reason: 'no_data' };

  return {
    available: true,
    source: 'Calculated from Ledger Leo, Paytime, Assets and Checkout Charlie',
    fyStart, fyLabel: fyLabel(fyStart),
    months: monthly.map(m => m.month),
    counts: {
      red: items.filter(i => i.status === 'red').length,
      amber: items.filter(i => i.status === 'amber').length,
      green: items.filter(i => i.status === 'green').length,
    },
    items,
  };
}

/** Keeps only the KPIs whose sources are all in the pack's chosen sections (used when freezing a pack). */
function filterForSections(kpis, sections) {
  if (!kpis || !kpis.available) return kpis || { available: false, reason: 'no_data' };
  const items = kpis.items.filter(i => {
    const def = lib.BY_KEY.get(i.key);
    return def && sections[def.source] && (def.needs || []).every(s => sections[s]);
  });
  if (!items.length) return { available: false, reason: 'excluded' };
  return { ...kpis, items, counts: {
    red: items.filter(i => i.status === 'red').length, amber: items.filter(i => i.status === 'amber').length, green: items.filter(i => i.status === 'green').length } };
}

module.exports = {
  KpiError,
  getConfig,
  saveConfig,
  listChanges,
  loadSettings,
  buildKpiSection,
  filterForSections,
  cleanConfigBody,
  _internal: { fyStartFor, fyLabel, daysInclusive, retailStats },
};
