'use strict';

/**
 * ============================================================================
 * Insights Phase 7 — e-mails for saved groups (Ruan 2026-12-02)
 * ============================================================================
 * Both OPT-IN per group, both without amounts (same privacy rule as the
 * company e-mails), both logged in insights_group_alert_log (one evaluated row
 * per group + kind + period; a failed send is retried next hour):
 *   * kpi  — monthly, from the group's alert day (07:00 SA): the PREVIOUS month's
 *            consolidated key ratios against the group's targets; sent only when
 *            at least one is red (amber listed as a heads-up). Names only.
 *   * cash — weekly from Monday 07:00: the group's 13-week cash forecast (base);
 *            sent only when a week goes below the group's minimum. Week only.
 * Recipients: the group's own list, or (empty) the PARENT company's active
 * accountants, practice managers, administrators and business owners.
 * Runs inside the existing hourly KPI / low-cash runners (no extra timer).
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { recipientsFor, _internal: K } = require('./kpiAlertService');
const forecast = require('./forecastService');
const { _internal: F } = require('./forecastAlertService');

const SEND_FROM_HOUR_SA = 7;

function nowInSA(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(date);
  const get = t => Number((parts.find(p => p.type === t) || {}).value);
  return { day: get('day'), hour: get('hour') };
}

async function logResult(groupId, kind, periodKey, status, detail, recipients, error) {
  try {
    await db.query(
      `INSERT INTO insights_group_alert_log (group_id, kind, period_key, status, detail, recipients, error) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [groupId, kind, periodKey, status, detail || [], recipients || [], error ? String(error).slice(0, 500) : null]);
  } catch (err) {
    if (err.code !== '23505') throw err;   // already evaluated (parallel instance)
  }
}

async function alreadyDone(groupId, kind, periodKey) {
  const { rows } = await db.query(
    `SELECT 1 FROM insights_group_alert_log WHERE group_id = $1 AND kind = $2 AND period_key = $3 AND status IN ('sent','nothing','no_recipients')`,
    [groupId, kind, periodKey]);
  return rows.length > 0;
}

async function sendAll(recipients, mail, send) {
  const sender = send || require('../../../shared/services/email').sendEmail;
  let failed = null;
  for (const to of recipients) {   // one e-mail per person — nobody sees the others' addresses
    try {
      const r = await sender({ to, subject: mail.subject, body: mail.text, html: mail.html });
      if (!r || !r.success) failed = (r && r.message) || 'send failed';
    } catch (err) { failed = err.message; }
  }
  return failed;
}

async function groupRecipients(group, list) {
  return recipientsFor(group.parent_company_id, { alert_recipients: list || [] });
}

const appUrl = () => process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard';

/** Monthly "key ratios in the red" e-mail for one group. opts: { dryRun, force, send, today } */
async function sendGroupKpiAlert(group, { dryRun = false, force = false, send = null, today = forecast.todaySA() } = {}) {
  const gk = require('./groupKpiService');
  const settings = await gk.loadGroupSettings(group.id);
  if (!settings.alerts_enabled && !dryRun && !force) return { status: 'disabled' };
  const month = K.previousMonth(today);
  if (!dryRun && !force && await alreadyDone(group.id, 'kpi', month.key)) return { status: 'already_done', month: month.key };
  const { consolidateInsights } = require('./groupInsightsService');
  const c = await consolidateInsights(group, month.from, month.to, { enqueue: false });
  const red = (c.ratios || []).filter(r => r.status === 'red').map(r => r.label);
  const amber = (c.ratios || []).filter(r => r.status === 'amber').map(r => r.label);
  const mail = K.renderAlert(`Group ${group.name}`, month.key, red, amber, appUrl());
  const recipients = await groupRecipients(group, settings.alert_recipients);
  if (dryRun) return { status: 'dry_run', month: month.key, red, amber, recipients, subject: red.length ? mail.subject : null, wouldSend: red.length > 0 && recipients.length > 0 };
  if (!red.length) { await logResult(group.id, 'kpi', month.key, 'nothing', amber, [], null); return { status: 'nothing_red', month: month.key, amber }; }
  if (!recipients.length) { await logResult(group.id, 'kpi', month.key, 'no_recipients', red, [], null); return { status: 'no_recipients', month: month.key, red }; }
  const failed = await sendAll(recipients, mail, send);
  await logResult(group.id, 'kpi', month.key, failed ? 'failed' : 'sent', red, recipients, failed);
  return { status: failed ? 'failed' : 'sent', month: month.key, red, amber, recipients, error: failed };
}

/** Weekly low-cash e-mail for one group. opts: { dryRun, force, send, today } */
async function sendGroupCashAlert(group, { dryRun = false, force = false, send = null, today = forecast.todaySA() } = {}) {
  const settings = await forecast.loadSettings({ groupId: group.id });
  if (settings.min_cash == null) return { status: 'no_minimum' };
  if (!settings.alerts_enabled && !dryRun && !force) return { status: 'disabled' };
  const weekStart = forecast.mondayOf(today);
  if (!dryRun && !force && await alreadyDone(group.id, 'cash', weekStart)) return { status: 'already_done', weekStart };
  const f = await forecast.groupCash13(group, { asOf: today, scenario: 'base', settings });
  if (!f.available) return { status: 'no_data' };
  const low = f.weeks.filter(w => w.closing < settings.min_cash);
  const firstLow = low.length ? low[0].start : null;
  const recipients = await groupRecipients(group, settings.alert_recipients);
  const mail = firstLow ? F.renderAlert(`Group ${group.name}`, firstLow, low.length, appUrl()) : null;
  if (dryRun) return { status: 'dry_run', weekStart, firstLowWeek: firstLow, weeksLow: low.length, recipients, subject: mail ? mail.subject : null, wouldSend: !!firstLow && recipients.length > 0 };
  if (!firstLow) { await logResult(group.id, 'cash', weekStart, 'nothing', [], [], null); return { status: 'nothing_low', weekStart }; }
  if (!recipients.length) { await logResult(group.id, 'cash', weekStart, 'no_recipients', [firstLow], [], null); return { status: 'no_recipients', weekStart, firstLowWeek: firstLow }; }
  const failed = await sendAll(recipients, mail, send);
  await logResult(group.id, 'cash', weekStart, failed ? 'failed' : 'sent', [firstLow], recipients, failed);
  return { status: failed ? 'failed' : 'sent', weekStart, firstLowWeek: firstLow, weeksLow: low.length, recipients, error: failed };
}

async function activeGroup(id) {
  const { loadGroup } = require('./consolidationService');
  const g = await loadGroup(id);
  return g && g.is_active ? g : null;
}

/** Called by the hourly KPI runner (kpiAlertService.runDueAlerts). */
async function runDueKpi({ now = new Date() } = {}) {
  const sa = nowInSA(now);
  if (sa.hour < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { rows } = await db.query('SELECT group_id FROM insights_group_kpi_settings WHERE alerts_enabled = TRUE AND alert_day <= $1', [sa.day]);
  const out = { groups: 0, sent: 0 };
  for (const r of rows) {
    try {
      const g = await activeGroup(r.group_id);
      if (!g) continue;
      out.groups++;
      if ((await sendGroupKpiAlert(g)).status === 'sent') out.sent++;
    } catch (err) { console.error(`[insights-group-alerts] kpi group ${r.group_id}:`, err.message); }
  }
  return out;
}

/** Called by the hourly low-cash runner (forecastAlertService.runDueAlerts). */
async function runDueCash({ now = new Date() } = {}) {
  const sa = nowInSA(now);
  if (sa.hour < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { rows } = await db.query('SELECT group_id FROM insights_forecast_settings WHERE group_id IS NOT NULL AND alerts_enabled = TRUE AND min_cash IS NOT NULL');
  const out = { groups: 0, sent: 0 };
  for (const r of rows) {
    try {
      const g = await activeGroup(r.group_id);
      if (!g) continue;
      out.groups++;
      if ((await sendGroupCashAlert(g)).status === 'sent') out.sent++;
    } catch (err) { console.error(`[insights-group-alerts] cash group ${r.group_id}:`, err.message); }
  }
  return out;
}

module.exports = { sendGroupKpiAlert, sendGroupCashAlert, runDueKpi, runDueCash };
