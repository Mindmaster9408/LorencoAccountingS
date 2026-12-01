'use strict';

/**
 * ============================================================================
 * Assets — Phase 2 routes (mounted inside the Assets router, so the company
 * and asset-role checks of modules/assets/index.js already ran)
 * ============================================================================
 *   GET  /settings                     settings + SARS default lives
 *   PUT  /settings                     Leo disposal accounts, auto-depreciation, reminders
 *   GET  /leo-accounts                 postable Leo accounts (for the pickers)
 *   GET  /depreciation                 company state: pending months, runs, unlinked assets
 *   POST /depreciation/run             { period } — post one month (oldest first)
 *   POST /depreciation/runs/:id/retry  re-post a failed run on its own journal
 *   POST /assets/:id/disposal/post     post / retry the disposal journal
 *   GET  /stock-items?q=               Stockton items (companies using Stockton)
 *   POST /services/:id/parts           draw a part from stock for a service
 *   POST /parts/:id/return             return a part to stock
 *   POST /reminders/preview            the e-mail as it would go out today
 *   POST /reminders/send-now           send today's e-mail now
 * Posting to Leo needs JOURNALS.POST (accountant / owner / administrator).
 * ============================================================================
 */

const express = require('express');
const { supabase } = require('../../config/database');
const { hasPermission } = require('../../config/permissions');
const { auditFromReq } = require('../../middleware/audit');
const V = require('./validation');
const C = require('./services/depreciationCalc');
const dep = require('./services/depreciationRunner');
const parts = require('./services/partsService');
const reminders = require('./services/reminderService');

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OWNER_ROLES = new Set(['super_admin', 'business_owner', 'administrator', 'admin', 'practice_manager']);

const parseId = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const userId = req => req.user?.userId || null;
const canPostToLeo = req => !!req.user?.isSuperAdmin || hasPermission(req.user?.role, 'JOURNALS', 'POST');
const isOwner = req => !!req.user?.isSuperAdmin || OWNER_ROLES.has(req.user?.role);

function needLeo(req, res, next) {
  if (canPostToLeo(req)) return next();
  return res.status(403).json({ error: 'Only an accountant, owner or administrator may do this (it posts to Ledger Leo).' });
}

const STATUS_BY_CODE = { BAD_INPUT: 400, NOTHING: 409, ORDER: 409, LOCKED: 409, POST_FAILED: 422, NOT_FOUND: 404 };
function wrap(fn) {
  return (req, res) => fn(req, res).catch(err => {
    const status = STATUS_BY_CODE[err.code];
    if (status) return res.status(status).json({ error: err.message, runId: err.runId });
    console.error(`[assets] ${req.method} ${req.originalUrl}:`, err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
}

async function accountOk(req, id) {
  if (id == null) return true;
  const { data } = await supabase.from('accounts').select('id, is_active, is_postable').eq('id', id).eq('company_id', req.companyId).maybeSingle();
  return !!(data && data.is_active !== false && data.is_postable !== false);
}

// ── Settings ────────────────────────────────────────────────────────────────

router.get('/settings', wrap(async (req, res) => {
  const settings = await dep.loadSettings(req.companyId);
  res.json({
    settings,
    sarsDefaultLifeMonths: C.SARS_DEFAULT_LIFE_MONTHS,
    permissions: { canPostToLeo: canPostToLeo(req), isOwner: isOwner(req) },
    usesStockton: await parts.companyUsesStockton(req.companyId),
  });
}));

router.put('/settings', wrap(async (req, res) => {
  const { value, errors } = V.cleanRecord('settings', req.body, { partial: true });
  const leoFields = ['auto_depreciation', 'disposal_clearing_account_id', 'disposal_gain_loss_account_id'].filter(f => value[f] !== undefined);
  const reminderFields = ['reminders_enabled', 'reminder_recipients'].filter(f => value[f] !== undefined);
  if (leoFields.length && !canPostToLeo(req)) return res.status(403).json({ error: 'Only an accountant, owner or administrator may change the Leo settings.' });
  if (reminderFields.length && !isOwner(req) && !canPostToLeo(req)) return res.status(403).json({ error: 'Only the owner or an administrator may change reminder e-mails.' });
  for (const f of ['disposal_clearing_account_id', 'disposal_gain_loss_account_id']) {
    if (value[f] != null && !(await accountOk(req, value[f]))) errors.push(`${f} is not an active, postable account of this company`);
  }
  if (value.reminder_recipients !== undefined) {
    const list = String(value.reminder_recipients || '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    const badOnes = list.filter(s => !EMAIL_RE.test(s));
    if (badOnes.length) errors.push(`not valid e-mail addresses: ${badOnes.join(', ')}`);
    if (list.length > 10) errors.push('at most 10 reminder recipients');
    value.reminder_recipients = list.length ? [...new Set(list)] : null;
  }
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  const before = await dep.loadSettings(req.companyId);
  const row = { ...value, company_id: req.companyId, updated_by_user_id: userId(req), updated_at: new Date().toISOString() };
  const { data, error } = await supabase.from('asset_settings').upsert(row, { onConflict: 'company_id' }).select().single();
  if (error) throw error;
  const changes = {};
  for (const k of Object.keys(value)) if (JSON.stringify(before[k]) !== JSON.stringify(value[k])) changes[k] = { from: before[k], to: value[k] };
  await auditFromReq(req, 'UPDATE', 'asset_settings', req.companyId, { module: 'assets', metadata: { changes } });
  res.json({ settings: data });
}));

router.get('/leo-accounts', needLeo, wrap(async (req, res) => {
  const { data, error } = await supabase.from('accounts')
    .select('id, code, name, type, sub_type, reporting_group')
    .eq('company_id', req.companyId).eq('is_active', true).neq('is_postable', false).order('code').limit(1000);
  if (error) throw error;
  res.json({ accounts: data || [] });
}));

// ── Depreciation ────────────────────────────────────────────────────────────

router.get('/depreciation', needLeo, wrap(async (req, res) => {
  res.json(await dep.companyState(req.companyId));
}));

router.post('/depreciation/run', needLeo, wrap(async (req, res) => {
  const period = String((req.body && req.body.period) || '');
  const result = await dep.runMonth(req.companyId, period, { userId: userId(req), trigger: 'manual' });
  await auditFromReq(req, 'CREATE', 'asset_depreciation_run', result.runId, { module: 'assets', metadata: { period, journal_id: result.journalId, total: result.total, assets: result.assetCount } });
  res.status(201).json(result);
}));

router.post('/depreciation/runs/:runId/retry', needLeo, wrap(async (req, res) => {
  const result = await dep.retryRun(req.companyId, parseId(req.params.runId), { userId: userId(req) });
  await auditFromReq(req, 'UPDATE', 'asset_depreciation_run', result.runId, { module: 'assets', metadata: { retried: true, journal_id: result.journalId } });
  res.json(result);
}));

router.post('/assets/:id/disposal/post', needLeo, wrap(async (req, res) => {
  const result = await dep.postDisposal(req.companyId, parseId(req.params.id), { userId: userId(req) });
  if (result.status === 'posted') await auditFromReq(req, 'CREATE', 'asset_disposal_journal', parseId(req.params.id), { module: 'assets', metadata: { journal_id: result.journalId, gain_loss: result.gainLoss } });
  res.json(result);
}));

// ── Stockton parts ──────────────────────────────────────────────────────────

async function requireStockton(req, res) {
  if (await parts.companyUsesStockton(req.companyId)) return true;
  res.status(409).json({ error: 'This company does not use Stockton, so parts cannot be drawn from stock.' });
  return false;
}

router.get('/stock-items', wrap(async (req, res) => {
  if (!(await requireStockton(req, res))) return;
  res.json({ items: await parts.searchItems(req.companyId, req.query.q) });
}));

router.post('/services/:id/parts', wrap(async (req, res) => {
  if (!(await requireStockton(req, res))) return;
  const { data: service, error } = await supabase.from('asset_service_logs').select('*')
    .eq('id', parseId(req.params.id)).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  if (!service) return res.status(404).json({ error: 'Service not found' });
  const { value, errors } = V.cleanRecord('part', req.body);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  const { data: asset } = await supabase.from('assets').select('id, name, registration_number').eq('id', service.asset_id).eq('company_id', req.companyId).single();
  const part = await parts.issuePart({ companyId: req.companyId, userId: userId(req), asset, service, itemId: value.inventory_item_id, quantity: value.quantity });
  await auditFromReq(req, 'CREATE', 'asset_service_part', part.id, { module: 'assets', metadata: { asset_id: asset.id, service_id: service.id, item_id: part.inventory_item_id, quantity: part.quantity, total_cost: part.total_cost } });
  res.status(201).json({ part });
}));

router.post('/parts/:id/return', wrap(async (req, res) => {
  const { data: part, error } = await supabase.from('asset_service_parts').select('*')
    .eq('id', parseId(req.params.id)).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  if (!part) return res.status(404).json({ error: 'Part not found' });
  const done = await parts.returnPart({ companyId: req.companyId, userId: userId(req), part });
  await auditFromReq(req, 'UPDATE', 'asset_service_part', part.id, { module: 'assets', metadata: { returned: true, quantity: part.quantity } });
  res.json({ part: done });
}));

// ── Reminder e-mails ────────────────────────────────────────────────────────

function needOwner(req, res, next) {
  if (isOwner(req) || canPostToLeo(req)) return next();
  return res.status(403).json({ error: 'Only the owner or an administrator may do this.' });
}

router.post('/reminders/preview', needOwner, wrap(async (req, res) => {
  res.json(await reminders.sendCompanyReminder(req.companyId, { dryRun: true }));
}));

router.post('/reminders/send-now', needOwner, wrap(async (req, res) => {
  const result = await reminders.sendCompanyReminder(req.companyId, { force: true });
  await auditFromReq(req, 'CREATE', 'expiry_reminder', req.companyId, { module: 'assets', metadata: { status: result.status, items: result.items, recipients: result.recipients } });
  res.json(result);
}));

module.exports = router;
