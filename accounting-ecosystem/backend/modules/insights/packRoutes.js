/**
 * Insights report packs API (Phase 2, 2026-12-01) — mounted inside the
 * Insights router (after requireCompany), so every route is company-scoped.
 *
 *   GET    /packs                    list (drafts only for builders)
 *   POST   /packs                    new draft                      [manage]
 *   GET    /packs/recipients         owners who can be e-mailed     [manage]
 *   GET    /packs/:id                pack + comments
 *   PUT    /packs/:id                edit draft                     [manage]
 *   DELETE /packs/:id                delete draft                   [manage]
 *   POST   /packs/:id/publish        freeze figures + publish       [manage]
 *   POST   /packs/:id/notify         e-mail a published pack again  [manage]
 *   POST   /packs/:id/withdraw       withdraw (reason required)     [manage]
 *   GET    /packs/:id/pdf            PDF of a published/withdrawn pack
 *   POST   /packs/:id/comments       comment / reply                [comment]
 */

const express = require('express');
const packs = require('./services/packService');
const { renderPackPdf } = require('./services/packPdf');
const { canViewPacks, canCommentPacks, canManagePacks } = require('./services/packAccess');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof packs.PackError) return res.status(err.status).json({ error: err.message });
  // A trigger refusal (migration 196) means someone raced past the app checks
  if (err && /frozen|cannot be deleted|is final|cannot be withdrawn|audit trail/i.test(err.message || '')) {
    return res.status(409).json({ error: err.message });
  }
  console.error(`[insights] packs ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

function packId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: 'Invalid pack id' }); return null; }
  return id;
}

function needView(req, res, next) {
  if (!canViewPacks(req)) return res.status(403).json({ error: 'Your role does not include report packs for this company.' });
  next();
}
function needManage(req, res, next) {
  if (!canManagePacks(req)) return res.status(403).json({ error: 'Only the accountant or practice can build and publish report packs.' });
  next();
}

router.get('/packs', needView, async (req, res) => {
  try {
    res.json({ packs: await packs.listPacks(req.companyId, { includeDrafts: canManagePacks(req) }) });
  } catch (err) { fail(res, err, 'list the report packs'); }
});

router.post('/packs', needManage, async (req, res) => {
  try {
    res.status(201).json({ pack: await packs.createDraft(req.companyId, req.user, req.body) });
  } catch (err) { fail(res, err, 'create the report pack'); }
});

router.get('/packs/recipients', needManage, async (req, res) => {
  try {
    res.json({ recipients: await packs.eligibleRecipients(req.companyId) });
  } catch (err) { fail(res, err, 'list the owners'); }
});

router.get('/packs/:id', needView, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    const manage = canManagePacks(req);
    const pack = await packs.getPack(req.companyId, id, { includeDrafts: manage });
    const [comments, notifications] = await Promise.all([
      pack.status === 'draft' ? [] : packs.listComments(req.companyId, id),
      manage && pack.status !== 'draft' ? packs.listNotifications(req.companyId, id) : [],
    ]);
    res.json({
      pack, comments, notifications,
      permissions: { manage, comment: canCommentPacks(req) && pack.status === 'published' },
    });
  } catch (err) { fail(res, err, 'load the report pack'); }
});

router.put('/packs/:id', needManage, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    res.json({ pack: await packs.updateDraft(req.companyId, req.user, id, req.body) });
  } catch (err) { fail(res, err, 'save the report pack'); }
});

router.delete('/packs/:id', needManage, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    res.json(await packs.deleteDraft(req.companyId, id));
  } catch (err) { fail(res, err, 'delete the report pack'); }
});

router.post('/packs/:id/publish', needManage, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    const { notify, recipientUserIds } = req.body || {};
    res.json(await packs.publishPack(req.companyId, req, id, { notify: notify === true, recipientUserIds }));
  } catch (err) { fail(res, err, 'publish the report pack'); }
});

router.post('/packs/:id/notify', needManage, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    const pack = await packs.getPack(req.companyId, id, { includeDrafts: true });
    if (pack.status !== 'published') return res.status(409).json({ error: 'Only a published pack can be e-mailed.' });
    const ids = [...new Set((Array.isArray(req.body?.recipientUserIds) ? req.body.recipientUserIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) return res.status(400).json({ error: 'Choose at least one person to e-mail.' });
    const eligible = await packs.eligibleRecipients(req.companyId);
    const byId = new Map(eligible.map(r => [r.userId, r]));
    if (ids.some(i => !byId.has(i))) return res.status(400).json({ error: 'Some chosen people are not owners of this company or have no e-mail address.' });
    res.json({ notification: await packs.sendPublishNotice(req.companyId, req.user, pack, ids.map(i => byId.get(i))) });
  } catch (err) { fail(res, err, 'send the e-mail'); }
});

router.post('/packs/:id/withdraw', needManage, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    res.json({ pack: await packs.withdrawPack(req.companyId, req.user, id, req.body?.reason) });
  } catch (err) { fail(res, err, 'withdraw the report pack'); }
});

router.get('/packs/:id/pdf', needView, async (req, res) => {
  const id = packId(req, res); if (!id) return;
  try {
    const pack = await packs.getPack(req.companyId, id, { includeDrafts: false });
    if (pack.status === 'draft') return res.status(409).json({ error: 'A draft has no PDF yet — publish it first.' });
    const companyName = await packs.companyName(req.companyId);
    const pdf = await renderPackPdf({ pack, companyName });
    const safe = String(pack.title).replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '_').slice(0, 80) || 'report_pack';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) { fail(res, err, 'create the PDF'); }
});

router.post('/packs/:id/comments', async (req, res) => {
  const id = packId(req, res); if (!id) return;
  if (!canCommentPacks(req)) return res.status(403).json({ error: 'Your role may not comment on report packs.' });
  try {
    res.status(201).json({ comment: await packs.addComment(req.companyId, req.user, id, req.body) });
  } catch (err) { fail(res, err, 'save the comment'); }
});

module.exports = router;
