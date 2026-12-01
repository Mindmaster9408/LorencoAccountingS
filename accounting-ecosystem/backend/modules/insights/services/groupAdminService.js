'use strict';

/**
 * ============================================================================
 * Insights Phase 4 — saved groups: members, ownership, manual eliminations
 * ============================================================================
 * Writes go to migration 199's tables in ONE transaction each, with a row in
 * insights_group_changes (append-only). Access rules live in groupAccess.js;
 * the routes check them before calling this file.
 * ============================================================================
 */

const db = require('../../accounting/config/database');
const { supabase } = require('../../../config/database');
const access = require('./groupAccess');

class GroupError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const MAX_MEMBERS = 25;
const userName = u => String((u && (u.fullName || u.username || u.email)) || 'User').slice(0, 200);
const pad = n => String(n).padStart(2, '0');

function cleanName(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t || t.length > 120) throw new GroupError(400, 'The group name must be 1–120 characters');
  return t;
}

/** Pure: validates [{companyId, ownershipPct}] + parent. Returns a clean list with the parent at 100%. */
function validateMembers(members, parentCompanyId) {
  if (!Array.isArray(members)) throw new GroupError(400, 'members must be a list');
  const parent = Number(parentCompanyId);
  if (!Number.isInteger(parent) || parent <= 0) throw new GroupError(400, 'Choose the parent company');
  const seen = new Set();
  const out = [];
  for (const m of members) {
    const id = Number(m && m.companyId);
    if (!Number.isInteger(id) || id <= 0) throw new GroupError(400, 'Invalid company in members');
    if (seen.has(id)) throw new GroupError(400, 'A company appears twice in the group');
    seen.add(id);
    let pct = id === parent ? 100 : Number(m.ownershipPct);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) throw new GroupError(400, 'Ownership must be more than 0% and at most 100%');
    pct = Math.round(pct * 10000) / 10000;
    out.push({ companyId: id, ownershipPct: pct });
  }
  if (!seen.has(parent)) out.unshift({ companyId: parent, ownershipPct: 100 });
  if (out.length < 2) throw new GroupError(400, 'A group needs the parent and at least one other company');
  if (out.length > MAX_MEMBERS) throw new GroupError(400, `A group may have at most ${MAX_MEMBERS} companies`);
  return out;
}

async function log(client, groupId, event, user, { companyId = null, detail = null } = {}) {
  await client.query(
    `INSERT INTO insights_group_changes (group_id, event, company_id, detail, user_id, user_name) VALUES ($1, $2, $3, $4, $5, $6)`,
    [groupId, event, companyId, detail ? String(detail).slice(0, 1000) : null, user?.userId || null, userName(user)]);
}

async function inTx(fn) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Reads ───────────────────────────────────────────────────────────────────

async function groupMembers(groupIds) {
  if (!groupIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT m.group_id, m.company_id, m.ownership_pct, COALESCE(c.trading_name, c.company_name) AS name
       FROM insights_group_members m JOIN companies c ON c.id = m.company_id WHERE m.group_id = ANY($1::int[])`, [groupIds]);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.group_id)) out.set(r.group_id, []);
    out.get(r.group_id).push({ companyId: r.company_id, name: r.name || `Company ${r.company_id}`, ownershipPct: Number(r.ownership_pct) });
  }
  return out;
}

/** Groups this user may see, with canManage per group. */
async function listGroupsFor(user, { includeInactive = false } = {}) {
  const { rows: groups } = await db.query(
    `SELECT id, name, parent_company_id, notes, is_active, updated_at FROM insights_groups ${includeInactive ? '' : 'WHERE is_active'} ORDER BY name, id`);
  if (!groups.length) return [];
  const members = await groupMembers(groups.map(g => g.id));
  const allIds = [...new Set([...members.values()].flat().map(m => m.companyId))];
  const acc = await access.accessFor(user, allIds);
  const { canViewWith, canManageWith } = access._internal;
  const out = [];
  for (const g of groups) {
    const ms = members.get(g.id) || [];
    const view = !!user?.isSuperAdmin || (ms.length > 0 && ms.every(m => { const a = acc.get(m.companyId); return a && a.ok && canViewWith(a.role); }));
    if (!view) continue;
    const manage = !!user?.isSuperAdmin || ms.every(m => { const a = acc.get(m.companyId); return a && a.ok && canManageWith(a.role, a.viaPractice); });
    if (!g.is_active && !manage) continue;
    out.push({ ...g, members: ms.map(m => ({ ...m, isParent: m.companyId === g.parent_company_id }))
      .sort((a, b) => (b.isParent - a.isParent) || a.name.localeCompare(b.name)), canManage: manage });
  }
  return out;
}

async function getGroupRow(groupId) {
  const { rows: [g] } = await db.query('SELECT id, name, parent_company_id, notes, is_active FROM insights_groups WHERE id = $1', [groupId]);
  if (!g) throw new GroupError(404, 'Group not found');
  const members = (await groupMembers([groupId])).get(groupId) || [];
  return { ...g, members };
}

// ─── Groups ──────────────────────────────────────────────────────────────────

async function createGroup(user, body = {}) {
  const name = cleanName(body.name);
  const members = validateMembers(body.members || [], body.parentCompanyId);
  const notes = body.notes == null ? null : String(body.notes).slice(0, 2000) || null;
  const ids = members.map(m => m.companyId);
  if (!(await access.canManageGroup(user, ids))) {
    throw new GroupError(403, 'You can only group companies in which you build report packs (accountant / practice) and where Insights is switched on.');
  }
  const parent = Number(body.parentCompanyId);
  return inTx(async client => {
    const { rows: [g] } = await client.query(
      `INSERT INTO insights_groups (name, parent_company_id, notes, created_by_user_id, updated_by_user_id) VALUES ($1, $2, $3, $4, $4) RETURNING id`,
      [name, parent, notes, user?.userId || null]);
    for (const m of members) {
      await client.query('INSERT INTO insights_group_members (group_id, company_id, ownership_pct) VALUES ($1, $2, $3)', [g.id, m.companyId, m.ownershipPct]);
    }
    await log(client, g.id, 'created', user, { companyId: parent, detail: `${members.length} companies: ` + members.map(m => `${m.companyId} (${m.ownershipPct}%)`).join(', ') });
    return { id: g.id };
  });
}

/** Rename / notes / members (the parent cannot change — create a new group for that). */
async function updateGroup(user, groupId, body = {}) {
  const g = await getGroupRow(groupId);
  const name = body.name === undefined ? g.name : cleanName(body.name);
  const notes = body.notes === undefined ? g.notes : (body.notes == null ? null : String(body.notes).slice(0, 2000) || null);
  if (body.parentCompanyId != null && Number(body.parentCompanyId) !== g.parent_company_id) {
    throw new GroupError(400, 'The parent company of a group cannot change. Create a new group instead.');
  }
  const members = body.members === undefined ? g.members.map(m => ({ companyId: m.companyId, ownershipPct: m.ownershipPct }))
    : validateMembers(body.members, g.parent_company_id);
  const allIds = [...new Set([...g.members.map(m => m.companyId), ...members.map(m => m.companyId)])];
  if (!(await access.canManageGroup(user, allIds))) throw new GroupError(403, 'You may not manage every company in this group.');

  return inTx(async client => {
    let changed = 0;
    if (name !== g.name) { await log(client, groupId, 'renamed', user, { detail: `from "${g.name}" to "${name}"` }); changed++; }
    const old = new Map(g.members.map(m => [m.companyId, m.ownershipPct]));
    const next = new Map(members.map(m => [m.companyId, m.ownershipPct]));
    for (const [cid, pct] of next) {
      if (!old.has(cid)) {
        await client.query('INSERT INTO insights_group_members (group_id, company_id, ownership_pct) VALUES ($1, $2, $3)', [groupId, cid, pct]);
        await log(client, groupId, 'member_added', user, { companyId: cid, detail: `${pct}%` }); changed++;
      } else if (old.get(cid) !== pct) {
        await client.query('UPDATE insights_group_members SET ownership_pct = $3, updated_at = NOW() WHERE group_id = $1 AND company_id = $2', [groupId, cid, pct]);
        await log(client, groupId, 'ownership', user, { companyId: cid, detail: `${old.get(cid)}% → ${pct}%` }); changed++;
      }
    }
    for (const [cid, pct] of old) {
      if (next.has(cid)) continue;
      await client.query('DELETE FROM insights_group_members WHERE group_id = $1 AND company_id = $2', [groupId, cid]);
      await log(client, groupId, 'member_removed', user, { companyId: cid, detail: `was ${pct}%` }); changed++;
    }
    if (changed || notes !== g.notes) {
      await client.query('UPDATE insights_groups SET name = $2, notes = $3, updated_by_user_id = $4, updated_at = NOW() WHERE id = $1', [groupId, name, notes, user?.userId || null]);
    }
    return { changed };
  });
}

async function setActive(user, groupId, active) {
  const g = await getGroupRow(groupId);
  if (g.is_active === active) return { changed: 0 };
  return inTx(async client => {
    await client.query('UPDATE insights_groups SET is_active = $2, updated_by_user_id = $3, updated_at = NOW() WHERE id = $1', [groupId, active, user?.userId || null]);
    await log(client, groupId, active ? 'reactivated' : 'deactivated', user);
    return { changed: 1 };
  });
}

// ─── Manual eliminations ─────────────────────────────────────────────────────

/** Pure: validates an elimination body. Lines still need their accounts checked (validateLines). */
function validateElimination(body, memberIds) {
  const b = body || {};
  const kind = b.kind;
  if (!['pl', 'bs'].includes(kind)) throw new GroupError(400, 'kind must be pl (profit & loss) or bs (balance sheet)');
  const description = String(b.description || '').trim();
  if (!description || description.length > 300) throw new GroupError(400, 'Describe the elimination (1–300 characters)');
  const month = String(b.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new GroupError(400, 'month must be YYYY-MM');
  let toMonth = b.toMonth == null || b.toMonth === '' ? null : String(b.toMonth);
  if (kind === 'pl' && toMonth) throw new GroupError(400, 'A P&L elimination applies to one month only');
  if (toMonth && (!/^\d{4}-\d{2}$/.test(toMonth) || toMonth < month)) throw new GroupError(400, 'toMonth must be YYYY-MM, on or after month');
  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (lines.length < 2 || lines.length > 50) throw new GroupError(400, 'An elimination needs 2–50 lines');
  let debit = 0, credit = 0;
  const clean = lines.map(l => {
    const companyId = Number(l && l.companyId), accountId = Number(l && l.accountId);
    if (!memberIds.includes(companyId)) throw new GroupError(400, 'Every line must use a company in the group');
    if (!Number.isInteger(accountId) || accountId <= 0) throw new GroupError(400, 'Every line needs an account');
    const d = Math.round((Number(l.debit) || 0) * 100) / 100, c = Math.round((Number(l.credit) || 0) * 100) / 100;
    if (d < 0 || c < 0 || (d > 0) === (c > 0)) throw new GroupError(400, 'Each line has either a debit or a credit amount');
    if (d >= 1e13 || c >= 1e13) throw new GroupError(400, 'Amount too large');
    debit += d; credit += c;
    const desc = l.description == null ? null : String(l.description).trim().slice(0, 300) || null;
    return { companyId, accountId, debit: d, credit: c, description: desc };
  });
  if (Math.round(debit * 100) !== Math.round(credit * 100)) throw new GroupError(400, `The elimination does not balance: debits ${debit.toFixed(2)}, credits ${credit.toFixed(2)}`);
  return { kind, description, dateFrom: `${month}-01`, dateTo: toMonth ? `${toMonth}-01` : null, lines: clean };
}

async function createElimination(user, groupId, body) {
  const g = await getGroupRow(groupId);
  const e = validateElimination(body, g.members.map(m => m.companyId));
  // accounts must belong to the line's company and be of the right kind (the DB checks again)
  const { data: accts, error } = await supabase.from('accounts').select('id, company_id, type').in('id', [...new Set(e.lines.map(l => l.accountId))]);
  if (error) throw error;
  const byId = new Map((accts || []).map(a => [a.id, a]));
  for (const l of e.lines) {
    const a = byId.get(l.accountId);
    if (!a || a.company_id !== l.companyId) throw new GroupError(400, 'An account does not belong to the company on its line');
    const ok = e.kind === 'pl' ? ['income', 'expense'].includes(a.type) : ['asset', 'liability', 'equity'].includes(a.type);
    if (!ok) throw new GroupError(400, e.kind === 'pl' ? 'A P&L elimination uses income and expense accounts only' : 'A balance-sheet elimination uses asset, liability and equity accounts only');
  }
  return inTx(async client => {
    const { rows: [h] } = await client.query(
      `INSERT INTO insights_group_eliminations (group_id, kind, description, date_from, date_to, created_by_user_id, created_by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [groupId, e.kind, e.description, e.dateFrom, e.dateTo, user?.userId || null, userName(user)]);
    for (const l of e.lines) {
      await client.query(
        `INSERT INTO insights_group_elimination_lines (elimination_id, company_id, account_id, debit, credit, description) VALUES ($1, $2, $3, $4, $5, $6)`,
        [h.id, l.companyId, l.accountId, l.debit, l.credit, l.description]);
    }
    const total = e.lines.reduce((s, l) => s + l.debit, 0);
    await log(client, groupId, 'elimination_added', user, { detail: `#${h.id} ${e.kind.toUpperCase()} ${e.dateFrom.slice(0, 7)}${e.dateTo ? '–' + e.dateTo.slice(0, 7) : ''}: ${e.description} (${total.toFixed(2)})` });
    return { id: h.id };
  });
}

async function cancelElimination(user, groupId, elimId, reason) {
  const why = String(reason || '').trim();
  if (!why || why.length > 1000) throw new GroupError(400, 'Give a reason for cancelling (1–1000 characters)');
  return inTx(async client => {
    const { rows: [e] } = await client.query('SELECT id, status, description FROM insights_group_eliminations WHERE id = $1 AND group_id = $2 FOR UPDATE', [elimId, groupId]);
    if (!e) throw new GroupError(404, 'Elimination not found');
    if (e.status !== 'active') throw new GroupError(409, 'This elimination is already cancelled');
    await client.query(
      `UPDATE insights_group_eliminations SET status = 'cancelled', cancelled_at = NOW(), cancelled_by_user_id = $2, cancel_reason = $3 WHERE id = $1`,
      [elimId, user?.userId || null, why]);
    await log(client, groupId, 'elimination_cancelled', user, { detail: `#${elimId} ${e.description}: ${why}` });
    return { cancelled: true };
  });
}

async function listEliminations(groupId) {
  const { rows: heads } = await db.query(
    `SELECT id, kind, description, to_char(date_from, 'YYYY-MM') AS month, to_char(date_to, 'YYYY-MM') AS to_month, status,
            cancel_reason, cancelled_at, created_by_name, created_at
       FROM insights_group_eliminations WHERE group_id = $1 ORDER BY id DESC LIMIT 500`, [groupId]);
  if (!heads.length) return [];
  const { rows: lines } = await db.query(
    `SELECT l.elimination_id, l.company_id, COALESCE(c.trading_name, c.company_name) AS company_name, l.account_id, a.code, a.name AS account_name,
            l.debit, l.credit, l.description
       FROM insights_group_elimination_lines l JOIN accounts a ON a.id = l.account_id JOIN companies c ON c.id = l.company_id
      WHERE l.elimination_id = ANY($1::int[]) ORDER BY l.id`, [heads.map(h => h.id)]);
  return heads.map(h => ({ ...h, lines: lines.filter(l => l.elimination_id === h.id).map(l => ({ ...l, debit: Number(l.debit), credit: Number(l.credit) })) }));
}

async function memberAccounts(groupId, companyId, kind) {
  const g = await getGroupRow(groupId);
  if (!g.members.some(m => m.companyId === Number(companyId))) throw new GroupError(400, 'That company is not in the group');
  const types = kind === 'bs' ? ['asset', 'liability', 'equity'] : ['income', 'expense'];
  const { data, error } = await supabase.from('accounts').select('id, code, name, type, is_postable')
    .eq('company_id', companyId).eq('is_active', true).in('type', types);
  if (error) throw error;
  return (data || []).filter(a => a.is_postable !== false)
    .sort((a, b) => String(a.code).localeCompare(String(b.code), 'en', { numeric: true }))
    .map(a => ({ id: a.id, code: a.code, name: a.name, type: a.type }));
}

async function listChanges(groupId) {
  const { rows } = await db.query(
    `SELECT ch.id, ch.event, ch.company_id, COALESCE(c.trading_name, c.company_name) AS company_name, ch.detail, ch.user_name, ch.created_at
       FROM insights_group_changes ch LEFT JOIN companies c ON c.id = ch.company_id
      WHERE ch.group_id = $1 ORDER BY ch.id DESC LIMIT 300`, [groupId]);
  return rows;
}

module.exports = {
  GroupError, listGroupsFor, getGroupRow, createGroup, updateGroup, setActive,
  createElimination, cancelElimination, listEliminations, memberAccounts, listChanges,
  _internal: { validateMembers, validateElimination, pad },
};
