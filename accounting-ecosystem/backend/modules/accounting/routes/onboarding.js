/**
 * Ledger Leo — guided setup ("Getting started") routes
 * Mounted at /api/accounting/onboarding (modules/accounting/index.js).
 *
 *   GET    /status              every setup step + its status, computed from real data
 *   POST   /decisions           { step, decision, reason? } — "this does not apply to us"
 *   DELETE /decisions/:step     undo that answer
 *
 * See services/onboardingService.js for the steps and the rules.
 */
const express = require('express');
const router = express.Router();
const { authenticate, authorize, hasPermission } = require('../middleware/auth');
const AuditLogger = require('../services/auditLogger');
const onboarding = require('../services/onboardingService');

function companyOf(req, res) {
  const companyId = req.user && req.user.companyId;
  if (!companyId) {
    res.status(400).json({ error: 'No company context — please select a company and try again' });
    return null;
  }
  return companyId;
}

function sendError(res, err, fallback) {
  const status = err.statusCode || 500;
  if (status >= 500) console.error(`[onboarding] ${fallback}:`, err.message);
  res.status(status).json({ error: status >= 500 ? fallback : err.message, detail: status >= 500 ? err.message : undefined });
}

router.get('/status', authenticate, hasPermission('company.view'), async (req, res) => {
  const companyId = companyOf(req, res);
  if (!companyId) return;
  try {
    res.json(await onboarding.getStatus(companyId));
  } catch (err) {
    sendError(res, err, 'Could not load the setup checklist');
  }
});

router.post('/decisions', authenticate, authorize('admin', 'accountant'), async (req, res) => {
  const companyId = companyOf(req, res);
  if (!companyId) return;
  try {
    const { step, decision, reason } = req.body || {};
    const row = await onboarding.setDecision(companyId, req.user.id, step, decision, reason);
    await AuditLogger.logUserAction(req, 'SETUP_DECISION', 'LEO_SETUP', companyId, null,
      { step, decision, reason: row.reason }, `Setup step "${step}" marked as not applicable (${decision})`);
    res.json({ decision: row, ...(await onboarding.getStatus(companyId)) });
  } catch (err) {
    sendError(res, err, 'Could not save the setup answer');
  }
});

router.delete('/decisions/:step', authenticate, authorize('admin', 'accountant'), async (req, res) => {
  const companyId = companyOf(req, res);
  if (!companyId) return;
  try {
    const removed = await onboarding.clearDecision(companyId, req.params.step);
    if (removed) {
      await AuditLogger.logUserAction(req, 'SETUP_DECISION_UNDONE', 'LEO_SETUP', companyId,
        { step: removed.step, decision: removed.decision }, null, `Setup step "${removed.step}" answer undone`);
    }
    res.json({ removed: !!removed, ...(await onboarding.getStatus(companyId)) });
  } catch (err) {
    sendError(res, err, 'Could not undo the setup answer');
  }
});

module.exports = router;
