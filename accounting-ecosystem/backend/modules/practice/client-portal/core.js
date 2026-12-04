'use strict';

/**
 * Firmflow add-on "Client Portal" (2026-12-04, migration 214) — pure rules.
 * Plan: docs/PLAN_COLLECTOR_NA_FIRMFLOW.md. No database here, so this is unit-tested.
 *
 * Token: same primitive as the password reset (32 random bytes, only the SHA-256
 * hash stored, raw value only in the outgoing email / the staff "copy link"), but
 * REUSABLE until it expires, is revoked, or a new link is sent (which rotates it).
 */

const crypto = require('crypto');

const ADDON_KEY = 'client_portal';
const TOKEN_VALIDITY_DAYS = 45;
const OUTSTANDING = ['requested', 'reminder_sent', 'partially_received'];

const ALLOWED_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp']);
const ALLOWED_EXT = /\.(pdf|jpe?g|png|heic|heif|webp)$/i;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 10;

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function newToken(now = Date.now()) {
  const raw = crypto.randomBytes(32).toString('hex');
  return { raw, hash: hashToken(raw), expiresAt: new Date(now + TOKEN_VALIDITY_DAYS * 86400000).toISOString() };
}

/** Shape check before any database lookup (64 hex chars). */
function looksLikeToken(raw) {
  return typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw);
}

function tokenUsable(row, now = new Date()) {
  return !!row && !row.revoked_at && new Date(row.expires_at) > now;
}

function hasAddon(modulesEnabled) {
  return Array.isArray(modulesEnabled) && modulesEnabled.includes(ADDON_KEY);
}

function fileAllowed(mime, name) {
  return ALLOWED_MIME.has(mime) && ALLOWED_EXT.test(name || '');
}

/** Request status after the client uploads a file against it. */
function statusAfterUpload(status) {
  return status === 'requested' || status === 'reminder_sent' ? 'partially_received' : status;
}

/**
 * Request status after staff reject a file.
 * @param {object} req  practice_document_requests row
 * @param {number} othersStillLive files on this request that are uploaded or accepted (excluding this one)
 */
function statusAfterReject(req, othersStillLive) {
  if (req.request_status !== 'partially_received' || othersStillLive > 0) return req.request_status;
  return (req.reminder_count || 0) > 0 ? 'reminder_sent' : 'requested';
}

/** Request status after staff accept a file: received, unless it was waived/cancelled/received already. */
function statusAfterAccept(status) {
  return OUTSTANDING.includes(status) ? 'received' : status;
}

function storagePath({ companyId, clientId, fileId, sha256, originalFilename }) {
  const name = String(originalFilename || '');
  const dot = name.lastIndexOf('.');
  const ext = dot > -1 ? name.slice(dot).toLowerCase().replace(/[^.a-z0-9]/g, '') : '';
  return `portal/${companyId}/${clientId}/${fileId}_${String(sha256 || '').slice(0, 12)}${ext}`;
}

function portalUrl(raw, base = process.env.APP_URL || 'https://app.lorencoecosystem.com') {
  return `${String(base).replace(/\/$/, '')}/portal/${raw}`;
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * The email to the client.
 * @param {{ clientName, contactName?, firmName, requests: Array<{request_title, required_by_date?}>, url, reminder?: boolean }} o
 */
function renderPortalEmail(o) {
  const firm = o.firmName || 'Your accountant';
  const n = o.requests.length;
  const subject = o.reminder
    ? `Reminder: ${n} document${n === 1 ? '' : 's'} still needed — ${o.clientName}`
    : `${firm} — documents needed for ${o.clientName}`;
  const intro = o.reminder
    ? `This is a friendly reminder: we still need the following document${n === 1 ? '' : 's'} for ${o.clientName}.`
    : `We need the following document${n === 1 ? '' : 's'} for ${o.clientName}.`;
  const line = r => `${r.request_title}${r.required_by_date ? ` (by ${r.required_by_date})` : ''}`;
  const listText = n ? o.requests.map(r => `- ${line(r)}`).join('\n') : '(nothing outstanding right now — you can still send us documents)';
  const listHtml = n ? `<ul style="line-height:1.8;">${o.requests.map(r => `<li>${escapeHtml(line(r))}</li>`).join('')}</ul>`
    : '<p><em>Nothing outstanding right now — you can still send us documents.</em></p>';
  const hi = o.contactName ? `Hi ${o.contactName},` : 'Hi,';
  const text = `${hi}\n\n${intro}\n\n${listText}\n\nUpload them securely here (no login needed):\n${o.url}\n\nKind regards,\n${firm}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;">
  <p>${escapeHtml(hi)}</p><p>${escapeHtml(intro)}</p>${listHtml}
  <p><a href="${escapeHtml(o.url)}" style="display:inline-block;background:#7c3aed;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;">Upload documents</a></p>
  <p style="font-size:13px;color:#666;">No login needed. Or copy this link: ${escapeHtml(o.url)}</p>
  <p style="margin-top:24px;">Kind regards,<br/>${escapeHtml(firm)}</p></div>`;
  return { subject, text, html };
}

module.exports = {
  ADDON_KEY, TOKEN_VALIDITY_DAYS, OUTSTANDING, MAX_FILE_BYTES, MAX_FILES,
  hashToken, newToken, looksLikeToken, tokenUsable, hasAddon, fileAllowed,
  statusAfterUpload, statusAfterReject, statusAfterAccept, storagePath, portalUrl, renderPortalEmail, escapeHtml,
};
