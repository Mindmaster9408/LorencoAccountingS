'use strict';

/**
 * ============================================================================
 * Insights Phase 4 — who may see / manage a saved group
 * ============================================================================
 * A user's role in each member company is resolved exactly like opening that
 * company: a DIRECT membership (user_company_access), else access THROUGH A
 * PRACTICE (shared/services/clientAccess.js — owner sees all clients, staff
 * only invited clients). The company must also pass the same Insights gates
 * as the single-company app (modules_enabled, user_app_access, apps_access).
 * Super admins see and manage everything (Rule F1).
 *
 *   view   = every member: access + Insights gates + a role that may see the
 *            General Ledger (owner_viewer reads like a business owner)
 *   manage = every member: access + Insights gates + a pack-building role
 *            (INSIGHTS_PACKS.MANAGE) or business_owner reached via a practice
 *            (same rule as building report packs)
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { hasPermission } = require('../../../config/permissions');
const { resolveClientAccess, listReachableClients } = require('../../../shared/services/clientAccess');
const { readRole } = require('./packAccess');

/** Pure: may this access open Insights in that company? (mirrors middleware/module-check.js) */
function passesGates(company, appRows, appsAccess) {
  if (!company || !company.is_active) return false;
  if (!Array.isArray(company.modules_enabled) || !company.modules_enabled.includes('insights')) return false;
  if (appRows && appRows.length && !appRows.includes('insights')) return false;
  if (Array.isArray(appsAccess) && !appsAccess.includes('insights')) return false;
  return true;
}

function canViewWith(role) { return hasPermission(readRole(role), 'GL_REPORTS', 'VIEW'); }
function canManageWith(role, viaPractice) {
  return hasPermission(role, 'INSIGHTS_PACKS', 'MANAGE') || (role === 'business_owner' && !!viaPractice);
}

/**
 * Resolves the user's access to each company.
 * @returns {Map<number, {ok, role, viaPractice, reason}>}
 */
async function accessFor(user, companyIds) {
  const ids = [...new Set(companyIds.map(Number))];
  const out = new Map();
  if (!ids.length) return out;
  const { data: companies, error } = await supabase.from('companies')
    .select('id, company_name, trading_name, is_active, modules_enabled').in('id', ids);
  if (error) throw error;
  const byId = new Map((companies || []).map(c => [c.id, c]));

  if (user?.isSuperAdmin) {
    for (const id of ids) {
      const c = byId.get(id);
      out.set(id, c && c.is_active ? { ok: true, role: 'super_admin', viaPractice: false, company: c } : { ok: false, reason: 'inactive' });
    }
    return out;
  }
  const userId = user?.userId;
  const [{ data: memberships, error: mErr }, { data: appRows, error: aErr }] = await Promise.all([
    supabase.from('user_company_access').select('company_id, role, apps_access').eq('user_id', userId).eq('is_active', true).in('company_id', ids),
    supabase.from('user_app_access').select('company_id, app_key').eq('user_id', userId).in('company_id', ids),
  ]);
  if (mErr) throw mErr;
  if (aErr) throw aErr;
  const direct = new Map((memberships || []).map(m => [m.company_id, m]));
  const appsBy = new Map();
  for (const r of appRows || []) { if (!appsBy.has(r.company_id)) appsBy.set(r.company_id, []); appsBy.get(r.company_id).push(r.app_key); }

  for (const id of ids) {
    const c = byId.get(id);
    if (!c || !c.is_active) { out.set(id, { ok: false, reason: 'inactive' }); continue; }
    let role = null, apps = null, viaPractice = false;
    if (direct.has(id)) { role = direct.get(id).role; apps = direct.get(id).apps_access; }
    else {
      const via = await resolveClientAccess(supabase, { userId, clientCompanyId: id, targetApp: 'insights' });
      if (!via.ok) { out.set(id, { ok: false, reason: via.reason || 'no_access' }); continue; }
      role = via.role; apps = via.apps_access; viaPractice = true;
    }
    if (!passesGates(c, appsBy.get(id), apps)) { out.set(id, { ok: false, reason: 'insights_not_enabled', company: c }); continue; }
    out.set(id, { ok: true, role, viaPractice, company: c });
  }
  return out;
}

async function canViewGroup(user, memberIds) {
  if (user?.isSuperAdmin) return true;
  if (!memberIds.length) return false;
  const acc = await accessFor(user, memberIds);
  return memberIds.every(id => { const a = acc.get(Number(id)); return a && a.ok && canViewWith(a.role); });
}

async function canManageGroup(user, memberIds) {
  if (user?.isSuperAdmin) return true;
  if (!memberIds.length) return false;
  const acc = await accessFor(user, memberIds);
  return memberIds.every(id => { const a = acc.get(Number(id)); return a && a.ok && canManageWith(a.role, a.viaPractice); });
}

/** Companies this user may put into a group (manage rule), direct + through practices. */
async function manageCandidates(user) {
  let ids;
  if (user?.isSuperAdmin) {
    const { data, error } = await supabase.from('companies').select('id').eq('is_active', true);
    if (error) throw error;
    ids = (data || []).map(c => c.id);
  } else {
    const { data: m, error } = await supabase.from('user_company_access').select('company_id').eq('user_id', user?.userId).eq('is_active', true);
    if (error) throw error;
    const reach = await listReachableClients(supabase, user?.userId);
    ids = [...new Set([...(m || []).map(x => x.company_id), ...reach.map(r => r.client_company_id)])];
  }
  const acc = await accessFor(user, ids);
  const out = [];
  for (const [id, a] of acc) {
    if (!a.ok || !canManageWith(a.role, a.viaPractice)) continue;
    out.push({ companyId: id, name: a.company.trading_name || a.company.company_name || `Company ${id}` });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

module.exports = { accessFor, canViewGroup, canManageGroup, manageCandidates, _internal: { passesGates, canViewWith, canManageWith } };
