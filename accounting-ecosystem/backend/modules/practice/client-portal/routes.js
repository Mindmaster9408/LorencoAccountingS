'use strict';

/**
 * Firmflow "Client Portal" — staff routes, mounted at /api/practice/client-portal
 * (behind Firmflow's requireCompany + requirePracticeModule).
 *
 * Add-on gate: the practice company must have 'client_portal' in modules_enabled.
 * Super users may always look (CLAUDE.md Part F); but sending a link needs the add-on
 * on the company, because the client's page answers 404 without it — a link that
 * cannot work is never sent.
 *
 * Client visibility follows Firmflow's document requests (company-scoped), the same
 * as the page this sits on. FOLLOW-UP: when document requests adopt per-client
 * invitations, apply the same filter here.
 */

const express = require('express');
const { supabase } = require('../../../config/database');
const { auditFromReq } = require('../../../middleware/audit');
const { sendEmail } = require('../../../shared/services/email');
const C = require('./core');
const S = require('./service');

const router = express.Router();
const fail = (res, err, where) => {
  const status = err.statusCode || 500;
  if (status >= 500) console.error(`[client-portal] ${where}:`, err.message);
  res.status(status).json({ error: err.message });
};

router.get('/status', async (req, res) => {
  try { res.json({ enabled: await S.companyHasAddon(req.companyId), addon: C.ADDON_KEY }); }
  catch (err) { fail(res, err, 'status'); }
});

router.use(async (req, res, next) => {
  try {
    if (req.user && req.user.isSuperAdmin) return next();
    if (await S.companyHasAddon(req.companyId)) return next();
    res.status(403).json({ error: 'Client Portal is an add-on that is not switched on for this practice.', code: 'CLIENT_PORTAL_NOT_ENABLED' });
  } catch (err) { fail(res, err, 'gate'); }
});

// Files waiting for review / per request / per client
router.get('/files', async (req, res) => {
  try {
    let q = supabase.from('practice_document_files')
      .select('id, client_id, request_id, status, original_filename, mime_type, size_bytes, possible_duplicate, client_note, uploaded_via, uploaded_at, reviewed_at, reject_reason, reviewer_notes, practice_clients(name), practice_document_requests(request_title)')
      .eq('company_id', req.companyId).order('uploaded_at', { ascending: false }).limit(500);
    if (req.query.client_id) q = q.eq('client_id', parseInt(req.query.client_id, 10));
    if (req.query.request_id) q = q.eq('request_id', parseInt(req.query.request_id, 10));
    if (req.query.status) q = q.eq('status', String(req.query.status));
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    res.json({ files: data || [] });
  } catch (err) { fail(res, err, 'files'); }
});

// Counts for the request list: { by_request: { [id]: { total, pending } }, pending_total }
router.get('/counts', async (req, res) => {
  try {
    const { data, error } = await supabase.from('practice_document_files').select('request_id, status')
      .eq('company_id', req.companyId).neq('status', 'rejected').limit(10000);
    if (error) throw new Error(error.message);
    const by = {}; let pending = 0;
    for (const f of data || []) {
      if (f.status === 'uploaded') pending++;
      if (!f.request_id) continue;
      const b = by[f.request_id] || (by[f.request_id] = { total: 0, pending: 0 });
      b.total++; if (f.status === 'uploaded') b.pending++;
    }
    res.json({ by_request: by, pending_total: pending });
  } catch (err) { fail(res, err, 'counts'); }
});

router.get('/files/:id/url', async (req, res) => {
  try { res.json(await S.signedUrl(req.companyId, parseInt(req.params.id, 10))); }
  catch (err) { fail(res, err, 'file url'); }
});

router.post('/files/:id/accept', async (req, res) => {
  try {
    const r = await S.acceptFile(req.companyId, parseInt(req.params.id, 10), req.user.userId, { requestId: req.body.request_id, notes: req.body.notes });
    await auditFromReq(req, 'UPDATE', 'practice_document_file', r.file_id, { module: 'practice', action: 'accept', request_id: r.request_id });
    res.json(r);
  } catch (err) { fail(res, err, 'accept'); }
});

router.post('/files/:id/reject', async (req, res) => {
  try {
    const r = await S.rejectFile(req.companyId, parseInt(req.params.id, 10), req.user.userId, req.body.reason);
    await auditFromReq(req, 'UPDATE', 'practice_document_file', r.file_id, { module: 'practice', action: 'reject' });
    res.json(r);
  } catch (err) { fail(res, err, 'reject'); }
});

router.get('/clients/:clientId/link', async (req, res) => {
  try {
    const client = await S.clientOf(req.companyId, parseInt(req.params.clientId, 10));
    if (!client) return res.status(404).json({ error: 'Client not found' });
    res.json({ client: { id: client.id, name: client.name, email: client.email || null }, link: await S.linkStatus(req.companyId, client.id) });
  } catch (err) { fail(res, err, 'link status'); }
});

/**
 * Send (or re-send) the client's upload link by email. Body: { reminder?: boolean, email?: string }.
 * Always returns the new link too, so staff can also share it another way (e.g. WhatsApp).
 * A reminder bumps reminder_count on the client's outstanding requests.
 */
router.post('/clients/:clientId/send-link', async (req, res) => {
  try {
    const company = await S.companyRow(req.companyId);
    if (!company || !C.hasAddon(company.modules_enabled)) {
      return res.status(422).json({ error: 'Switch the Client Portal add-on on for this practice first (ECO Hub → Admin → Firmflow). Without it the client\'s link would not open.', code: 'CLIENT_PORTAL_NOT_ENABLED' });
    }
    const client = await S.clientOf(req.companyId, parseInt(req.params.clientId, 10));
    if (!client) return res.status(404).json({ error: 'Client not found' });
    if (client.is_active === false) return res.status(422).json({ error: 'This client is inactive.' });
    const to = String(req.body.email || client.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(422).json({ error: 'This client has no valid email address. Add one on the client, or type one in.', code: 'NO_EMAIL' });
    }
    const reminder = req.body.reminder === true;
    const requests = await S.outstandingRequests(req.companyId, client.id);
    const { raw, row } = await S.issueToken(req.companyId, client.id, req.user.userId, to);
    const url = C.portalUrl(raw);
    const firm = company.trading_name || company.company_name;
    const mail = C.renderPortalEmail({ clientName: client.name, firmName: firm, requests, url, reminder });
    const sent = await sendEmail({ to, subject: mail.subject, body: mail.text, html: mail.html, fromName: firm, replyTo: company.contact_email || undefined });

    if (reminder && sent.success && requests.length) {
      const now = new Date().toISOString();
      for (const r of requests) {
        const fields = { reminder_count: (r.reminder_count || 0) + 1, last_reminder_at: now, updated_at: now, updated_by: req.user.userId };
        if (r.request_status === 'requested') fields.request_status = 'reminder_sent';
        const { error } = await supabase.from('practice_document_requests').update(fields).eq('id', r.id).eq('company_id', req.companyId);
        if (error) throw new Error(error.message);
      }
    }
    await auditFromReq(req, 'CREATE', 'practice_portal_token', row.id, { module: 'practice', client_id: client.id, reminder, emailed: !!sent.success, requests: requests.length });
    res.json({
      emailed: !!sent.success, email_error: sent.success ? null : (sent.message || 'Email could not be sent'),
      sent_to: to, url, expires_at: row.expires_at, outstanding: requests.length,
    });
  } catch (err) { fail(res, err, 'send link'); }
});

router.post('/clients/:clientId/revoke-link', async (req, res) => {
  try {
    const client = await S.clientOf(req.companyId, parseInt(req.params.clientId, 10));
    if (!client) return res.status(404).json({ error: 'Client not found' });
    await S.revokeToken(req.companyId, client.id);
    await auditFromReq(req, 'UPDATE', 'practice_portal_token', null, { module: 'practice', client_id: client.id, action: 'revoke' });
    res.json({ revoked: true });
  } catch (err) { fail(res, err, 'revoke'); }
});

module.exports = router;
