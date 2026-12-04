'use strict';

/**
 * Firmflow "Client Portal" — PUBLIC routes (NO login). Mounted in server.js at
 * /api/portal/public with its own rate limiters. The ONLY gate is a valid token:
 * company + client always come from the token, never from the request. Every
 * failure (bad/expired/revoked token, inactive client, add-on off) answers the
 * same 404 (anti-enumeration, same as the password reset).
 *
 * No virus scanning (same posture as every upload in the ecosystem — tracked gap);
 * MIME + extension allow-list and a size cap, like Collector had.
 */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const { supabase } = require('../../../config/database');
const { logAudit } = require('../../../middleware/audit');
const C = require('./core');
const S = require('./service');

const router = express.Router();
const NOT_FOUND = { error: 'This link is invalid or has expired. Ask your accountant for a new one.' };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: C.MAX_FILE_BYTES, files: C.MAX_FILES },
  fileFilter: (req, file, cb) => (C.fileAllowed(file.mimetype, file.originalname)
    ? cb(null, true)
    : cb(new Error(`Unsupported file type: ${file.originalname}. Allowed: PDF, JPG, PNG, HEIC, WEBP.`))),
});

const firmName = co => (co && (co.trading_name || co.company_name)) || 'Your accountant';

// GET /api/portal/public/:token — what the client must still send
router.get('/:token', async (req, res) => {
  try {
    const ctx = await S.resolveToken(req.params.token);
    if (!ctx) return res.status(404).json(NOT_FOUND);
    const requests = await S.outstandingRequests(ctx.company.id, ctx.client.id);
    const { data: files, error } = await supabase.from('practice_document_files')
      .select('id, request_id, original_filename, status, reject_reason, uploaded_at')
      .eq('company_id', ctx.company.id).eq('client_id', ctx.client.id)
      .gte('uploaded_at', new Date(Date.now() - 90 * 86400000).toISOString())
      .order('uploaded_at', { ascending: false }).limit(200);
    if (error) throw new Error(error.message);
    res.json({
      firm_name: firmName(ctx.company),
      client_name: ctx.client.name,
      expires_at: ctx.token.expires_at,
      requests: requests.map(r => ({
        id: r.id, title: r.request_title, description: r.request_description || null,
        document_type: r.document_type || null, required_by: r.required_by_date || null,
        status: r.request_status,
      })),
      // what they sent in the last 90 days, so they can see it arrived (and why something was sent back)
      recent_files: (files || []).map(f => ({
        request_id: f.request_id, filename: f.original_filename, status: f.status,
        reason: f.status === 'rejected' ? f.reject_reason : null, uploaded_at: f.uploaded_at,
      })),
    });
  } catch (err) {
    console.error('[client-portal public] GET error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/portal/public/:token/upload — multipart: files[], request_id?, note?
router.post('/:token/upload', (req, res, next) => {
  upload.array('files', C.MAX_FILES)(req, res, err => (err ? res.status(400).json({ error: err.message }) : next()));
}, async (req, res) => {
  try {
    const ctx = await S.resolveToken(req.params.token);
    if (!ctx) return res.status(404).json(NOT_FOUND);
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files were uploaded.' });

    let reqRow = null;
    if (req.body.request_id) {
      const open = await S.outstandingRequests(ctx.company.id, ctx.client.id);
      reqRow = open.find(r => String(r.id) === String(req.body.request_id)) || null;
      if (!reqRow) return res.status(400).json({ error: 'That item is no longer open. Refresh the page.' });
    }
    const ip = String(req.ip || '').slice(0, 45) || null;
    const ua = String(req.headers['user-agent'] || '').slice(0, 500) || null;

    const results = [];
    for (const file of files) {
      try {
        const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        const r = await S.storeFile({ companyId: ctx.company.id, clientId: ctx.client.id, requestId: reqRow && reqRow.id,
          file, sha256, via: 'portal', tokenId: ctx.token.id, ip, userAgent: ua, note: req.body.note });
        results.push({ filename: file.originalname, accepted: true, possible_duplicate: r.possible_duplicate });
      } catch (e) {
        console.error('[client-portal public] upload failed:', file.originalname, e.message);
        results.push({ filename: file.originalname, accepted: false, error: 'Upload failed. Please try again.' });
      }
    }
    if (reqRow && results.some(r => r.accepted)) {
      await S.setRequestStatus(ctx.company.id, reqRow, C.statusAfterUpload(reqRow.request_status), null);
    }
    await logAudit({
      companyId: ctx.company.id, userEmail: 'client_portal_upload', module: 'practice', actionType: 'UPLOAD',
      entityType: 'practice_document_file', entityId: null, ipAddress: ip, userAgent: ua,
      metadata: { client_id: ctx.client.id, request_id: reqRow && reqRow.id, files: files.length, ok: results.filter(r => r.accepted).length },
    }).catch(() => {});
    res.json({ results });
  } catch (err) {
    console.error('[client-portal public] upload error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
