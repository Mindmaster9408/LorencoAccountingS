'use strict';

/**
 * ============================================================================
 * Paytime RS-08b — e-mail the UIF declaration to the Fund and read its replies
 * ============================================================================
 * Ruan 2026-12-09: "laat hy dit direk van die program af epos en dan moet hy ook wag vir
 * terugvoer om te bepaal of hulle dit aanvaar het".
 *
 * Sending (spec E031 §2–§3): the declaration file as an attachment, subject "Declaration",
 * to the Fund's declarations address (Dept of Employment and Labour statement 11 Sep 2024:
 * "employers with electronic payroll systems may declare … by sending live payroll files to
 * Declarations@labour.gov.za"). The address is a setting (UIF_DECLARATIONS_TO) because the
 * Fund is moving uFiling to "UIF Online" (2026) and may change it.
 *
 * Replies (§11): the Fund e-mails a receipt to field 8060 and rejection / warning messages to
 * field 8160. Paytime puts ONE dedicated mailbox in both (UIF_REPLY_EMAIL) and reads it over
 * IMAP (UIF_IMAP_*). The reply format is not documented, so every reply is stored in full and
 * classified by wording; a reply that cannot be tied to a declaration stays "unmatched" for a
 * super user to assign.
 *
 * Settings (server env, never in code): UIF_REPLY_EMAIL, UIF_IMAP_HOST, UIF_IMAP_PORT (993),
 * UIF_IMAP_USER (default UIF_REPLY_EMAIL), UIF_IMAP_PASS, UIF_DECLARATIONS_TO, UIF_IMAP_POLL_MINUTES (15).
 * ============================================================================
 */

const { supabase } = require('../../../config/database');

const DEFAULT_TO = 'Declarations@labour.gov.za';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function config() {
  const reply = String(process.env.UIF_REPLY_EMAIL || '').trim();
  return {
    to: String(process.env.UIF_DECLARATIONS_TO || DEFAULT_TO).trim(),
    replyEmail: EMAIL_RE.test(reply) ? reply : '',
    imap: {
      host: String(process.env.UIF_IMAP_HOST || '').trim(),
      port: parseInt(process.env.UIF_IMAP_PORT || '993', 10),
      user: String(process.env.UIF_IMAP_USER || reply || '').trim(),
      pass: process.env.UIF_IMAP_PASS || ''
    },
    pollMinutes: Math.max(parseInt(process.env.UIF_IMAP_POLL_MINUTES || '15', 10) || 15, 5)
  };
}
const canSend = (c = config()) => !!(c.replyEmail && EMAIL_RE.test(c.to));
const canRead = (c = config()) => !!(c.imap.host && c.imap.user && c.imap.pass);

// ─── reply classification (pure) ─────────────────────────────────────────────

/**
 * Wording-based, strongest signal wins: rejected > warnings > accepted > receipt.
 * The Fund's messages are described in spec §9 ("Rejected" / "Warning" actions per field,
 * a confirmation of receipt per §11) but their exact text is not published.
 */
function classifyReply(subject, text) {
  // Zero counts ("Records rejected: 0", "0 warnings") are not a rejection or a warning.
  const t = `${subject || ''}\n${text || ''}`.toLowerCase()
    .replace(/\b(records?\s+)?(rejected|rejections|warnings?|errors?|failed)\s*[:=\-]?\s*0+(?![\d.,])/g, ' ')
    .replace(/(^|[^\d.,])0+\s+(records?\s+)?(rejected|rejections|warnings?|errors?|failed)\b/g, '$1 ');
  if (/\breject(ed|ion|ions)?\b|\bnot (been )?accepted\b|\bfailed\b|\binvalid file\b|\bcould not be processed\b/.test(t)) return 'rejected';
  if (/\bwarning(s)?\b/.test(t)) return 'warnings';
  if (/\baccepted\b|\bsuccessfully (processed|loaded|uploaded)\b|\bprocessed successfully\b/.test(t)) return 'accepted';
  if (/\breceived\b|\breceipt\b|\backnowledg(e|ed|ement)\b|\bthank you for your (submission|declaration)\b/.test(t)) return 'receipt';
  return 'unknown';
}

const RANK = { sending: 0, failed: 0, sent: 1, received: 2, accepted: 3, accepted_with_warnings: 4, rejected: 5 };
const FROM_CLASS = { receipt: 'received', accepted: 'accepted', warnings: 'accepted_with_warnings', rejected: 'rejected' };

/** New submission status after a reply: only moves forward (a later receipt never hides a rejection). */
function nextStatus(current, classification) {
  const target = FROM_CLASS[classification];
  if (!target) return current;
  return (RANK[target] || 0) > (RANK[current] || 0) ? target : current;
}

// ─── matching (pure) ─────────────────────────────────────────────────────────

/**
 * Tie a reply to one submission. 1) the file name (uuuuuuuu.nnn) appears in the subject, body or
 * an attachment name; 2) otherwise the UIF reference (9 or 8 digits, slash optional) together with
 * the payroll month (CCYYMM or YYYY-MM). Several candidates → the most recently sent one.
 * @param {{subject, text, attachmentNames}} reply
 * @param {Array<{id, file_name, uif_reference, period_key, sent_at}>} submissions
 * @returns {{submission: object|null, method: string|null}}
 */
function matchReply(reply, submissions) {
  const hay = `${reply.subject || ''}\n${reply.text || ''}\n${(reply.attachmentNames || []).join('\n')}`;
  const latest = (list) => list.slice().sort((a, b) => String(b.sent_at || '').localeCompare(String(a.sent_at || '')))[0] || null;

  const byName = submissions.filter(s => s.file_name && new RegExp(`(^|\\D)${s.file_name.replace('.', '\\.')}(\\D|$)`).test(hay));
  if (byName.length) return { submission: latest(byName), method: 'file_name' };

  const digitsOnly = hay.replace(/(\d)\s*\/\s*(\d)/g, '$1$2');
  const byRef = submissions.filter(s => {
    const ref9 = s.uif_reference, ref8 = ref9.slice(-8), refSig = ref9.replace(/^0+/, '');
    const refHit = [ref9, ref8, refSig].some(r => r && new RegExp(`(^|\\D)${r}(\\D|$)`).test(digitsOnly));
    if (!refHit) return false;
    const ccyymm = s.period_key.replace('-', '');
    return digitsOnly.includes(ccyymm) || hay.includes(s.period_key);
  });
  if (byRef.length) return { submission: latest(byRef), method: 'reference_period' };
  return { submission: null, method: null };
}

// ─── mailbox polling (IMAP) ──────────────────────────────────────────────────

let polling = false;

/**
 * Read new mail from the reply mailbox, store each message once, classify, match and move the
 * submission status forward. A message is marked \Seen only after it is safely stored.
 * @returns {Promise<{checked: number, stored: number, matched: number, skipped?: string}>}
 */
async function pollReplies() {
  const cfg = config();
  if (!canRead(cfg)) return { checked: 0, stored: 0, matched: 0, skipped: 'Reply mailbox not configured (UIF_IMAP_HOST / UIF_IMAP_USER / UIF_IMAP_PASS)' };
  if (polling) return { checked: 0, stored: 0, matched: 0, skipped: 'A check is already running' };
  polling = true;
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({
    host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.port === 993,
    auth: { user: cfg.imap.user, pass: cfg.imap.pass }, logger: false
  });
  const out = { checked: 0, stored: 0, matched: 0 };
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ seen: false }, { uid: true });
      if (uids && uids.length) {
        const since = new Date(Date.now() - 180 * 864e5).toISOString();
        const { data: subs, error: sErr } = await supabase.from('payroll_uif_submissions')
          .select('id, company_id, file_name, uif_reference, period_key, sent_at, status')
          .neq('status', 'failed').neq('status', 'sending').gte('created_at', since);
        if (sErr) throw new Error(sErr.message);
        for await (const msg of client.fetch(uids, { source: true, uid: true }, { uid: true })) {
          out.checked++;
          const mail = await simpleParser(msg.source);
          const messageId = mail.messageId || `uid-${msg.uid}-${cfg.imap.user}`;
          const reply = {
            subject: mail.subject || '', text: mail.text || (mail.html ? String(mail.html).replace(/<[^>]+>/g, ' ') : ''),
            attachmentNames: (mail.attachments || []).map(a => a.filename).filter(Boolean)
          };
          // attachments that are plain text (e.g. a report file) are read too
          (mail.attachments || []).forEach(a => {
            if (/^text\//.test(a.contentType || '') && a.content && a.content.length < 500000) reply.text += '\n' + a.content.toString('utf8');
          });
          const classification = classifyReply(reply.subject, reply.text);
          const { submission, method } = matchReply(reply, subs || []);
          const row = {
            message_id: messageId, from_address: mail.from && mail.from.text, subject: reply.subject.slice(0, 500),
            received_at: (mail.date || new Date()).toISOString(), body_text: reply.text.slice(0, 200000),
            attachment_names: reply.attachmentNames, classification,
            submission_id: submission ? submission.id : null, company_id: submission ? submission.company_id : null,
            match_method: method
          };
          const ins = await supabase.from('payroll_uif_replies').insert(row).select('id').maybeSingle();
          if (ins.error && !/duplicate|unique/i.test(ins.error.message)) throw new Error(ins.error.message);
          if (!ins.error) {
            out.stored++;
            if (submission) {
              out.matched++;
              const status = nextStatus(submission.status, classification);
              const upd = { last_reply_at: row.received_at, updated_at: new Date().toISOString() };
              if (status !== submission.status) { upd.status = status; upd.status_detail = `${classification} reply: ${reply.subject}`.slice(0, 500); submission.status = status; }
              await supabase.from('payroll_uif_submissions').update(upd).eq('id', submission.id);
            }
          }
          await client.messageFlagsAdd({ uid: msg.uid }, ['\\Seen'], { uid: true });
        }
      }
    } finally { lock.release(); }
    await client.logout();
  } catch (err) {
    try { await client.logout(); } catch (_) { /* already closed */ }
    throw err;
  } finally {
    polling = false;
  }
  return out;
}

let timer = null;
function startUifReplyScheduler() {
  const cfg = config();
  if (!canRead(cfg)) { console.log('ℹ️  UIF reply mailbox not configured — UIF declaration replies are not checked automatically'); return; }
  if (timer) return;
  const run = () => pollReplies()
    .then(r => { if (r.stored) console.log(`📬 UIF replies: ${r.stored} new, ${r.matched} matched`); })
    .catch(e => console.error('UIF reply check failed:', e.message));
  timer = setInterval(run, cfg.pollMinutes * 60000);
  if (timer.unref) timer.unref();
  setTimeout(run, 60000).unref?.();
  console.log(`📬 UIF reply mailbox checked every ${cfg.pollMinutes} min`);
}

module.exports = { config, canSend, canRead, classifyReply, nextStatus, matchReply, pollReplies, startUifReplyScheduler, DEFAULT_TO };
