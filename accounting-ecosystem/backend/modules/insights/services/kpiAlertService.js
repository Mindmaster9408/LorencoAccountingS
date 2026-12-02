'use strict';

/**
 * ============================================================================
 * Insights Phase 3b — monthly "KPIs in the red" e-mail
 * ============================================================================
 * OPT-IN per company (insights_kpi_settings.alerts_enabled, default off), so
 * no client gets surprise e-mails when this is deployed (same rule as the
 * Assets/HR expiry reminders).
 *
 *   * From the company's alert day (default the 5th, SA time, after 07:00) the
 *     PREVIOUS calendar month is evaluated once: KPIs + targets exactly as the
 *     dashboard shows them for that month.
 *   * Only when at least one KPI is RED an e-mail goes out. Amber KPIs are
 *     listed too, as a heads-up.
 *   * The e-mail holds NO figures — only KPI names and a link (same privacy
 *     rule as the report-pack e-mail). One e-mail per recipient.
 *   * Recipients: the company's alert list, or (empty) its active direct
 *     accountants, practice managers, administrators and business owners.
 *   * Logged in insights_kpi_alert_log; a unique index allows one
 *     sent / nothing_red / no_recipients row per company per month, so the
 *     hourly runner evaluates a month once. A failed send is retried next hour.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');
const { todaySA } = require('../../../shared/utils/expiry');
const { loadSettings } = require('./kpiService');

const RECIPIENT_ROLES = ['accountant', 'practice_manager', 'administrator', 'business_owner'];
const SEND_FROM_HOUR_SA = 7;
const RUN_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 7 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SYSTEM_READER = { userId: null, role: 'super_admin', isSuperAdmin: true, fullName: 'Insights alerts' };

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');

/** 'YYYY-MM' of the month before `today` and its first/last day. */
function previousMonth(today) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return { key: `${py}-${pad(pm)}`, from: `${py}-${pad(pm)}-01`, to: `${py}-${pad(pm)}-${pad(last)}` };
}

function monthName(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-ZA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Pure: the e-mail. red/amber are arrays of KPI labels — never values. */
function renderAlert(companyName, monthKey, red, amber, appUrl) {
  const month = monthName(monthKey);
  const subject = `${companyName}: ${red.length} key ratio${red.length === 1 ? '' : 's'} off target in ${month}`;
  const list = items => '<ul style="margin:6px 0 14px">' + items.map(l => `<li>${esc(l)}</li>`).join('') + '</ul>';
  const html = `<div style="font-family:Arial,sans-serif;color:#222">` +
    `<p>Good morning,</p>` +
    `<p>For <b>${esc(companyName)}</b>, these key ratios were <b>off target</b> in ${esc(month)}:</p>` + list(red) +
    (amber.length ? `<p>And these were in the warning band:</p>` + list(amber) : '') +
    `<p>Open <b>Insights</b> on the <a href="${esc(appUrl)}">Lorenco Ecosystem</a> to see the figures and targets.</p>` +
    `<p style="color:#888;font-size:12px">This e-mail holds no figures on purpose. You get it because KPI alerts are switched on for this company (Insights → Targets).</p></div>`;
  const text = [`For ${companyName}, these key ratios were off target in ${month}:`, ...red.map(l => `  - ${l}`)]
    .concat(amber.length ? ['', 'In the warning band:', ...amber.map(l => `  - ${l}`)] : [])
    .concat(['', `Open Insights on ${appUrl} to see the figures and targets.`]).join('\n');
  return { subject, html, text };
}

async function recipientsFor(companyId, settings) {
  const fromSettings = (settings.alert_recipients || []).map(s => String(s).trim()).filter(s => EMAIL_RE.test(s));
  if (fromSettings.length) return [...new Set(fromSettings)];
  const { data: access, error } = await supabase.from('user_company_access').select('user_id, role')
    .eq('company_id', companyId).eq('is_active', true).in('role', RECIPIENT_ROLES);
  if (error) throw error;
  const ids = [...new Set((access || []).map(a => a.user_id))];
  if (!ids.length) return [];
  const { data: users, error: uErr } = await supabase.from('users').select('email, is_active').in('id', ids);
  if (uErr) throw uErr;
  return [...new Set((users || []).filter(u => u.is_active !== false && EMAIL_RE.test(String(u.email || ''))).map(u => u.email.trim()))];
}

async function logResult(companyId, monthKey, recipients, red, status, error) {
  try {
    await db.query(
      `INSERT INTO insights_kpi_alert_log (company_id, period_month, recipients, red_kpis, status, error) VALUES ($1, $2, $3, $4, $5, $6)`,
      [companyId, monthKey, recipients, red, status, error ? String(error).slice(0, 500) : null]);
  } catch (err) {
    // unique (company, month) — a parallel instance already logged this month; harmless
    if (err.code !== '23505') throw err;
  }
}

/**
 * @param {object} opts { dryRun: build only (no send, no log), force: ignore opt-in + log, send: injectable sender, today }
 */
async function sendCompanyAlert(companyId, { dryRun = false, force = false, send = null, today = todaySA() } = {}) {
  const settings = await loadSettings(companyId);
  if (!settings.alerts_enabled && !dryRun && !force) return { status: 'disabled' };
  const month = previousMonth(today);
  if (!dryRun && !force) {
    const { rows } = await db.query(
      `SELECT 1 FROM insights_kpi_alert_log WHERE company_id = $1 AND period_month = $2 AND status IN ('sent','nothing_red','no_recipients')`,
      [companyId, month.key]);
    if (rows.length) return { status: 'already_done', month: month.key };
  }

  const { buildOverview } = require('./overviewService');   // lazy: overviewService → kpiService → (not this file)
  const overview = await buildOverview({ companyId, user: SYSTEM_READER, from: month.from, to: month.to, filters: {} });
  const items = (overview.kpis && overview.kpis.available && overview.kpis.items) || [];
  const red = items.filter(i => i.status === 'red').map(i => i.label);
  const amber = items.filter(i => i.status === 'amber').map(i => i.label);

  const { data: company } = await supabase.from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  const name = (company && (company.trading_name || company.company_name)) || `Company ${companyId}`;
  const mail = renderAlert(name, month.key, red, amber, process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard');
  const recipients = await recipientsFor(companyId, settings);

  if (dryRun) return { status: 'dry_run', month: month.key, red, amber, recipients, subject: red.length ? mail.subject : null, wouldSend: red.length > 0 && recipients.length > 0 };
  if (!red.length) { await logResult(companyId, month.key, [], [], 'nothing_red', null); return { status: 'nothing_red', month: month.key, amber }; }
  if (!recipients.length) { await logResult(companyId, month.key, [], red, 'no_recipients', null); return { status: 'no_recipients', month: month.key, red }; }

  const sender = send || require('../../../shared/services/email').sendEmail;
  let failed = null;
  for (const to of recipients) {   // one e-mail per person — nobody sees the others' addresses
    try {
      const r = await sender({ to, subject: mail.subject, body: mail.text, html: mail.html });
      if (!r || !r.success) failed = (r && r.message) || 'send failed';
    } catch (err) { failed = err.message; }
  }
  await logResult(companyId, month.key, recipients, red, failed ? 'failed' : 'sent', failed);
  return { status: failed ? 'failed' : 'sent', month: month.key, red, amber, recipients, error: failed };
}

function nowInSA(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(date);
  const get = t => Number((parts.find(p => p.type === t) || {}).value);
  return { day: get('day'), hour: get('hour') };
}

let _timer = null;
async function runDueAlerts({ now = new Date() } = {}) {
  const sa = nowInSA(now);
  if (sa.hour < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { rows } = await db.query(
    'SELECT company_id FROM insights_kpi_settings WHERE alerts_enabled = TRUE AND alert_day <= $1', [sa.day]);
  const out = { companies: 0, sent: 0 };
  for (const row of rows) {
    out.companies++;
    try { const r = await sendCompanyAlert(row.company_id); if (r.status === 'sent') out.sent++; } catch (err) {
      console.error(`[insights-kpi-alerts] company ${row.company_id}:`, err.message);
    }
  }
  // Phase 7: saved groups (opt-in per group) in the same hourly run
  try { const g = await require('./groupAlertService').runDueKpi({ now }); out.groups = g.groups || 0; out.sent += g.sent || 0; } catch (err) {
    console.error('[insights-kpi-alerts] groups:', err.message);
  }
  // Phase 8: automatic pack drafts + the monthly owner e-mail (opt-in per company)
  try { const a = await require('./packAutomationService').runDue({ now }); out.drafts = a.drafts || 0; out.sent += a.sent || 0; } catch (err) {
    console.error('[insights-kpi-alerts] pack automation:', err.message);
  }
  return out;
}

function startKpiAlertScheduler() {
  if (_timer || process.env.INSIGHTS_KPI_ALERT_SCHEDULER === 'off') return;
  const tick = () => runDueAlerts()
    .then(r => { if (r && r.sent) console.log('[insights-kpi-alerts]', JSON.stringify(r)); })
    .catch(err => console.error('[insights-kpi-alerts] runner failed:', err.message));
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  if (first.unref) first.unref();
  _timer = setInterval(tick, RUN_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('🔁 Insights KPI alert scheduler started (hourly, from 07:00 SAST on each company\'s alert day)');
}

module.exports = { sendCompanyAlert, runDueAlerts, startKpiAlertScheduler, recipientsFor, nowInSA, _internal: { renderAlert, previousMonth, nowInSA } };
