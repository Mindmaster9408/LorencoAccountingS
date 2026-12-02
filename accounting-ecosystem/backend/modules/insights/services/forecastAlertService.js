'use strict';

/**
 * ============================================================================
 * Insights Phase 5 — weekly low-cash e-mail
 * ============================================================================
 * OPT-IN per company (insights_forecast_settings.alerts_enabled + min_cash),
 * so nobody gets a surprise e-mail when this is deployed.
 *
 *   * Every Monday from 07:00 (SA time) the company's 13-week cash forecast
 *     (BASE scenario, exactly as the Forecast tab shows it) is built once.
 *   * Only when a forecast week closes BELOW the minimum an e-mail goes out,
 *     naming the first such week. It holds NO amounts (same privacy rule as
 *     the KPI and report-pack e-mails) — only the week and a link.
 *   * Recipients: the company's list, or (empty) its active accountants,
 *     practice managers, administrators and business owners (kpiAlertService).
 *   * Logged in insights_forecast_alert_log; one sent / nothing_low /
 *     no_recipients row per company per week (unique index). A failed send is
 *     retried next hour.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');
const forecast = require('./forecastService');
const { recipientsFor } = require('./kpiAlertService');

const SEND_FROM_HOUR_SA = 7;
const RUN_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 9 * 60 * 1000;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function niceDate(s) {
  const d = new Date(String(s).slice(0, 10) + 'T00:00:00Z');
  return d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Pure: the e-mail — a week, never an amount. */
function renderAlert(companyName, firstLowWeekStart, weeksLow, appUrl) {
  const when = niceDate(firstLowWeekStart);
  const subject = `${companyName}: cash may drop below your minimum from the week of ${when}`;
  const html = `<div style="font-family:Arial,sans-serif;color:#222">` +
    `<p>Good morning,</p>` +
    `<p>The 13-week cash forecast for <b>${esc(companyName)}</b> shows the bank balance going <b>below the minimum you set</b> ` +
    `in the week starting <b>${esc(when)}</b>${weeksLow > 1 ? ` (${weeksLow} of the next 13 weeks)` : ''}.</p>` +
    `<p>Open <b>Insights → Forecast</b> on the <a href="${esc(appUrl)}">Lorenco Ecosystem</a> to see the figures, what drives them and the best/worst cases.</p>` +
    `<p style="color:#888;font-size:12px">This e-mail holds no figures on purpose. You get it because the low-cash warning is switched on for this company (Insights → Forecast → Settings).</p></div>`;
  const text = [
    `The 13-week cash forecast for ${companyName} shows the bank balance going below the minimum you set in the week starting ${when}${weeksLow > 1 ? ` (${weeksLow} of the next 13 weeks)` : ''}.`,
    '', `Open Insights → Forecast on ${appUrl} to see the figures.`,
  ].join('\n');
  return { subject, html, text };
}

async function logResult(companyId, weekStart, status, firstLow, recipients, error) {
  try {
    await db.query(
      `INSERT INTO insights_forecast_alert_log (company_id, week_start, status, first_low_week, recipients, error) VALUES ($1, $2, $3, $4, $5, $6)`,
      [companyId, weekStart, status, firstLow, recipients, error ? String(error).slice(0, 500) : null]);
  } catch (err) {
    if (err.code !== '23505') throw err;   // another instance already logged this week
  }
}

/**
 * @param {object} opts { dryRun: build only (no send, no log), force: ignore opt-in + done check, send: injectable sender, today }
 */
async function sendCompanyAlert(companyId, { dryRun = false, force = false, send = null, today = forecast.todaySA() } = {}) {
  const settings = await forecast.loadSettings({ companyId });
  if (settings.min_cash == null) return { status: 'no_minimum' };
  if (!settings.alerts_enabled && !dryRun && !force) return { status: 'disabled' };
  const weekStart = forecast.mondayOf(today);
  if (!dryRun && !force) {
    const { rows } = await db.query(
      `SELECT 1 FROM insights_forecast_alert_log WHERE company_id = $1 AND week_start = $2 AND status IN ('sent','nothing_low','no_recipients')`,
      [companyId, weekStart]);
    if (rows.length) return { status: 'already_done', weekStart };
  }

  const f = await forecast.companyCash13(companyId, { asOf: today, scenario: 'base', settings });
  if (!f.available) return { status: 'no_data' };
  const low = f.weeks.filter(w => w.closing < settings.min_cash);
  const firstLow = low.length ? low[0].start : null;

  const { data: company } = await supabase.from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  const name = (company && (company.trading_name || company.company_name)) || `Company ${companyId}`;
  const recipients = await recipientsFor(companyId, settings);
  const mail = firstLow ? renderAlert(name, firstLow, low.length, process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard') : null;

  if (dryRun) return { status: 'dry_run', weekStart, firstLowWeek: firstLow, weeksLow: low.length, recipients, subject: mail ? mail.subject : null, wouldSend: !!firstLow && recipients.length > 0 };
  if (!firstLow) { await logResult(companyId, weekStart, 'nothing_low', null, [], null); return { status: 'nothing_low', weekStart }; }
  if (!recipients.length) { await logResult(companyId, weekStart, 'no_recipients', firstLow, [], null); return { status: 'no_recipients', weekStart, firstLowWeek: firstLow }; }

  const sender = send || require('../../../shared/services/email').sendEmail;
  let failed = null;
  for (const to of recipients) {   // one e-mail per person
    try {
      const r = await sender({ to, subject: mail.subject, body: mail.text, html: mail.html });
      if (!r || !r.success) failed = (r && r.message) || 'send failed';
    } catch (err) { failed = err.message; }
  }
  await logResult(companyId, weekStart, failed ? 'failed' : 'sent', firstLow, recipients, failed);
  return { status: failed ? 'failed' : 'sent', weekStart, firstLowWeek: firstLow, weeksLow: low.length, recipients, error: failed };
}

function nowInSA(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  return { weekday: get('weekday'), hour: Number(get('hour')) };
}

let _timer = null;
async function runDueAlerts({ now = new Date() } = {}) {
  const sa = nowInSA(now);
  if (sa.hour < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { rows } = await db.query(
    'SELECT company_id FROM insights_forecast_settings WHERE company_id IS NOT NULL AND alerts_enabled = TRUE AND min_cash IS NOT NULL');
  const out = { companies: 0, sent: 0 };
  for (const row of rows) {
    out.companies++;
    try { const r = await sendCompanyAlert(row.company_id); if (r.status === 'sent') out.sent++; } catch (err) {
      console.error(`[insights-cash-alerts] company ${row.company_id}:`, err.message);
    }
  }
  // Phase 7: saved groups (opt-in per group) in the same hourly run
  try { const g = await require('./groupAlertService').runDueCash({ now }); out.groups = g.groups || 0; out.sent += g.sent || 0; } catch (err) {
    console.error('[insights-cash-alerts] groups:', err.message);
  }
  return out;
}

function startForecastAlertScheduler() {
  if (_timer || process.env.INSIGHTS_CASH_ALERT_SCHEDULER === 'off') return;
  const tick = () => runDueAlerts()
    .then(r => { if (r && r.sent) console.log('[insights-cash-alerts]', JSON.stringify(r)); })
    .catch(err => console.error('[insights-cash-alerts] runner failed:', err.message));
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  if (first.unref) first.unref();
  _timer = setInterval(tick, RUN_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('🔁 Insights low-cash scheduler started (hourly; one evaluation per company per week from Monday 07:00 SAST)');
}

module.exports = { sendCompanyAlert, runDueAlerts, startForecastAlertScheduler, _internal: { renderAlert, nowInSA } };
