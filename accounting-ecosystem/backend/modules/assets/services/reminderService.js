'use strict';

/**
 * ============================================================================
 * Expiry reminder e-mails — Assets + HR, one e-mail per company per day
 * ============================================================================
 * OPT-IN per company (asset_settings.reminders_enabled, default off), so no
 * client gets surprise e-mails when this is deployed.
 *
 * Content: items that are EXPIRED / OVERDUE or due within 14 days —
 *   Assets: licence discs, roadworthy, insurance and other renewals; services
 *   HR:     employee documents, training, contracts ending, probation ending
 * Disciplinary items are never put in an e-mail.
 * Recipients: asset_settings.reminder_recipients, or (when empty) the active
 * owners / administrators of the company.
 * Sent at most once per company per day (unique index on expiry_reminder_log),
 * from 07:00 South African time.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { todaySA } = require('../../../shared/utils/expiry');
const { buildFleetOverview } = require('./overviewService');
const { buildHrAttention } = require('../../hr/services/summaryService');
const { loadSettings } = require('./depreciationRunner');

const RECIPIENT_ROLES = ['business_owner', 'administrator', 'admin'];
const SEND_FROM_HOUR_SA = 7;
const RUN_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const words = s => String(s || '').replace(/_/g, ' ');

/** Pure: the e-mail for one company. */
function renderReminder(companyName, items, appUrl) {
  const expired = items.filter(i => i.urgency === 'expired');
  const due = items.filter(i => i.urgency === 'due');
  const subject = `${companyName}: ${expired.length} expired, ${due.length} due soon (Lorenco Ecosystem)`;
  const row = i => {
    const when = i.date ? i.date : (i.meterLeft != null ? `${i.meterLeft < 0 ? Math.abs(i.meterLeft) + ' over' : i.meterLeft + ' to go'}` : '');
    return `<tr><td style="padding:4px 10px 4px 0">${esc(i.app)}</td><td style="padding:4px 10px 4px 0">${esc(i.who)}</td>` +
      `<td style="padding:4px 10px 4px 0">${esc(words(i.what))}</td><td style="padding:4px 0">${esc(when)}</td></tr>`;
  };
  const table = (title, list) => !list.length ? '' :
    `<h3 style="margin:18px 0 6px">${esc(title)} (${list.length})</h3><table style="border-collapse:collapse;font-size:14px">` +
    `<tr style="text-align:left;color:#666"><th style="padding:4px 10px 4px 0">App</th><th style="padding:4px 10px 4px 0">For</th><th style="padding:4px 10px 4px 0">What</th><th>Date</th></tr>` +
    list.map(row).join('') + '</table>';
  const html = `<div style="font-family:Arial,sans-serif;color:#222">` +
    `<p>Good morning,</p><p>These items for <b>${esc(companyName)}</b> need attention:</p>` +
    table('Expired / overdue', expired) + table('Due within 14 days', due) +
    `<p style="margin-top:18px">Open the Assets or HR app on the <a href="${esc(appUrl)}">Lorenco Ecosystem</a> to update them.</p>` +
    `<p style="color:#888;font-size:12px">You get this e-mail because expiry reminders are switched on for this company (Assets → Settings).</p></div>`;
  const text = [`Items for ${companyName} that need attention:`, '']
    .concat(expired.map(i => `EXPIRED  ${i.app}  ${i.who}  ${words(i.what)}  ${i.date || ''}`))
    .concat(due.map(i => `DUE      ${i.app}  ${i.who}  ${words(i.what)}  ${i.date || ''}`))
    .concat(['', `Open ${appUrl} to update them.`]).join('\n');
  return { subject, html, text };
}

async function collectItems(companyId) {
  const items = [];
  const fleet = await buildFleetOverview(companyId, { windowDays: 14 });
  for (const i of fleet.items) {
    if (i.urgency === 'upcoming') continue;
    items.push({ app: 'Assets', who: i.assetName, what: i.kind === 'service' ? `service: ${i.title}` : i.title, date: i.date, meterLeft: i.meterLeft, urgency: i.urgency });
  }
  const hr = await buildHrAttention(companyId, { includeDisciplinary: false, windowDays: 14 });
  for (const i of hr.items) {
    if (i.urgency === 'upcoming') continue;
    items.push({ app: 'HR', who: i.employeeName, what: `${i.kind}: ${i.title}`, date: i.date, urgency: i.urgency });
  }
  return items;
}

async function recipientsFor(companyId, settings) {
  const fromSettings = (settings.reminder_recipients || []).map(s => String(s).trim()).filter(s => EMAIL_RE.test(s));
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

/**
 * @param {object} opts { force: send even if already sent today, dryRun: build only, send: injectable sender }
 */
async function sendCompanyReminder(companyId, { force = false, dryRun = false, send = null, today = todaySA() } = {}) {
  const settings = await loadSettings(companyId);
  if (!settings.reminders_enabled && !force && !dryRun) return { status: 'disabled' };
  if (!force && !dryRun) {
    const { data: sent } = await supabase.from('expiry_reminder_log').select('id').eq('company_id', companyId).eq('sent_on', today).eq('status', 'sent').maybeSingle();
    if (sent) return { status: 'already_sent' };
  }
  const items = await collectItems(companyId);
  if (!items.length) return { status: 'nothing_due', items: 0 };
  const recipients = await recipientsFor(companyId, settings);
  if (!recipients.length) return { status: 'no_recipients', items: items.length };

  const { data: company } = await supabase.from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  const name = (company && (company.trading_name || company.company_name)) || `Company ${companyId}`;
  const mail = renderReminder(name, items, process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard');
  if (dryRun) return { status: 'dry_run', items: items.length, recipients, subject: mail.subject, html: mail.html };

  const sender = send || require('../../../shared/services/email').sendEmail;
  const result = await sender({ to: recipients, subject: mail.subject, body: mail.text, html: mail.html });
  const ok = !!(result && result.success);
  // Unique (company, day) for 'sent' — a parallel instance that also sent loses the insert, which is harmless.
  await supabase.from('expiry_reminder_log').insert({
    company_id: companyId, sent_on: today, recipients, item_count: items.length,
    status: ok ? 'sent' : 'failed', error: ok ? null : String((result && result.message) || 'send failed').slice(0, 500),
  });
  return { status: ok ? 'sent' : 'failed', items: items.length, recipients, error: ok ? null : result && result.message };
}

function hourInSA(date = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', hour12: false }).format(date));
}

let _timer = null;
async function runDueReminders() {
  if (hourInSA() < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { data, error } = await supabase.from('asset_settings').select('company_id').eq('reminders_enabled', true);
  if (error) throw error;
  const out = { companies: 0, sent: 0 };
  for (const row of data || []) {
    out.companies++;
    try { const r = await sendCompanyReminder(row.company_id); if (r.status === 'sent') out.sent++; } catch (err) {
      console.error(`[expiry-reminders] company ${row.company_id}:`, err.message);
    }
  }
  return out;
}

function startReminderScheduler() {
  if (_timer || process.env.EXPIRY_REMINDER_SCHEDULER === 'off') return;
  const tick = () => runDueReminders()
    .then(r => { if (r && r.sent) console.log('[expiry-reminders]', JSON.stringify(r)); })
    .catch(err => console.error('[expiry-reminders] runner failed:', err.message));
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  if (first.unref) first.unref();
  _timer = setInterval(tick, RUN_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('🔁 Expiry reminder scheduler started (hourly, from 07:00 SAST)');
}

module.exports = { sendCompanyReminder, runDueReminders, startReminderScheduler, _internal: { renderReminder, hourInSA } };
