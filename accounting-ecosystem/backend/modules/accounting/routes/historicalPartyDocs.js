'use strict';

/**
 * Historical customer / supplier documents — /api/accounting/historical-party-documents
 * (migration 209, services/historicalPartyDocs.js). Sub-ledger history only: nothing
 * here ever creates a journal.
 *
 *   GET  /template            Excel template (Instructions, Customers, Suppliers)
 *   GET  /context             suggested cutover date (finalized TB opening) + batches
 *   GET  /batches/:id/documents
 *   POST /preview             multipart: file, cutoverDate, createMissing → analysis, no writes
 *   POST /confirm             multipart: file, cutoverDate, createMissing, acknowledgeDifference,
 *                             expectedSha256, partyTypes ("customer,supplier") → batches
 *   POST /batches/:id/rollback { reason }
 *
 * Permissions follow Opening Balances: view / finalize (import) / archive (roll back).
 */

const express = require('express');
const multer = require('multer');
const { authenticate, hasPermission } = require('../middleware/auth');
const svc = require('../services/historicalPartyDocs');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

const userId = (req) => req.user?.userId || req.user?.id || null;
const truthy = (v) => v === true || v === 'true' || v === '1' || v === 'on';

function sendError(res, err, where) {
  const status = err.status || 500;
  if (status >= 500) console.error(`[historical-party-documents] ${where}:`, err);
  res.status(status).json({ error: err.message, ...(err.details ? { preview: err.details } : {}) });
}

function readUpload(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB.' : err.message });
    if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ error: 'Choose the Excel file to import.' });
    next();
  });
}

router.get('/template', authenticate, hasPermission('opening_balance.view'), (req, res) => {
  try {
    const buf = svc.buildTemplate();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="leo-historical-documents-template.xlsx"');
    res.send(buf);
  } catch (err) { sendError(res, err, 'template'); }
});

router.get('/context', authenticate, hasPermission('opening_balance.view'), async (req, res) => {
  try { res.json(await svc.getContext(req.companyId)); } catch (err) { sendError(res, err, 'context'); }
});

router.get('/batches/:id(\\d+)/documents', authenticate, hasPermission('opening_balance.view'), async (req, res) => {
  try {
    const out = await svc.batchDocuments(req.companyId, parseInt(req.params.id));
    if (!out) return res.status(404).json({ error: 'Batch not found.' });
    res.json(out);
  } catch (err) { sendError(res, err, 'batch documents'); }
});

router.post('/preview', authenticate, hasPermission('opening_balance.finalize'), readUpload, async (req, res) => {
  try {
    const p = await svc.preview(req.companyId, {
      buffer: req.file.buffer, fileName: req.file.originalname, cutoverDate: req.body.cutoverDate, createMissing: truthy(req.body.createMissing),
    });
    res.json(svc.stripInternal(p));
  } catch (err) { sendError(res, err, 'preview'); }
});

router.post('/confirm', authenticate, hasPermission('opening_balance.finalize'), readUpload, async (req, res) => {
  try {
    const partyTypes = String(req.body.partyTypes || '').split(',').map(s => s.trim()).filter(Boolean);
    const out = await svc.confirm(req.companyId, userId(req), {
      buffer: req.file.buffer, fileName: req.file.originalname, cutoverDate: req.body.cutoverDate,
      createMissing: truthy(req.body.createMissing), acknowledgeDifference: truthy(req.body.acknowledgeDifference),
      expectedSha256: req.body.expectedSha256 || null, partyTypes,
    });
    res.status(201).json(out);
  } catch (err) { sendError(res, err, 'confirm'); }
});

router.post('/batches/:id(\\d+)/rollback', authenticate, hasPermission('opening_balance.archive'), async (req, res) => {
  try {
    res.json({ batch: await svc.rollback(req.companyId, userId(req), parseInt(req.params.id), req.body && req.body.reason) });
  } catch (err) { sendError(res, err, 'rollback'); }
});

module.exports = router;
