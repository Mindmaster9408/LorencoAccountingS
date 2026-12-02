'use strict';

/**
 * ============================================================================
 * Insights Phase 7 — key-ratio targets for saved groups (Ruan 2026-12-02)
 * ============================================================================
 * A group gets its OWN targets per financial year — the PARENT's financial
 * year — with the same green / amber / red rules as a company (kpiLibrary),
 * and an opt-in monthly "in the red" e-mail (groupAlertService).
 * Only the finance ratios exist for a group (the consolidation is Leo-only).
 * Validation is the company's own (kpiService.cleanConfigBody); every change
 * goes into the group's append-only change log.
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { fetchFyStartMonth } = require('../../accounting/services/glReportData');
const lib = require('./kpiLibrary');
const { cleanConfigBody, KpiError, _internal: { fyStartFor, fyLabel } } = require('./kpiService');
const { todaySA } = require('../../../shared/utils/expiry');

const GROUP_KPIS = lib.KPIS.filter(d => d.source === 'finance' && !(d.needs || []).some(s => s !== 'finance'));
const GROUP_KEYS = new Set(GROUP_KPIS.map(d => d.key));
const DEFAULT_SETTINGS = { disabled_kpis: [], alerts_enabled: false, alert_recipients: [], alert_day: 5 };

function userName(user) { return (user && (user.fullName || user.username || user.email)) || 'Unknown user'; }

async function loadGroupSettings(groupId) {
  const { rows } = await db.query(
    'SELECT disabled_kpis, alerts_enabled, alert_recipients, alert_day, updated_at FROM insights_group_kpi_settings WHERE group_id = $1', [groupId]);
  return rows[0] ? { ...DEFAULT_SETTINGS, ...rows[0] } : { ...DEFAULT_SETTINGS };
}

async function loadGroupTargets(groupId, fyStart) {
  const { rows } = await db.query(
    'SELECT kpi_key, target, warning FROM insights_group_kpi_targets WHERE group_id = $1 AND fy_start = $2', [groupId, fyStart]);
  return new Map(rows.map(r => [r.kpi_key, { target: Number(r.target), warning: r.warning == null ? null : Number(r.warning) }]));
}

async function groupFy(group, date) {
  const startMonth = await fetchFyStartMonth(group.parent_company_id);
  return { startMonth, fyStart: fyStartFor(date, startMonth) };
}

/** Library (finance ratios) + this group's settings and targets for one financial year. */
async function getGroupConfig(group, fyStartArg) {
  const { startMonth, fyStart: current } = await groupFy(group, todaySA());
  const fyStart = fyStartArg || current;
  if (!/^\d{4}-\d{2}-01$/.test(fyStart) || Number(fyStart.slice(5, 7)) !== startMonth) {
    throw new KpiError(400, `The parent company's financial year starts in month ${startMonth}.`);
  }
  const [settings, targets] = await Promise.all([loadGroupSettings(group.id), loadGroupTargets(group.id, fyStart)]);
  const disabled = new Set(settings.disabled_kpis || []);
  return {
    fyStart, fyLabel: fyLabel(fyStart), fyStartMonth: startMonth,
    settings: { alertsEnabled: settings.alerts_enabled, alertRecipients: settings.alert_recipients || [], alertDay: settings.alert_day },
    packs: lib.PACKS,
    kpis: GROUP_KPIS.map(d => ({
      key: d.key, label: d.label, pack: d.pack, source: d.source, unit: d.unit, direction: d.direction, how: d.how,
      enabled: !disabled.has(d.key),
      target: targets.has(d.key) ? targets.get(d.key).target : null,
      warning: targets.has(d.key) ? targets.get(d.key).warning : null,
    })),
  };
}

/** Saves group targets / settings in ONE transaction, logging every change in insights_group_changes. */
async function saveGroupConfig(group, user, body = {}) {
  const { startMonth } = await groupFy(group, todaySA());
  const { fyStart, cleanTargets, disabled, alerts } = cleanConfigBody(body, startMonth, GROUP_KEYS, "the parent company's");
  const uid = user?.userId || null, uname = userName(user);
  const log = (client, event, detail) => client.query(
    `INSERT INTO insights_group_changes (group_id, event, detail, user_id, user_name) VALUES ($1, $2, $3, $4, $5)`,
    [group.id, event, String(detail).slice(0, 1000), uid, uname]);
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO insights_group_kpi_settings (group_id) VALUES ($1) ON CONFLICT (group_id) DO NOTHING', [group.id]);
    const { rows: [cur] } = await client.query('SELECT * FROM insights_group_kpi_settings WHERE group_id = $1 FOR UPDATE', [group.id]);
    const { rows: existing } = await client.query(
      'SELECT kpi_key, target, warning FROM insights_group_kpi_targets WHERE group_id = $1 AND fy_start = $2', [group.id, fyStart]);
    const old = new Map(existing.map(r => [r.kpi_key, { target: Number(r.target), warning: r.warning == null ? null : Number(r.warning) }]));
    const label = k => (lib.BY_KEY.get(k) || {}).label || k;
    const fy = fyLabel(fyStart);
    for (const t of cleanTargets) {
      const o = old.get(t.key) || null;
      if (t.target === null) {
        if (!o) continue;
        await client.query('DELETE FROM insights_group_kpi_targets WHERE group_id = $1 AND kpi_key = $2 AND fy_start = $3', [group.id, t.key, fyStart]);
        await log(client, 'kpi_removed', `${label(t.key)} ${fy}: target ${o.target}${o.warning != null ? ' / warning ' + o.warning : ''} removed`);
        continue;
      }
      if (o && o.target === t.target && o.warning === t.warning) continue;
      await client.query(
        `INSERT INTO insights_group_kpi_targets (group_id, kpi_key, fy_start, target, warning, updated_by_user_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (group_id, kpi_key, fy_start) DO UPDATE SET target = EXCLUDED.target, warning = EXCLUDED.warning,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
        [group.id, t.key, fyStart, t.target, t.warning, uid]);
      await log(client, 'kpi_target', `${label(t.key)} ${fy}: target ${o ? o.target + ' → ' : ''}${t.target}${t.warning != null ? ', warning ' + t.warning : ''}`);
    }
    const notes = [];
    const nextDisabled = disabled === null ? cur.disabled_kpis : disabled;
    const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
    if (!same(nextDisabled, cur.disabled_kpis)) {
      const off = nextDisabled.filter(k => !(cur.disabled_kpis || []).includes(k));
      const on = (cur.disabled_kpis || []).filter(k => !nextDisabled.includes(k));
      if (off.length) notes.push('switched off: ' + off.map(label).join(', '));
      if (on.length) notes.push('switched on: ' + on.map(label).join(', '));
    }
    const nextAlerts = alerts || { enabled: cur.alerts_enabled, recipients: cur.alert_recipients || [], day: cur.alert_day };
    if (nextAlerts.enabled !== cur.alerts_enabled) notes.push(`monthly e-mail ${nextAlerts.enabled ? 'on' : 'off'}`);
    if (!same(nextAlerts.recipients, cur.alert_recipients)) notes.push(`recipients: ${nextAlerts.recipients.length ? nextAlerts.recipients.length + ' address(es)' : "the parent's people (default)"}`);
    if (nextAlerts.day !== cur.alert_day) notes.push(`e-mail day: ${nextAlerts.day}`);
    if (notes.length) {
      await client.query(
        `UPDATE insights_group_kpi_settings SET disabled_kpis = $2, alerts_enabled = $3, alert_recipients = $4, alert_day = $5,
           updated_by_user_id = $6, updated_at = NOW() WHERE group_id = $1`,
        [group.id, nextDisabled, nextAlerts.enabled, nextAlerts.recipients, nextAlerts.day, uid]);
      await log(client, 'kpi_settings', 'Key ratios: ' + notes.join('; '));
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return getGroupConfig(group, fyStart);
}

/**
 * Pure: group ratios with target status. input = consolidation.kpiInput (+ prevPl),
 * targets Map, disabled Set. Mirrors the company KPI section (kpiLibrary rules).
 */
function groupRatios(input, prevPl, targets, disabled) {
  return lib.computeAll({ days: input.days, pl: input.pl, prevPl: prevPl || null, bal: input.bal }, { finance: true }, disabled || new Set())
    .filter(({ def }) => GROUP_KEYS.has(def.key) && (prevPl || def.key !== 'revenue_growth_pct'))
    .map(({ def, value }) => {
      const t = targets && targets.get(def.key);
      return {
        key: def.key, label: def.label, pack: def.pack, unit: def.unit, direction: def.direction, how: def.how, value,
        target: t ? t.target : null, warning: t ? t.warning : null,
        status: lib.statusOf(def, value, t ? t.target : null, t ? t.warning : null),
      };
    });
}

module.exports = { GROUP_KPIS, getGroupConfig, saveGroupConfig, loadGroupSettings, loadGroupTargets, groupFy, groupRatios, _internal: { GROUP_KEYS } };
