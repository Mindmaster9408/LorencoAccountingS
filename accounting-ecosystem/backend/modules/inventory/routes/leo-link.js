'use strict';
// ============================================================================
// routes/leo-link.js — Stockton → Ledger Leo daily stock journal (migration 212)
// Mounted at: /api/inventory/leo-link
//
//   GET  /                 status: switch, accounts, Stockton vs Leo value, pending, runs
//   PUT  /                 { enabled: true|false }
//   POST /run              create today's + earlier drafts now (normally hourly, finished days)
//   POST /opening          { contraAccountId } draft opening journal (once)
//   POST /create-grni-account  adds 2060 "Goods Received Not Invoiced" to Leo's chart
//   GET  /accounts         Leo accounts for the opening-journal picker
// Journals are DRAFTS — the accountant posts them in Leo (Ruan 2026-12-04).
// ============================================================================

const express = require('express');
const { supabase } = require('../../../config/database');
const { auditFromReq } = require('../../../middleware/audit');
const { requirePerm, PERM } = require('../permissions');
const link = require('../services/leoLinkService');

const router = express.Router();
const fail = (res, err, what) => {
  const code = err.statusCode || (err.code === 'LOCKED' ? 409 : 500);
  if (code >= 500) console.error(`[stockton-leo] ${what}:`, err.message);
  res.status(code).json({ error: err.message, missing: err.missing });
};

router.get('/', requirePerm(PERM.COST_VIEW), async (req, res) => {
  try { res.json(await link.status(req.companyId)); } catch (err) { fail(res, err, 'status'); }
});

router.put('/', requirePerm(PERM.CONFIGURE), async (req, res) => {
  try {
    const on = req.body && req.body.enabled === true;
    const settings = on ? await link.enable(req.companyId, req.user.userId) : await link.disable(req.companyId, req.user.userId);
    await auditFromReq(req, on ? 'ENABLE' : 'DISABLE', 'inventory_leo_link', req.companyId, {
      start_at: settings.start_at, opening_value: settings.opening_value,
    });
    res.json({ settings });
  } catch (err) { fail(res, err, 'switch'); }
});

router.post('/run', requirePerm(PERM.CONFIGURE), async (req, res) => {
  try {
    const result = await link.runCompany(req.companyId, req.user.userId, { includeToday: true });
    await auditFromReq(req, 'RUN', 'inventory_leo_link', req.companyId, { created: result.created, failed: result.failed });
    res.json(result);
  } catch (err) { fail(res, err, 'run'); }
});

router.post('/opening', requirePerm(PERM.CONFIGURE), async (req, res) => {
  try {
    const journal = await link.createOpeningJournal(req.companyId, req.user.userId, req.body && req.body.contraAccountId);
    await auditFromReq(req, 'CREATE', 'inventory_leo_opening', journal.id, { contra_account_id: req.body.contraAccountId });
    res.status(201).json({ journal: { id: journal.id, status: journal.status, reference: journal.reference } });
  } catch (err) { fail(res, err, 'opening'); }
});

router.post('/create-grni-account', requirePerm(PERM.CONFIGURE), async (req, res) => {
  try {
    const { data: existing, error: eErr } = await supabase.from('accounts').select('id, code, name, type, is_active')
      .eq('company_id', req.companyId).eq('code', '2060').maybeSingle();
    if (eErr) throw eErr;
    if (existing) {
      return res.status(409).json({ error: `Account 2060 already exists ("${existing.name}", ${existing.type}). Set it under Leo → Chart of Accounts → Account roles if it is your GRNI account.` });
    }
    const { data, error } = await supabase.from('accounts').insert({
      company_id: req.companyId, code: '2060', name: 'Goods Received Not Invoiced', type: 'liability',
      sub_type: 'current_liability', reporting_group: 'creditors', sort_order: 2060, is_active: true,
      description: 'Stockton: stock received from suppliers whose invoice has not been captured yet. Supplier invoices for stock items are coded to this account.',
    }).select('id, code, name, type').single();
    if (error) throw error;
    await auditFromReq(req, 'CREATE', 'accounts', data.id, { code: '2060', reason: 'Stockton GRNI' });
    res.status(201).json({ account: data });
  } catch (err) { fail(res, err, 'create GRNI'); }
});

router.get('/accounts', requirePerm(PERM.CONFIGURE), async (req, res) => {
  try {
    const { data, error } = await supabase.from('accounts').select('id, code, name, type')
      .eq('company_id', req.companyId).eq('is_active', true).eq('is_postable', true).order('code');
    if (error) throw error;
    res.json({ accounts: data || [] });
  } catch (err) { fail(res, err, 'accounts'); }
});

module.exports = router;
