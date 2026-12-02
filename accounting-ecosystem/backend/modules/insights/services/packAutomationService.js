'use strict';

/**
 * ============================================================================
 * Insights Phase 8 — pack automation (Ruan 2026-12-02: owner experience)
 * ============================================================================
 * Both OPT-IN per company (insights_pack_automation), both logged once per
 * company per month (insights_pack_automation_log), both inside the existing
 * hourly runner (kpiAlertService.runDueAlerts — no extra timer):
 *
 *   * draft — from the chosen day (07:00 SA) a DRAFT report pack for LAST month
 *     is made: title, period, the chosen sections, and the "What changed" facts
 *     as the summary. It is marked auto_drafted. Never published automatically:
 *     the accountant checks, adds their view and publishes. If a pack for that
 *     month already exists (draft or published), nothing is made. The people who
 *     build packs get an e-mail "a draft is ready to check" — no figures.
 *   * owner_summary — from the chosen day, the owners get "your <month> figures
 *     are ready" with amount-free headlines (commentaryService.ownerHeadlines)
 *     and a link. NO figures, like every Insights e-mail.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const db = require('../../accounting/config/database');
const { hasPermission } = require('../../../config/permissions');
const packs = require('./packService');
const { ownerHeadlines } = require('./commentaryService');
const { _internal: K } = require('./kpiAlertService');
const { todaySA } = require('../../../shared/utils/expiry');

const SEND_FROM_HOUR_SA = 7;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SYSTEM_READER = { userId: null, role: 'super_admin', isSuperAdmin: true, fullName: 'Insights automation' };
const SECTION_KEYS = ['finance', 'sales', 'people', 'fleet', 'forecast'];
const DEFAULTS = { auto_draft_enabled: false, auto_draft_day: 3, draft_sections: { finance: true, sales: true, people: true, fleet: true, forecast: true },
  owner_summary_enabled: false, owner_summary_day: 7, owner_recipients: [] };

class AutomationError extends Error { constructor(status, message) { super(message); this.status = status; } }

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const appUrl = () => process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard';

function monthName(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-ZA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

async function loadAutomation(companyId) {
  const { rows } = await db.query('SELECT * FROM insights_pack_automation WHERE company_id = $1', [companyId]);
  return rows[0] ? { ...DEFAULTS, ...rows[0] } : { ...DEFAULTS };
}

/** Pure: validates a settings save. */
function validateAutomation(body) {
  const b = body || {};
  const out = {};
  const day = (v, name) => { const d = Number(v); if (!Number.isInteger(d) || d < 1 || d > 28) throw new AutomationError(400, `${name} must be a day 1–28`); return d; };
  if (b.auto_draft_enabled !== undefined) out.auto_draft_enabled = b.auto_draft_enabled === true;
  if (b.auto_draft_day !== undefined) out.auto_draft_day = day(b.auto_draft_day, 'The draft day');
  if (b.owner_summary_enabled !== undefined) out.owner_summary_enabled = b.owner_summary_enabled === true;
  if (b.owner_summary_day !== undefined) out.owner_summary_day = day(b.owner_summary_day, 'The e-mail day');
  if (b.draft_sections !== undefined) {
    const src = b.draft_sections && typeof b.draft_sections === 'object' ? b.draft_sections : null;
    if (!src) throw new AutomationError(400, 'draft_sections must be an object');
    for (const k of Object.keys(src)) if (!SECTION_KEYS.includes(k)) throw new AutomationError(400, `Unknown section "${k}"`);
    out.draft_sections = Object.fromEntries(SECTION_KEYS.map(k => [k, src[k] === true]));
    if (!SECTION_KEYS.some(k => out.draft_sections[k])) throw new AutomationError(400, 'Choose at least one section for the draft');
  }
  if (b.owner_recipients !== undefined) {
    const list = (Array.isArray(b.owner_recipients) ? b.owner_recipients : String(b.owner_recipients || '').split(/[,;\s]+/)).map(s => String(s).trim()).filter(Boolean);
    if (list.length > 20) throw new AutomationError(400, 'At most 20 e-mail addresses');
    const bad = list.find(s => !EMAIL_RE.test(s));
    if (bad) throw new AutomationError(400, `Not a valid e-mail address: ${bad}`);
    out.owner_recipients = [...new Set(list)];
  }
  return out;
}

async function saveAutomation(companyId, user, body) {
  const v = validateAutomation(body);
  if (!Object.keys(v).length) throw new AutomationError(400, 'Nothing to save');
  const cur = await loadAutomation(companyId);
  const next = { ...cur, ...v };
  await db.query(
    `INSERT INTO insights_pack_automation (company_id, auto_draft_enabled, auto_draft_day, draft_sections, owner_summary_enabled, owner_summary_day, owner_recipients, updated_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
     ON CONFLICT (company_id) DO UPDATE SET auto_draft_enabled = EXCLUDED.auto_draft_enabled, auto_draft_day = EXCLUDED.auto_draft_day,
       draft_sections = EXCLUDED.draft_sections, owner_summary_enabled = EXCLUDED.owner_summary_enabled, owner_summary_day = EXCLUDED.owner_summary_day,
       owner_recipients = EXCLUDED.owner_recipients, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()`,
    [companyId, next.auto_draft_enabled, next.auto_draft_day, JSON.stringify(next.draft_sections), next.owner_summary_enabled, next.owner_summary_day, next.owner_recipients, user && user.userId ? user.userId : null]);
  return loadAutomation(companyId);
}

async function logResult(companyId, kind, month, status, { packId = null, recipients = [], error = null } = {}) {
  try {
    await db.query(
      `INSERT INTO insights_pack_automation_log (company_id, kind, period_month, status, pack_id, recipients, error) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [companyId, kind, month, status, packId, recipients, error ? String(error).slice(0, 500) : null]);
  } catch (err) {
    if (err.code !== '23505') throw err;
  }
}

async function alreadyDone(companyId, kind, month) {
  const { rows } = await db.query(
    `SELECT 1 FROM insights_pack_automation_log WHERE company_id = $1 AND kind = $2 AND period_month = $3 AND status IN ('created','exists','sent','nothing','no_recipients')`,
    [companyId, kind, month]);
  return rows.length > 0;
}

async function companyName(companyId) {
  const { data } = await supabase.from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  return (data && (data.trading_name || data.company_name)) || `Company ${companyId}`;
}

/** Active users of the company whose role may build packs (INSIGHTS_PACKS.MANAGE), with an e-mail. */
async function packBuilders(companyId) {
  const { data: access, error } = await supabase.from('user_company_access').select('user_id, role').eq('company_id', companyId).eq('is_active', true);
  if (error) throw error;
  const ids = [...new Set((access || []).filter(a => hasPermission(a.role, 'INSIGHTS_PACKS', 'MANAGE')).map(a => a.user_id))];
  if (!ids.length) return [];
  const { data: users, error: uErr } = await supabase.from('users').select('email, is_active, is_super_admin').in('id', ids);
  if (uErr) throw uErr;
  return [...new Set((users || []).filter(u => u.is_active !== false && !u.is_super_admin && EMAIL_RE.test(String(u.email || ''))).map(u => u.email.trim()))];
}

/** Pure: the "draft ready" e-mail (no figures). */
function renderDraftNotice(name, monthKey, url) {
  const month = monthName(monthKey);
  return {
    subject: `${name}: draft report pack for ${month} is ready to check`,
    html: `<div style="font-family:Arial,sans-serif;color:#222"><p>Good morning,</p><p>Insights has made a <b>draft</b> report pack for <b>${esc(name)}</b> for ${esc(month)}, with the "What changed" points as a first summary.</p>` +
      `<p>Open <b>Insights → Report packs</b> on the <a href="${esc(url)}">Lorenco Ecosystem</a> to check it, add your own view and publish it to the owner. Nothing is sent to the owner until you publish.</p>` +
      `<p style="color:#888;font-size:12px">This e-mail holds no figures on purpose. You get it because automatic drafts are switched on for this company.</p></div>`,
    text: `Insights has made a draft report pack for ${name} for ${month}. Open Insights → Report packs on ${url} to check and publish it. Nothing is sent to the owner until you publish.`,
  };
}

/** Pure: the owner e-mail — headlines without amounts + a link. */
function renderOwnerSummary(name, monthKey, headlines, hasPack, url) {
  const month = monthName(monthKey);
  const list = headlines.length ? '<ul style="margin:6px 0 14px">' + headlines.map(h => `<li>${esc(h)}</li>`).join('') + '</ul>' : '';
  return {
    subject: `${name}: your ${month} figures are ready`,
    html: `<div style="font-family:Arial,sans-serif;color:#222"><p>Good morning,</p><p>Your figures for <b>${esc(month)}</b> are ready in <b>Insights</b>.</p>` +
      (list ? `<p>In short:</p>${list}` : '') +
      (hasPack ? '<p>Your accountant has also published a report pack for this month.</p>' : '') +
      `<p>Open <b>Insights</b> on the <a href="${esc(url)}">Lorenco Ecosystem</a> to see the figures.</p>` +
      `<p style="color:#888;font-size:12px">This e-mail holds no figures on purpose. You get it because the monthly summary is switched on for this company.</p></div>`,
    text: [`Your figures for ${month} are ready in Insights.`, ...headlines.map(h => `  - ${h}`), hasPack ? 'Your accountant has also published a report pack for this month.' : '', `Open Insights on ${url}.`].filter(Boolean).join('\n'),
  };
}

async function sendAll(recipients, mail, send) {
  const sender = send || require('../../../shared/services/email').sendEmail;
  let failed = null;
  for (const to of recipients) {
    try { const r = await sender({ to, subject: mail.subject, body: mail.text, html: mail.html }); if (!r || !r.success) failed = (r && r.message) || 'send failed'; }
    catch (err) { failed = err.message; }
  }
  return failed;
}

/** Makes last month's draft for one company. opts: { dryRun, force, send, today } */
async function runDraft(companyId, { dryRun = false, force = false, send = null, today = todaySA() } = {}) {
  const s = await loadAutomation(companyId);
  if (!s.auto_draft_enabled && !dryRun && !force) return { status: 'disabled' };
  const month = K.previousMonth(today);
  if (!dryRun && !force && await alreadyDone(companyId, 'draft', month.key)) return { status: 'already_done', month: month.key };
  const { rows: existing } = await db.query(
    `SELECT id, status FROM insights_report_packs WHERE company_id = $1 AND group_id IS NULL AND status IN ('draft','published') AND period_from = $2 AND period_to = $3 LIMIT 1`,
    [companyId, month.from, month.to]);
  if (existing.length) {
    if (!dryRun) await logResult(companyId, 'draft', month.key, 'exists', { packId: existing[0].id });
    return { status: 'exists', month: month.key, packId: existing[0].id };
  }
  const { buildOverview } = require('./overviewService');
  const ov = await buildOverview({ companyId, user: SYSTEM_READER, from: month.from, to: month.to, filters: {} });
  const facts = ov.commentary && ov.commentary.available ? ov.commentary.facts.map(f => f.text) : [];
  const summary = ['Draft made automatically from the figures — please check, add your own view and publish.', '', ...facts].join('\n').slice(0, 20000);
  const body = { title: `Management report — ${monthName(month.key)}`, periodFrom: month.from, periodTo: month.to, summary, sections: s.draft_sections, sectionNotes: {} };
  if (dryRun) return { status: 'dry_run', month: month.key, title: body.title, facts: facts.length, sections: s.draft_sections };
  const pack = await packs.createDraft(companyId, SYSTEM_READER, body);
  await db.query('UPDATE insights_report_packs SET auto_drafted = TRUE WHERE id = $1 AND status = $2', [pack.id, 'draft']);
  const name = await companyName(companyId);
  const recipients = await packBuilders(companyId);
  const failed = recipients.length ? await sendAll(recipients, renderDraftNotice(name, month.key, appUrl()), send) : null;
  await logResult(companyId, 'draft', month.key, failed ? 'failed' : 'created', { packId: pack.id, recipients, error: failed });
  return { status: 'created', month: month.key, packId: pack.id, recipients, error: failed };
}

/** The monthly owner e-mail for one company. opts: { dryRun, force, send, today } */
async function runOwnerSummary(companyId, { dryRun = false, force = false, send = null, today = todaySA() } = {}) {
  const s = await loadAutomation(companyId);
  if (!s.owner_summary_enabled && !dryRun && !force) return { status: 'disabled' };
  const month = K.previousMonth(today);
  if (!dryRun && !force && await alreadyDone(companyId, 'owner_summary', month.key)) return { status: 'already_done', month: month.key };
  const { buildOverview } = require('./overviewService');
  const ov = await buildOverview({ companyId, user: SYSTEM_READER, from: month.from, to: month.to, filters: {} });
  const fin = ov.finance;
  // the same raw figures the dashboard's commentary uses
  const headlines = fin && fin.available ? ownerHeadlines({ finance: fin, raw: { pl: { operatingIncome: fin.kpis.revenue.value, netProfit: fin.kpis.netProfit.value },
    prevPl: { operatingIncome: fin.kpis.revenue.previous, netProfit: fin.kpis.netProfit.previous } }, kpis: ov.kpis }) : [];
  const { rows: pub } = await db.query(
    `SELECT 1 FROM insights_report_packs WHERE company_id = $1 AND group_id IS NULL AND status = 'published' AND period_from = $2 AND period_to = $3 LIMIT 1`,
    [companyId, month.from, month.to]);
  const recipients = s.owner_recipients && s.owner_recipients.length ? s.owner_recipients : (await packs.eligibleRecipients(companyId)).map(r => r.email);
  const mail = renderOwnerSummary(await companyName(companyId), month.key, headlines, pub.length > 0, appUrl());
  if (dryRun) return { status: 'dry_run', month: month.key, headlines, recipients, subject: mail.subject, wouldSend: recipients.length > 0 && !!(fin && fin.available) };
  if (!fin || !fin.available) { await logResult(companyId, 'owner_summary', month.key, 'nothing'); return { status: 'nothing', month: month.key }; }
  if (!recipients.length) { await logResult(companyId, 'owner_summary', month.key, 'no_recipients'); return { status: 'no_recipients', month: month.key }; }
  const failed = await sendAll(recipients, mail, send);
  await logResult(companyId, 'owner_summary', month.key, failed ? 'failed' : 'sent', { recipients, error: failed });
  return { status: failed ? 'failed' : 'sent', month: month.key, headlines, recipients, error: failed };
}

function nowInSA(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(date);
  const get = t => Number((parts.find(p => p.type === t) || {}).value);
  return { day: get('day'), hour: get('hour') };
}

/** Called by the hourly KPI runner. */
async function runDue({ now = new Date() } = {}) {
  const sa = nowInSA(now);
  if (sa.hour < SEND_FROM_HOUR_SA) return { skipped: 'before 07:00' };
  const { rows } = await db.query(
    `SELECT company_id, auto_draft_enabled AND auto_draft_day <= $1 AS draft, owner_summary_enabled AND owner_summary_day <= $1 AS owner
       FROM insights_pack_automation WHERE (auto_draft_enabled AND auto_draft_day <= $1) OR (owner_summary_enabled AND owner_summary_day <= $1)`, [sa.day]);
  const out = { companies: rows.length, drafts: 0, sent: 0 };
  for (const r of rows) {
    if (r.draft) { try { if ((await runDraft(r.company_id)).status === 'created') out.drafts++; } catch (err) { console.error(`[insights-automation] draft ${r.company_id}:`, err.message); } }
    if (r.owner) { try { if ((await runOwnerSummary(r.company_id)).status === 'sent') out.sent++; } catch (err) { console.error(`[insights-automation] owner ${r.company_id}:`, err.message); } }
  }
  return out;
}

module.exports = { AutomationError, loadAutomation, saveAutomation, runDraft, runOwnerSummary, runDue,
  _internal: { validateAutomation, renderDraftNotice, renderOwnerSummary, monthName } };
