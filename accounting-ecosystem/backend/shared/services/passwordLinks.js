'use strict';

/**
 * ============================================================================
 * Password links — invite a user to choose a password, or reset a forgotten one
 * ============================================================================
 * Built 2026-12-09 (Ruan: "kan ons invite stuur vir users om hulle passwords te doen").
 *
 * One mechanism for both kinds of one-time link (password_reset_tokens, migration
 * 090 + 216):
 *   invite — sent from the ECO Hub (new user, or "Send link" on an existing one); 7 days
 *   reset  — "Forgot password?" on the login page; 1 hour
 *
 * Security:
 *   - 256-bit random token; only its SHA-256 hash is stored.
 *   - Single use: marked used (compare-and-set) BEFORE the password changes.
 *   - Issuing a new link voids every earlier unused link of that user.
 *   - The link carries the token in the URL #fragment, so it never reaches server
 *     logs or a Referer header; the page posts it to /api/auth/password-link/*.
 *   - Setting the password drops the user's cached sessions.
 *   - Nothing is kept in browser storage (CLAUDE.md Part D).
 * ============================================================================
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { supabase } = require('../../config/database');
const { sendEmail, isEmailConfigured } = require('./email');
const { invalidateUserSessions } = require('../../middleware/auth');
const { loginOrFilter } = require('../utils/loginIdentity');

const TTL_MS = Object.freeze({ invite: 7 * 24 * 60 * 60 * 1000, reset: 60 * 60 * 1000 });
const APP_URL = () => (process.env.APP_URL || 'https://app.lorencoecosystem.com').replace(/\/$/, '');
const MIN_PASSWORD = 8;

const hashToken = raw => crypto.createHash('sha256').update(String(raw).trim()).digest('hex');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function linkUrl(email, rawToken) {
  return `${APP_URL()}/dashboard/set-password.html#e=${encodeURIComponent(email)}&t=${rawToken}`;
}

/** A password nobody knows — for an invited user until they choose their own. */
async function unusablePasswordHash() {
  return bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
}

/**
 * Create a new link for a user (voids their earlier unused links).
 * @returns {Promise<{ rawToken: string, expiresAt: Date, url: string }>}
 */
async function issueLink({ user, purpose, req }) {
  if (!TTL_MS[purpose]) throw new Error('Unknown link purpose');
  const nowIso = new Date().toISOString();
  await supabase.from('password_reset_tokens').update({ used_at: nowIso })
    .eq('user_id', user.id).is('used_at', null);

  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + TTL_MS[purpose]);
  const { error } = await supabase.from('password_reset_tokens').insert({
    user_id: user.id,
    token_hash: hashToken(rawToken),
    expires_at: expiresAt.toISOString(),
    purpose,
    requested_ip: req ? (String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 45) || null) : null,
    user_agent: req ? (String(req.headers['user-agent'] || '').slice(0, 500) || null) : null,
  });
  if (error) throw new Error('Could not create the link: ' + error.message);
  return { rawToken, expiresAt, url: linkUrl(user.email, rawToken) };
}

function emailHtml({ heading, lines, buttonText, url, footer }) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1f2937;max-width:560px">` +
    `<h2 style="font-size:18px;margin:0 0 12px">${esc(heading)}</h2>` +
    lines.map(l => `<p style="margin:0 0 10px">${esc(l)}</p>`).join('') +
    `<p style="margin:20px 0"><a href="${esc(url)}" style="display:inline-block;padding:12px 22px;background:#5b3df5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:bold">${esc(buttonText)}</a></p>` +
    `<p style="margin:0 0 10px;font-size:12px;color:#6b7280">If the button does not work, copy this link into your browser:<br><span style="word-break:break-all">${esc(url)}</span></p>` +
    `<p style="margin:16px 0 0;font-size:12px;color:#6b7280">${esc(footer)}</p></div>`;
}

/**
 * Email an invite link. Never throws for email problems — returns { sent, message }.
 */
async function sendInvite({ user, companyName, invitedByName, req }) {
  if (!user || !user.email || !user.email.includes('@')) {
    return { sent: false, message: 'This user has no email address to send the link to.' };
  }
  if (!isEmailConfigured()) return { sent: false, message: 'Email is not set up on the server yet.' };
  const { url, expiresAt } = await issueLink({ user, purpose: 'invite', req });
  const firstName = String(user.full_name || '').trim().split(/\s+/)[0] || 'there';
  const where = companyName ? ` to ${companyName}` : '';
  const lines = [
    `Hi ${firstName},`,
    (invitedByName ? `${invitedByName} has invited you` : 'You have been invited') + `${where} on the Lorenco Ecosystem.`,
    `Click the button below to choose your own password. Your login is ${user.email}.`,
    `The link works once and expires on ${expiresAt.toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Johannesburg' })}.`,
  ];
  const r = await sendEmail({
    to: user.email,
    subject: `Your Lorenco Ecosystem login${companyName ? ` — ${companyName}` : ''}`,
    body: lines.join('\n') + `\n\nChoose your password: ${url}\n\nDid not expect this? You can ignore this email.`,
    html: emailHtml({ heading: 'Welcome to the Lorenco Ecosystem', lines, buttonText: 'Choose my password', url,
      footer: 'Did not expect this? You can ignore this email — nothing happens until the link is used.' }),
    fromName: 'Lorenco Ecosystem',
  });
  return r && r.success ? { sent: true, expires_at: expiresAt.toISOString() } : { sent: false, message: (r && r.message) || 'Email could not be sent.' };
}

/** Email a 1-hour reset link ("Forgot password?"). Returns { sent, message }. */
async function sendReset({ user, req }) {
  const { url, rawToken, expiresAt } = await issueLink({ user, purpose: 'reset', req });
  if (!isEmailConfigured()) {
    // No email service (local development only): the old behaviour — the code goes to
    // the server console for an administrator. Never reached on the live server.
    console.log(`\n🔑 PASSWORD RESET LINK (email not configured)\n   Email : ${user.email}\n   Link  : ${url}\n`);
    return { sent: false, message: 'Email is not set up on the server yet.', rawToken };
  }
  const lines = [
    `Hi ${String(user.full_name || '').trim().split(/\s+/)[0] || 'there'},`,
    'Someone asked to reset the password for your Lorenco Ecosystem login.',
    'Click the button below to choose a new password. The link works once and expires in 1 hour.',
  ];
  const r = await sendEmail({
    to: user.email,
    subject: 'Reset your Lorenco Ecosystem password',
    body: lines.join('\n') + `\n\nChoose a new password: ${url}\n\nDid not ask for this? Ignore this email — your password stays the same.`,
    html: emailHtml({ heading: 'Reset your password', lines, buttonText: 'Choose a new password', url,
      footer: 'Did not ask for this? Ignore this email — your password stays the same.' }),
    fromName: 'Lorenco Ecosystem',
  });
  return r && r.success ? { sent: true, expires_at: expiresAt.toISOString() } : { sent: false, message: (r && r.message) || 'Email could not be sent.' };
}

/**
 * Find the user + live (unused, unexpired) link for an email + raw token. Read-only.
 * @returns {Promise<null | { user, record }>}
 */
async function findLiveLink(email, rawToken) {
  if (!email || typeof email !== 'string' || !rawToken || typeof rawToken !== 'string' || rawToken.trim().length < 10) return null;
  const { data: user } = await supabase.from('users')
    .select('id, email, full_name, username')
    .or(loginOrFilter(email, ['email', 'username']))
    .eq('is_active', true)
    .maybeSingle();
  if (!user) return null;
  const { data: record } = await supabase.from('password_reset_tokens')
    .select('id, expires_at, used_at, purpose')
    .eq('user_id', user.id)
    .eq('token_hash', hashToken(rawToken))
    .maybeSingle();
  if (!record || record.used_at !== null || new Date(record.expires_at) < new Date()) return null;
  return { user, record };
}

/**
 * Use a link: set the new password. Returns { ok, error?, status?, user?, purpose? }.
 */
async function useLink({ email, rawToken, newPassword }) {
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD) {
    return { ok: false, status: 400, error: `Password must be at least ${MIN_PASSWORD} characters` };
  }
  const live = await findLiveLink(email, rawToken);
  const FAIL = { ok: false, status: 400, error: 'This link is invalid, already used or expired. Ask for a new one.' };
  if (!live) return FAIL;

  // Mark used BEFORE changing the password — compare-and-set against a double submit.
  const { data: claimed, error: useErr } = await supabase.from('password_reset_tokens')
    .update({ used_at: new Date().toISOString() })
    .eq('id', live.record.id).is('used_at', null)
    .select('id');
  if (useErr) return { ok: false, status: 500, error: 'Server error' };
  if (!claimed || !claimed.length) return FAIL;

  const password_hash = await bcrypt.hash(newPassword, 12);
  const { error: updErr } = await supabase.from('users')
    .update({ password_hash, must_change_password: false }).eq('id', live.user.id);
  if (updErr) return { ok: false, status: 500, error: 'Failed to update password' };
  invalidateUserSessions(live.user.id);

  await supabase.from('audit_log').insert({
    action: live.record.purpose === 'invite' ? 'PASSWORD_SET_FROM_INVITE' : 'PASSWORD_RESET_COMPLETED',
    entity_type: 'user', entity_id: String(live.user.id), user_id: live.user.id,
    metadata: { email: live.user.email, method: 'email_link', purpose: live.record.purpose, token_id: live.record.id },
  }).then(() => {}, () => {});

  return { ok: true, user: live.user, purpose: live.record.purpose };
}

/**
 * Invite state per user for the ECO Hub list: 'pending' | 'expired' (latest invite
 * never used and nothing newer); users without such an invite are left out.
 */
async function inviteStatusFor(userIds) {
  const out = {};
  const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return out;
  const { data, error } = await supabase.from('password_reset_tokens')
    .select('user_id, purpose, used_at, expires_at, created_at')
    .in('user_id', ids)
    .order('created_at', { ascending: false });
  if (error || !data) return out;
  const seen = new Set();
  for (const t of data) {
    if (seen.has(t.user_id)) continue;   // only the newest link of each user counts
    seen.add(t.user_id);
    if (t.purpose !== 'invite') continue;
    // A used newest invite = accepted (a voided invite is never the newest: the link
    // that voided it is newer).
    if (t.used_at === null) out[t.user_id] = new Date(t.expires_at) < new Date() ? 'expired' : 'pending';
  }
  return out;
}

module.exports = {
  TTL_MS, MIN_PASSWORD,
  issueLink, sendInvite, sendReset, findLiveLink, useLink, inviteStatusFor, unusablePasswordHash,
  _internal: { hashToken, linkUrl },
};
