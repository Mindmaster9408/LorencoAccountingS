/**
 * ============================================================================
 * Insights — monthly report packs (Phase 2, 2026-12-01)
 * ============================================================================
 * The accountant builds a pack for a period (title, summary, a note per
 * section, which sections to include), checks the LIVE figures, and publishes.
 * Publishing FREEZES the dashboard figures into insights_report_packs.snapshot
 * — the owner sees exactly what the accountant commented on, even if the books
 * change later. A published pack can only be withdrawn (DB trigger, migration
 * 196); to correct one, withdraw it and publish a new one.
 *
 * Figures come from buildOverview() — the same code as the live dashboard,
 * which in turn uses Ledger Leo's / Charlie's / Paytime's own report code.
 * No parallel calculation here.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { buildOverview, _internal: { isValidDate } } = require('./overviewService');

// 'forecast' (Phase 5): the 13-week cash + 3-way forecast as at publishing (base scenario)
const SECTIONS = ['finance', 'sales', 'people', 'fleet', 'forecast'];
const COMMENT_SECTIONS = ['summary', ...SECTIONS];
const MAX_RANGE_DAYS = 3 * 366;
const RECIPIENT_ROLES = ['owner_viewer', 'business_owner'];

class PackError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Phase 4: group report packs live in the same table with group_id set
 * (company_id = the group's parent). Company packs are group_id IS NULL —
 * every company-scoped call below keeps to those, so a group pack never
 * shows up in a company's pack list and vice versa.
 */
function scoped(q, groupId) {
  return groupId ? q.eq('group_id', groupId) : q.is('group_id', null);
}

const LIST_COLUMNS = 'auto_drafted, id, company_id, group_id, title, period_from, period_to, status, published_at, published_by_name, withdrawn_at, withdraw_reason, created_at, updated_at';

function userName(user) {
  return String(user?.fullName || user?.full_name || user?.username || user?.email || 'User').slice(0, 200);
}

// ─── Validation ──────────────────────────────────────────────────────────────

function cleanText(v, max, field) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw new PackError(400, `${field} must be text`);
  const t = v.trim();
  if (t.length > max) throw new PackError(400, `${field} may be at most ${max} characters`);
  return t || null;
}

/**
 * Validates a draft body. `partial` = only the fields present are checked/returned.
 * @returns {object} DB columns
 */
function validateDraft(body, { partial = false } = {}) {
  const b = body || {};
  const out = {};
  const has = k => Object.prototype.hasOwnProperty.call(b, k);

  if (!partial || has('title')) {
    const title = cleanText(b.title, 200, 'Title');
    if (!title) throw new PackError(400, 'Title is required');
    out.title = title;
  }
  if (!partial || has('periodFrom') || has('periodTo')) {
    if (!isValidDate(b.periodFrom) || !isValidDate(b.periodTo)) {
      throw new PackError(400, 'periodFrom and periodTo are required as YYYY-MM-DD dates');
    }
    if (b.periodFrom > b.periodTo) throw new PackError(400, 'The period must start on or before it ends');
    const days = (Date.parse(b.periodTo + 'T00:00:00Z') - Date.parse(b.periodFrom + 'T00:00:00Z')) / 86400000;
    if (days > MAX_RANGE_DAYS) throw new PackError(400, 'A pack may cover at most 3 years');
    out.period_from = b.periodFrom;
    out.period_to = b.periodTo;
  }
  if (!partial || has('summary')) out.summary = cleanText(b.summary, 20000, 'Summary');
  if (!partial || has('sectionNotes')) {
    const notes = {};
    const src = b.sectionNotes && typeof b.sectionNotes === 'object' ? b.sectionNotes : {};
    for (const k of Object.keys(src)) {
      if (!SECTIONS.includes(k)) throw new PackError(400, `Unknown section "${k}"`);
      const t = cleanText(src[k], 5000, `Note for ${k}`);
      if (t) notes[k] = t;
    }
    out.section_notes = notes;
  }
  if (!partial || has('sections')) {
    const src = b.sections && typeof b.sections === 'object' ? b.sections : null;
    const sections = {};
    for (const k of SECTIONS) sections[k] = src ? src[k] === true : true;
    if (src) for (const k of Object.keys(src)) if (!SECTIONS.includes(k)) throw new PackError(400, `Unknown section "${k}"`);
    if (!SECTIONS.some(k => sections[k])) throw new PackError(400, 'Choose at least one section for the pack');
    out.sections = sections;
  }
  return out;
}

// ─── Reads ───────────────────────────────────────────────────────────────────

async function listPacks(companyId, { includeDrafts, groupId = null }) {
  let q = scoped(supabase.from('insights_report_packs').select(LIST_COLUMNS)
    .eq('company_id', companyId), groupId).order('period_to', { ascending: false }).order('id', { ascending: false }).limit(200);
  if (!includeDrafts) q = q.neq('status', 'draft');
  const { data, error } = await q;
  if (error) throw error;
  const packs = data || [];
  if (!packs.length) return [];

  const { data: comments, error: cErr } = await supabase.from('insights_pack_comments')
    .select('pack_id, created_at').eq('company_id', companyId).in('pack_id', packs.map(p => p.id));
  if (cErr) throw cErr;
  const stats = new Map();
  for (const c of comments || []) {
    const s = stats.get(c.pack_id) || { count: 0, last: null };
    s.count++;
    if (!s.last || c.created_at > s.last) s.last = c.created_at;
    stats.set(c.pack_id, s);
  }
  return packs.map(p => ({ ...p, comment_count: stats.get(p.id)?.count || 0, last_comment_at: stats.get(p.id)?.last || null }));
}

async function getPack(companyId, packId, { includeDrafts, groupId = null }) {
  const { data, error } = await scoped(supabase.from('insights_report_packs').select('*')
    .eq('company_id', companyId).eq('id', packId), groupId).maybeSingle();
  if (error) throw error;
  if (!data || (data.status === 'draft' && !includeDrafts)) throw new PackError(404, 'Report pack not found');
  return data;
}

// ─── Draft lifecycle ─────────────────────────────────────────────────────────

async function createDraft(companyId, user, body, { groupId = null } = {}) {
  const cols = validateDraft(body);
  const { data, error } = await supabase.from('insights_report_packs').insert({
    ...cols, company_id: companyId, group_id: groupId, status: 'draft',
    created_by_user_id: user?.userId || null, updated_by_user_id: user?.userId || null,
  }).select('*').single();
  if (error) throw error;
  return data;
}

async function updateDraft(companyId, user, packId, body, { groupId = null } = {}) {
  const cols = validateDraft(body, { partial: true });
  if (!Object.keys(cols).length) throw new PackError(400, 'Nothing to update');
  const current = await getPack(companyId, packId, { includeDrafts: true, groupId });
  if (current.status !== 'draft') throw new PackError(409, 'Only a draft can be edited. Withdraw the pack and publish a new one to correct it.');
  if (cols.period_from && !cols.period_to) cols.period_to = current.period_to;
  const { data, error } = await scoped(supabase.from('insights_report_packs')
    .update({ ...cols, updated_by_user_id: user?.userId || null, updated_at: new Date().toISOString() })
    .eq('company_id', companyId).eq('id', packId).eq('status', 'draft'), groupId)
    .select('*').maybeSingle();
  if (error) throw error;
  if (!data) throw new PackError(409, 'The pack was published in the meantime and can no longer be edited.');
  return data;
}

async function deleteDraft(companyId, packId, { groupId = null } = {}) {
  const current = await getPack(companyId, packId, { includeDrafts: true, groupId });
  if (current.status !== 'draft') throw new PackError(409, 'A published pack cannot be deleted — withdraw it instead.');
  const { data, error } = await scoped(supabase.from('insights_report_packs')
    .delete().eq('company_id', companyId).eq('id', packId).eq('status', 'draft'), groupId).select('id');
  if (error) throw error;
  if (!data || !data.length) throw new PackError(409, 'The pack was published in the meantime and can no longer be deleted.');
  return { deleted: true };
}

/** Freeze the dashboard figures for the pack's period and sections. */
async function buildSnapshot(companyId, user, pack) {
  const { filterForSections } = require('./kpiService');
  const overview = await buildOverview({ companyId, user, from: pack.period_from, to: pack.period_to, filters: {} });
  const sections = pack.sections || {};
  const out = { period: overview.period, comparison: overview.comparison, generatedAt: overview.generatedAt };
  for (const k of SECTIONS) {
    if (k === 'forecast') continue;
    out[k] = sections[k] ? (overview[k] || { available: false, reason: 'no_data' }) : { available: false, reason: 'excluded' };
  }
  // Phase 5: the forecast as at publishing (base scenario, incl. the people's own lines) + the commentary with the finance section
  out.forecast = sections.forecast && out.finance.available
    ? await require('./forecastService').packForecast(companyId)
    : { available: false, reason: sections.forecast ? 'no_data' : 'excluded' };
  out.commentary = sections.finance && overview.commentary ? overview.commentary : { available: false, reason: 'excluded' };
  // Phase 3b: key ratios, only those whose sources are all in the pack (frozen with their target status)
  out.kpis = filterForSections(overview.kpis, sections);
  return out;
}

/**
 * opts.groupId / opts.snapshotFn / opts.eligibleFn / opts.name — group packs (Phase 4):
 * the snapshot is the consolidation, recipients are the group's owners, the e-mail names the group.
 */
async function publishPack(companyId, req, packId, { notify = false, recipientUserIds = [], groupId = null, snapshotFn = null, eligibleFn = null, name = null } = {}) {
  const pack = await getPack(companyId, packId, { includeDrafts: true, groupId });
  if (pack.status !== 'draft') throw new PackError(409, 'This pack is already published.');

  // Validate recipients BEFORE freezing anything
  let recipients = [];
  if (notify) {
    const ids = [...new Set((Array.isArray(recipientUserIds) ? recipientUserIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) throw new PackError(400, 'Choose at least one person to e-mail, or publish without e-mail.');
    const eligible = eligibleFn ? await eligibleFn() : await eligibleRecipients(companyId);
    const byId = new Map(eligible.map(r => [r.userId, r]));
    const bad = ids.filter(id => !byId.has(id));
    if (bad.length) throw new PackError(400, 'Some chosen people are not owners of this company or have no e-mail address.');
    recipients = ids.map(id => byId.get(id));
  }

  const snapshot = snapshotFn ? await snapshotFn(pack) : await buildSnapshot(companyId, req.user, pack);
  if (!snapshotFn && !SECTIONS.some(k => snapshot[k] && snapshot[k].available)) {
    throw new PackError(422, 'None of the chosen sections has figures for this period, so there is nothing to publish.');
  }

  const now = new Date().toISOString();
  const upd = supabase.from('insights_report_packs').update({
    status: 'published', snapshot, snapshot_format: groupId ? 2 : 1,
    published_at: now, published_by_user_id: req.user?.userId || null, published_by_name: userName(req.user),
    updated_by_user_id: req.user?.userId || null, updated_at: now,
  });
  const { data, error } = await scoped(upd.eq('company_id', companyId).eq('id', packId).eq('status', 'draft'), groupId).select('*').maybeSingle();
  if (error) throw error;
  if (!data) throw new PackError(409, 'This pack was published by someone else in the meantime.');

  let notification = null;
  if (notify) notification = await sendPublishNotice(companyId, req.user, data, recipients, { name });
  return { pack: data, notification };
}

async function withdrawPack(companyId, user, packId, reason, { groupId = null } = {}) {
  const why = cleanText(reason, 2000, 'Reason');
  if (!why) throw new PackError(400, 'Give a reason for withdrawing the pack (the owner sees it).');
  const pack = await getPack(companyId, packId, { includeDrafts: true, groupId });
  if (pack.status !== 'published') throw new PackError(409, 'Only a published pack can be withdrawn.');
  const now = new Date().toISOString();
  const { data, error } = await scoped(supabase.from('insights_report_packs').update({
    status: 'withdrawn', withdrawn_at: now, withdrawn_by_user_id: user?.userId || null, withdraw_reason: why,
    updated_by_user_id: user?.userId || null, updated_at: now,
  }).eq('company_id', companyId).eq('id', packId).eq('status', 'published'), groupId).select('*').maybeSingle();
  if (error) throw error;
  if (!data) throw new PackError(409, 'The pack changed in the meantime — reload and try again.');
  return data;
}

// ─── Comments ────────────────────────────────────────────────────────────────

async function listComments(companyId, packId) {
  const { data, error } = await supabase.from('insights_pack_comments')
    .select('id, pack_id, parent_id, section, user_id, user_name, user_role, body, created_at')
    .eq('company_id', companyId).eq('pack_id', packId).order('id', { ascending: true }).limit(2000);
  if (error) throw error;
  return data || [];
}

async function addComment(companyId, user, packId, body, { groupId = null } = {}) {
  const b = body || {};
  const text = cleanText(b.body, 4000, 'Comment');
  if (!text) throw new PackError(400, 'Write a comment first');
  const section = b.section == null || b.section === '' ? null : String(b.section);
  if (section && !COMMENT_SECTIONS.includes(section)) throw new PackError(400, 'Unknown section');

  const pack = await getPack(companyId, packId, { includeDrafts: false, groupId });
  if (pack.status !== 'published') throw new PackError(409, 'Comments can only be added to a published pack.');

  let parentId = null;
  if (b.parentId != null && b.parentId !== '') {
    parentId = Number(b.parentId);
    const { data: parent, error: pErr } = await supabase.from('insights_pack_comments').select('id, parent_id')
      .eq('company_id', companyId).eq('pack_id', packId).eq('id', parentId).maybeSingle();
    if (pErr) throw pErr;
    if (!parent) throw new PackError(400, 'The comment you are replying to does not exist on this pack');
    if (parent.parent_id) parentId = parent.parent_id; // one level of replies: keep threads flat
  }

  const { data, error } = await supabase.from('insights_pack_comments').insert({
    company_id: companyId, pack_id: packId, parent_id: parentId, section,
    user_id: user?.userId || null, user_name: userName(user), user_role: user?.role || null, body: text,
  }).select('id, pack_id, parent_id, section, user_id, user_name, user_role, body, created_at').single();
  if (error) throw error;
  return data;
}

// ─── E-mail ──────────────────────────────────────────────────────────────────

/** Direct, active members of the company with an owner role and an e-mail address. */
async function eligibleRecipients(companyId) {
  const { data: access, error } = await supabase.from('user_company_access')
    .select('user_id, role').eq('company_id', companyId).eq('is_active', true).in('role', RECIPIENT_ROLES);
  if (error) throw error;
  const ids = [...new Set((access || []).map(a => a.user_id))];
  if (!ids.length) return [];
  const { data: users, error: uErr } = await supabase.from('users')
    .select('id, full_name, username, email, is_active').in('id', ids);
  if (uErr) throw uErr;
  const roleBy = new Map((access || []).map(a => [a.user_id, a.role]));
  return (users || [])
    .filter(u => u.is_active !== false && u.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(u.email).trim()))
    .map(u => ({ userId: u.id, name: u.full_name || u.username || u.email, email: String(u.email).trim(), role: roleBy.get(u.id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderNotice(companyName, pack, publisherName, appUrl) {
  const subject = `${companyName}: ${pack.title} is ready`;
  const period = `${pack.period_from} to ${pack.period_to}`;
  // Deliberately NO figures in the e-mail — the owner reads them after logging in.
  const html =
    `<p>Hello,</p>` +
    `<p>${esc(publisherName)} has published a report pack for <strong>${esc(companyName)}</strong>: ` +
    `<strong>${esc(pack.title)}</strong> (${esc(period)}).</p>` +
    `<p>Log in to the <a href="${esc(appUrl)}">Lorenco Ecosystem</a>, open <strong>Insights</strong> and choose <strong>Report packs</strong>. ` +
    `You can download it as a PDF and ask questions on it there.</p>` +
    `<p style="color:#888;font-size:12px">You receive this because you are an owner of ${esc(companyName)} on the Lorenco Ecosystem.</p>`;
  const body = [
    'Hello,', '',
    `${publisherName} has published a report pack for ${companyName}: ${pack.title} (${period}).`, '',
    `Log in at ${appUrl}, open Insights and choose Report packs.`,
  ].join('\n');
  return { subject, html, body };
}

async function companyName(companyId) {
  const { data } = await supabase.from('companies').select('company_name, trading_name').eq('id', companyId).maybeSingle();
  return (data && (data.trading_name || data.company_name)) || `Company ${companyId}`;
}

async function sendPublishNotice(companyId, user, pack, recipients, { send, name: nameOverride } = {}) {
  const sender = send || require('../../../shared/services/email').sendEmail;
  const name = nameOverride || await companyName(companyId);
  const mail = renderNotice(name, pack, pack.published_by_name || userName(user), process.env.APP_URL || 'https://app.lorencoecosystem.com/dashboard');
  const emails = recipients.map(r => r.email);
  // One e-mail per person: owners never see each other's addresses
  let sent = 0, notConfigured = false;
  const failed = [];
  for (const to of emails) {
    try {
      const r = await sender({ to, subject: mail.subject, html: mail.html, body: mail.body });
      if (r && r.success) { sent++; continue; }
      if (/not configured/i.test(r?.message || '')) { notConfigured = true; break; }
      failed.push(`${to}: ${(r && r.message) || 'not sent'}`);
    } catch (err) {
      failed.push(`${to}: ${err.message}`);
    }
  }
  const status = notConfigured ? 'not_configured' : (failed.length ? 'failed' : 'sent');
  const errorMsg = notConfigured ? 'The e-mail service is not configured on the server.'
    : (failed.length ? `${sent} of ${emails.length} sent. ${failed.join('; ')}`.slice(0, 2000) : null);
  const { error } = await supabase.from('insights_pack_notifications').insert({
    company_id: companyId, pack_id: pack.id,
    recipient_user_ids: recipients.map(r => r.userId), recipients: emails,
    status, error: errorMsg, created_by_user_id: user?.userId || null,
  });
  if (error) console.error('[insights] notification log:', error.message);
  return { status, recipients: emails.length, error: errorMsg };
}

async function listNotifications(companyId, packId) {
  const { data, error } = await supabase.from('insights_pack_notifications')
    .select('id, recipients, status, error, created_at').eq('company_id', companyId).eq('pack_id', packId).order('id');
  if (error) throw error;
  return data || [];
}

module.exports = {
  SECTIONS, PackError,
  listPacks, getPack, createDraft, updateDraft, deleteDraft, publishPack, withdrawPack,
  listComments, addComment, eligibleRecipients, sendPublishNotice, listNotifications, companyName,
  _internal: { validateDraft, buildSnapshot, renderNotice, userName },
};
