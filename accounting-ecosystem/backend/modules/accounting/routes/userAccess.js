/**
 * ============================================================================
 * Leo user access levels — /api/accounting/user-access   (migration 217)
 * ============================================================================
 * A Leo admin narrows one user's LEO access for this company, e.g. to
 * "customers & suppliers only". The user's ECO role (and so their access to
 * Charlie, Paytime, the ECO Hub) is never touched. See services/leoUserAccess.js.
 *
 *   GET  /me          → { level }  (every Leo user; drives the menu)
 *   GET  /            → company members + their Leo level   (Leo admin)
 *   PUT  /:userId     → { level: 'customers_suppliers' | null }  (Leo admin)
 *
 * Who can be restricted: active direct members of this company
 * (user_company_access). Never a super admin, the business owner, or yourself
 * (so a company can never lock its own owner out of Leo).
 * ============================================================================
 */

const express = require('express');
const { supabase } = require('../../../config/database');
const { authenticate, hasPermission } = require('../middleware/auth');
const AuditLogger = require('../services/auditLogger');
const access = require('../services/leoUserAccess');

const router = express.Router();

const PROTECTED_ECO_ROLES = ['super_admin', 'business_owner'];

router.get('/me', authenticate, (req, res) => {
  res.json({ level: req.leoAccessLevel || null });
});

router.get('/', authenticate, hasPermission('user.edit'), async (req, res) => {
  const companyId = req.user.companyId;
  try {
    const { data: members, error } = await supabase
      .from('user_company_access')
      .select('user_id, role, users:user_id (id, full_name, email, is_active, is_super_admin)')
      .eq('company_id', companyId)
      .eq('is_active', true);
    if (error) throw new Error(error.message);

    const { data: rows, error: aErr } = await supabase
      .from('accounting_user_access')
      .select('user_id, access_level, updated_at')
      .eq('company_id', companyId);
    if (aErr) throw new Error(aErr.message);
    const byUser = new Map((rows || []).map(r => [r.user_id, r]));

    const users = (members || [])
      .filter(m => m.users && m.users.is_active !== false)
      .map(m => ({
        userId: m.user_id,
        fullName: m.users.full_name,
        email: m.users.email,
        ecoRole: m.role,
        level: byUser.get(m.user_id)?.access_level || null,
        canRestrict: !m.users.is_super_admin && !PROTECTED_ECO_ROLES.includes(m.role)
          && String(m.user_id) !== String(req.user.id),
      }))
      .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

    res.json({ users, levels: access.VALID_LEVELS });
  } catch (err) {
    console.error('GET /user-access error:', err.message);
    res.status(500).json({ error: 'Could not load Leo user access' });
  }
});

router.put('/:userId', authenticate, hasPermission('user.edit'), async (req, res) => {
  const companyId = req.user.companyId;
  const userId = parseInt(req.params.userId, 10);
  const level = req.body ? req.body.level : undefined;
  if (!userId) return res.status(400).json({ error: 'Invalid user' });
  if (level !== null && !access.VALID_LEVELS.includes(level)) {
    return res.status(400).json({ error: 'Unknown Leo access level' });
  }
  if (String(userId) === String(req.user.id)) {
    return res.status(400).json({ error: 'You cannot change your own Leo access.' });
  }
  try {
    const { data: member, error: mErr } = await supabase
      .from('user_company_access')
      .select('user_id, role, users:user_id (is_super_admin, full_name)')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .eq('is_active', true)
      .maybeSingle();
    if (mErr) throw new Error(mErr.message);
    if (!member) return res.status(404).json({ error: 'This user is not a member of this company.' });
    if (level && (member.users?.is_super_admin || PROTECTED_ECO_ROLES.includes(member.role))) {
      return res.status(400).json({ error: 'Super users and the business owner always keep full Leo access.' });
    }

    const { data: before } = await supabase
      .from('accounting_user_access')
      .select('access_level')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .maybeSingle();

    if (level) {
      const { error } = await supabase
        .from('accounting_user_access')
        .upsert({
          company_id: companyId,
          user_id: userId,
          access_level: level,
          set_by_user_id: req.user.id,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'company_id,user_id' });
      if (error) throw new Error(error.message);
    } else {
      const { error } = await supabase
        .from('accounting_user_access')
        .delete()
        .eq('company_id', companyId)
        .eq('user_id', userId);
      if (error) throw new Error(error.message);
    }
    access.invalidate(companyId, userId);

    await AuditLogger.logUserAction(req, 'UPDATE', 'LEO_USER_ACCESS', userId,
      { level: before ? before.access_level : null }, { level: level || null });

    res.json({ userId, level: level || null });
  } catch (err) {
    console.error('PUT /user-access error:', err.message);
    res.status(500).json({ error: 'Could not save Leo user access' });
  }
});

module.exports = router;
