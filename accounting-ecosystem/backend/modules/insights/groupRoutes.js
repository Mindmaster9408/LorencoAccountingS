/**
 * Insights saved groups + consolidation API (Phase 4, 2026-12-01). Mounted in
 * the Insights router. Group routes are NOT scoped to the company in the
 * token: access is decided per group from the user's access to EVERY member
 * company (services/groupAccess.js).
 *
 *   GET    /groups                                   visible groups (+ canCreate)
 *   GET    /groups/candidates                        companies the user may group
 *   POST   /groups                                   create                       [manage all members]
 *   GET    /groups/:id                               group                        [view]
 *   PUT    /groups/:id                               rename / members / ownership  [manage]
 *   POST   /groups/:id/active                        deactivate / reactivate       [manage]
 *   GET    /groups/:id/consolidation?from&to         consolidated P&L, BS, dashboard [view]
 *   GET    /groups/:id/eliminations                  manual eliminations           [view]
 *   POST   /groups/:id/eliminations                  new balanced elimination      [manage]
 *   POST   /groups/:id/eliminations/:eid/cancel      cancel (reason)               [manage]
 *   GET    /groups/:id/accounts?companyId&kind       accounts for the form         [manage]
 *   GET    /groups/:id/changes                       change log                    [view]
 *   GET    /groups/:id/packs                         group packs (drafts: manage)  [view]
 *   POST   /groups/:id/packs                         new draft                     [manage]
 *   GET    /groups/:id/packs/recipients              owners who can be e-mailed    [manage]
 *   GET    /groups/:id/packs/:pid                    pack + comments               [view]
 *   PUT    /groups/:id/packs/:pid                    edit draft                    [manage]
 *   DELETE /groups/:id/packs/:pid                    delete draft                  [manage]
 *   POST   /groups/:id/packs/:pid/publish            freeze consolidation + publish [manage]
 *   POST   /groups/:id/packs/:pid/withdraw           withdraw (reason)             [manage]
 *   GET    /groups/:id/packs/:pid/pdf                PDF                           [view]
 *   POST   /groups/:id/packs/:pid/comments           comment / question            [view]
 */

const express = require('express');
const { supabase } = require('../../config/database');
const admin = require('./services/groupAdminService');
const access = require('./services/groupAccess');
const { loadGroup } = require('./services/consolidationService');
const { consolidateInsights } = require('./services/groupInsightsService');
const packs = require('./services/packService');
const { renderGroupPackPdf } = require('./services/packPdf');
const forecast = require('./services/forecastService');
const { _internal: { isValidDate } } = require('./services/overviewService');

const router = express.Router();
const MAX_RANGE_DAYS = 3 * 366;
const PACK_SECTIONS = { finance: true, sales: false, people: false, fleet: false, forecast: true };

function fail(res, err, what) {
  if (err instanceof admin.GroupError || err instanceof packs.PackError) return res.status(err.status).json({ error: err.message });
  if (err && /does not balance|not a member of the group|does not belong to company|elimination cannot|cannot be changed|cannot be deleted|is final|frozen|audit trail|cannot use a/i.test(err.message || '')) {
    return res.status(409).json({ error: err.message });
  }
  console.error(`[insights] groups ${what}:`, err && err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

function intParam(v) { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; }

/** Loads the group and decides view/manage for this user. */
async function withGroup(req, res, next) {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid group id' });
  try {
    const group = await loadGroup(id);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const ids = group.members.map(m => m.companyId);
    const [view, manage] = await Promise.all([access.canViewGroup(req.user, ids), access.canManageGroup(req.user, ids)]);
    if (!view || (!group.is_active && !manage)) return res.status(404).json({ error: 'Group not found' });
    req.group = group;
    req.groupCanManage = manage;
    next();
  } catch (err) { fail(res, err, 'load the group'); }
}
function needManage(req, res, next) {
  if (!req.groupCanManage) return res.status(403).json({ error: 'Only the accountant or practice that manages every company in this group can change it.' });
  next();
}

function period(req, res) {
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) { res.status(400).json({ error: 'from and to are required as YYYY-MM-DD dates' }); return null; }
  if (from > to) { res.status(400).json({ error: 'from must be on or before to' }); return null; }
  if ((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000 > MAX_RANGE_DAYS) {
    res.status(400).json({ error: 'Date range may be at most 3 years' }); return null;
  }
  return { from, to };
}

// ─── Groups ──────────────────────────────────────────────────────────────────

router.get('/groups', async (req, res) => {
  try {
    const groups = await admin.listGroupsFor(req.user, { includeInactive: true });
    res.json({ groups });
  } catch (err) { fail(res, err, 'list the groups'); }
});

router.get('/groups/candidates', async (req, res) => {
  try {
    res.json({ companies: await access.manageCandidates(req.user) });
  } catch (err) { fail(res, err, 'list the companies'); }
});

router.post('/groups', async (req, res) => {
  try {
    const { id } = await admin.createGroup(req.user, req.body || {});
    res.status(201).json({ group: await loadGroup(id) });
  } catch (err) { fail(res, err, 'create the group'); }
});

router.get('/groups/:id', withGroup, (req, res) => {
  res.json({ group: req.group, canManage: req.groupCanManage });
});

router.put('/groups/:id', withGroup, needManage, async (req, res) => {
  try {
    const r = await admin.updateGroup(req.user, req.group.id, req.body || {});
    res.json({ ...r, group: await loadGroup(req.group.id) });
  } catch (err) { fail(res, err, 'save the group'); }
});

router.post('/groups/:id/active', withGroup, needManage, async (req, res) => {
  try {
    res.json(await admin.setActive(req.user, req.group.id, req.body?.active === true));
  } catch (err) { fail(res, err, 'change the group'); }
});

router.get('/groups/:id/consolidation', withGroup, async (req, res) => {
  const p = period(req, res); if (!p) return;
  try {
    // Phase 7: + comparison, group targets, group budget (sum of members), commentary
    res.json({ ...(await consolidateInsights(req.group, p.from, p.to, { enqueue: !!(req.user && req.user.userId) })), canManage: req.groupCanManage });
  } catch (err) { fail(res, err, 'consolidate the group'); }
});

// ─── Eliminations ────────────────────────────────────────────────────────────

router.get('/groups/:id/eliminations', withGroup, async (req, res) => {
  try { res.json({ eliminations: await admin.listEliminations(req.group.id) }); } catch (err) { fail(res, err, 'list the eliminations'); }
});

router.post('/groups/:id/eliminations', withGroup, needManage, async (req, res) => {
  try { res.status(201).json(await admin.createElimination(req.user, req.group.id, req.body || {})); } catch (err) { fail(res, err, 'save the elimination'); }
});

router.post('/groups/:id/eliminations/:eid/cancel', withGroup, needManage, async (req, res) => {
  const eid = intParam(req.params.eid);
  if (!eid) return res.status(400).json({ error: 'Invalid elimination id' });
  try { res.json(await admin.cancelElimination(req.user, req.group.id, eid, req.body?.reason)); } catch (err) { fail(res, err, 'cancel the elimination'); }
});

router.get('/groups/:id/accounts', withGroup, needManage, async (req, res) => {
  const cid = intParam(req.query.companyId);
  if (!cid) return res.status(400).json({ error: 'companyId is required' });
  try { res.json({ accounts: await admin.memberAccounts(req.group.id, cid, req.query.kind === 'bs' ? 'bs' : 'pl') }); } catch (err) { fail(res, err, 'list the accounts'); }
});

router.get('/groups/:id/changes', withGroup, async (req, res) => {
  try { res.json({ changes: await admin.listChanges(req.group.id) }); } catch (err) { fail(res, err, 'load the change log'); }
});

// ─── Group report packs ──────────────────────────────────────────────────────

const parentOf = req => req.group.parent_company_id;
const scope = req => ({ groupId: req.group.id });

/** Owners of member companies (direct owner_viewer / business_owner with e-mail) who can see the whole group. */
async function groupRecipients(group) {
  const seen = new Map();
  for (const m of group.members) {
    for (const r of await packs.eligibleRecipients(m.companyId)) if (!seen.has(r.userId)) seen.set(r.userId, r);
  }
  if (!seen.size) return [];
  const { data: users, error } = await supabase.from('users').select('id, is_super_admin').in('id', [...seen.keys()]);
  if (error) throw error;
  const sa = new Map((users || []).map(u => [u.id, !!u.is_super_admin]));
  const ids = group.members.map(m => m.companyId);
  const out = [];
  for (const r of seen.values()) {
    if (await access.canViewGroup({ userId: r.userId, isSuperAdmin: sa.get(r.userId) }, ids)) out.push(r);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function packBody(body) {
  const b = body || {};
  const out = { ...b, sections: PACK_SECTIONS };
  if (b.sectionNotes) out.sectionNotes = { finance: b.sectionNotes.finance };
  return out;
}

router.get('/groups/:id/packs', withGroup, async (req, res) => {
  try { res.json({ packs: await packs.listPacks(parentOf(req), { includeDrafts: req.groupCanManage, ...scope(req) }) }); } catch (err) { fail(res, err, 'list the group packs'); }
});

router.post('/groups/:id/packs', withGroup, needManage, async (req, res) => {
  try { res.status(201).json({ pack: await packs.createDraft(parentOf(req), req.user, packBody(req.body), scope(req)) }); } catch (err) { fail(res, err, 'create the group pack'); }
});

router.get('/groups/:id/packs/recipients', withGroup, needManage, async (req, res) => {
  try { res.json({ recipients: await groupRecipients(req.group) }); } catch (err) { fail(res, err, 'list the owners'); }
});

router.get('/groups/:id/packs/:pid', withGroup, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try {
    const pack = await packs.getPack(parentOf(req), pid, { includeDrafts: req.groupCanManage, ...scope(req) });
    const [comments, notifications] = await Promise.all([
      pack.status === 'draft' ? [] : packs.listComments(parentOf(req), pid),
      req.groupCanManage && pack.status !== 'draft' ? packs.listNotifications(parentOf(req), pid) : [],
    ]);
    res.json({ pack, comments, notifications, permissions: { manage: req.groupCanManage, comment: pack.status === 'published' } });
  } catch (err) { fail(res, err, 'load the group pack'); }
});

router.put('/groups/:id/packs/:pid', withGroup, needManage, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try {
    const body = { ...req.body };
    if (body.sectionNotes) body.sectionNotes = { finance: body.sectionNotes.finance };
    delete body.sections;
    res.json({ pack: await packs.updateDraft(parentOf(req), req.user, pid, body, scope(req)) });
  } catch (err) { fail(res, err, 'save the group pack'); }
});

router.delete('/groups/:id/packs/:pid', withGroup, needManage, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try { res.json(await packs.deleteDraft(parentOf(req), pid, scope(req))); } catch (err) { fail(res, err, 'delete the group pack'); }
});

router.post('/groups/:id/packs/:pid/publish', withGroup, needManage, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try {
    const { notify, recipientUserIds } = req.body || {};
    res.json(await packs.publishPack(parentOf(req), req, pid, {
      notify: notify === true, recipientUserIds, groupId: req.group.id,
      snapshotFn: async pack => {
        const snap = await consolidateInsights(req.group, pack.period_from, pack.period_to, { enqueue: false });
        // Phase 5/7: group 13-week cash + 12-month forecast as at publishing (base scenario)
        try {
          snap.forecast = { asOf: forecast.todaySA(), cash13: await forecast.groupCash13(req.group, { scenario: 'base' }) };
          try { snap.forecast.threeWay = await forecast.groupThreeWay(req.group, { scenario: 'base' }); } catch (e) {
            console.error('[insights] group pack 3-way:', e.message);
            snap.forecast.threeWay = { available: false, reason: 'error' };
          }
          snap.forecast.available = !!(snap.forecast.cash13.available || snap.forecast.threeWay.available);
        } catch (err) {
          console.error('[insights] group pack forecast:', err.message);
          snap.forecast = { available: false, reason: 'error' };
        }
        return snap;
      },
      eligibleFn: () => groupRecipients(req.group),
      name: `${req.group.name} (group)`,
    }));
  } catch (err) { fail(res, err, 'publish the group pack'); }
});

router.post('/groups/:id/packs/:pid/withdraw', withGroup, needManage, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try { res.json({ pack: await packs.withdrawPack(parentOf(req), req.user, pid, req.body?.reason, scope(req)) }); } catch (err) { fail(res, err, 'withdraw the group pack'); }
});

router.get('/groups/:id/packs/:pid/pdf', withGroup, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try {
    const pack = await packs.getPack(parentOf(req), pid, { includeDrafts: false, ...scope(req) });
    if (pack.status === 'draft') return res.status(409).json({ error: 'A draft has no PDF yet — publish it first.' });
    const pdf = await renderGroupPackPdf({ pack, groupName: req.group.name });
    const safe = String(pack.title).replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '_').slice(0, 80) || 'group_pack';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) { fail(res, err, 'create the PDF'); }
});

router.post('/groups/:id/packs/:pid/comments', withGroup, async (req, res) => {
  const pid = intParam(req.params.pid); if (!pid) return res.status(400).json({ error: 'Invalid pack id' });
  try {
    const body = { ...req.body };
    if (body.section && !['summary', 'finance'].includes(body.section)) body.section = 'finance';
    res.status(201).json({ comment: await packs.addComment(parentOf(req), req.user, pid, body, scope(req)) });
  } catch (err) { fail(res, err, 'save the comment'); }
});

module.exports = router;
// shared with forecastRoutes.js (Phase 5 group forecast) — one place decides group access
module.exports.withGroup = withGroup;
module.exports.needManage = needManage;
