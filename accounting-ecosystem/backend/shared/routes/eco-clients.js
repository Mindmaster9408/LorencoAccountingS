/**
 * ============================================================================
 * Ecosystem Client Routes — Supabase
 * ============================================================================
 * CRUD for cross-app ecosystem clients (eco_clients table).
 * When a client is created with selected apps, this route automatically
 * syncs the client to the relevant app tables (customers, employees, etc.).
 * All routes are prefixed with /api/eco-clients and require authentication.
 * ============================================================================
 */

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { supabase } = require('../../config/database');
const { isStocktonManager } = require('../utils/ecoCompanies');
const { isOwnerRole } = require('../services/clientAccess');
const { auditFromReq } = require('../../middleware/audit');
const { MANAGEMENT_ROLES } = require('../../config/permissions');
const { normalizeLogin, loginOrFilter } = require('../utils/loginIdentity');

const router = express.Router();

// JWT can carry isSuperAdmin=false but role='super_admin' (when is_super_admin DB column
// is false/null but user_company_access.role = 'super_admin'). Accept both.
function isAdminUser(user) {
  return !!(user && (user.isSuperAdmin || user.role === 'super_admin'));
}

// ─── Tenant guards (2026-10-01) ─────────────────────────────────────────────
// An eco_client row is a TRUST link: select-company and sso-launch grant a
// practice's staff access to eco_clients.client_company_id. So who may create,
// edit or remove these rows is a security boundary, not just data hygiene.

// May the caller manage clients for practice `practiceId`? Requires an active
// management-role membership AT that practice (or super admin).
async function canManageClientsOf(req, practiceId) {
  if (isAdminUser(req.user)) return true;
  if (!practiceId) return false;
  if (String(practiceId) === String(req.companyId)) {
    return MANAGEMENT_ROLES.includes(req.user.role);
  }
  const { data: access } = await supabase
    .from('user_company_access')
    .select('role')
    .eq('user_id', req.user.userId)
    .eq('company_id', parseInt(practiceId))
    .eq('is_active', true)
    .maybeSingle();
  return !!(access && MANAGEMENT_ROLES.includes(access.role));
}

// Load an eco_client and confirm the caller is its managing practice (with a
// management role) or super admin. Returns { client } or { status, error }.
async function loadManagedClient(req, clientId) {
  const { data: client } = await supabase
    .from('eco_clients')
    .select('*')
    .eq('id', clientId)
    .maybeSingle();
  if (!client) return { status: 404, error: 'Client not found' };
  if (!(await canManageClientsOf(req, client.company_id))) {
    return { status: 403, error: 'Access denied — this client is not managed by your practice' };
  }
  return { client };
}

// ─── Storehouse Guard ───────────────────────────────────────────────────────
// Stockton (app key: 'inventory') may only be assigned to Lorenco's own clients: those managed
// by Lorenco Accounting Services or the super profile (by company ID — 2026-11-20, see
// shared/utils/ecoCompanies.js). Enforced backend-side regardless of UI.
async function isStocktonManagerCompany(companyId) {
  return isStocktonManager(companyId);
}

// ─── Cross-App Sync Helper ──────────────────────────────────────────────────

/**
 * Sync an eco_client to the selected app tables.
 * Uses client_company_id (the client's own isolated company) when available.
 * Returns { synced: [...], errors: [...] }
 */
async function syncToApps(ecoClient) {
  const synced = [];
  const errors = [];
  const apps = ecoClient.apps || [];

  // POS / Payroll (2026-11-11, Ruan): NO records are created here any more.
  // This used to insert the CLIENT ITSELF into its own company — as a POS
  // customer of its own till, and as an "employee" of its own payroll (named
  // after the company, no ID/tax number, inflating its employee count). A client
  // is the business; its employees and customers are added by the user in the
  // app. Enabling the app (companies.modules_enabled, step 4b of PUT /:id and
  // the create route) is all that is needed.
  if (apps.includes('pos')) {
    synced.push({ app: 'pos', note: 'App enabled — no records created' });
  }
  if (apps.includes('payroll')) {
    synced.push({ app: 'payroll', note: 'App enabled — no records created' });
  }

  // Accounting — uses same employees table, no separate client table
  if (apps.includes('accounting')) {
    synced.push({ app: 'accounting', note: 'Linked via ecosystem' });
  }

  // SEAN — AI module, no client table
  if (apps.includes('sean')) {
    synced.push({ app: 'sean', note: 'Linked via ecosystem' });
  }

  // Practice Management — activate companies.modules_enabled for the firm's own company.
  // Only allowed for accounting_practice companies; silently skipped otherwise.
  if (apps.includes('practice')) {
    try {
      const firmCompanyId = ecoClient.client_company_id || ecoClient.company_id;
      const { data: coData } = await supabase
        .from('companies')
        .select('modules_enabled, account_holder_type')
        .eq('id', firmCompanyId)
        .single();
      if (coData && coData.account_holder_type === 'accounting_practice') {
        const mods = coData.modules_enabled || [];
        if (!mods.includes('practice')) {
          await supabase
            .from('companies')
            .update({ modules_enabled: [...mods, 'practice'] })
            .eq('id', firmCompanyId);
        }
        synced.push({ app: 'practice', note: 'Practice module enabled in modules_enabled' });
      } else {
        synced.push({ app: 'practice', note: 'Skipped — company is not an accounting_practice' });
      }
    } catch (err) {
      console.error('[eco-clients] Practice sync to companies.modules_enabled failed:', err.message);
      errors.push({ app: 'practice', error: err.message });
    }
  }

  return { synced, errors };
}

/**
 * Push field-level updates to already-linked app records.
 * Called on PUT when name/email/phone/address/id_number changes.
 * Returns { updated: ['pos', 'payroll', ...], errors: [...] }
 */
async function syncUpdateToApps(ecoClient, changedFields) {
  const updated = [];
  const errors  = [];
  const apps = ecoClient.apps || [];

  const coreFields = ['name', 'email', 'phone', 'address', 'id_number'];
  const hasCoreChange = coreFields.some(f => changedFields.includes(f));
  if (!hasCoreChange) return { updated, errors };

  // POS → customers
  if (apps.includes('pos')) {
    try {
      const patch = {};
      if (changedFields.includes('name'))     patch.name = ecoClient.name;
      if (changedFields.includes('email'))    { patch.email = ecoClient.email || null; }
      if (changedFields.includes('phone'))    { patch.phone = ecoClient.phone || null; patch.contact_number = ecoClient.phone || null; }
      if (changedFields.includes('address'))  patch.address_line_1 = ecoClient.address || null;
      if (changedFields.includes('id_number')) patch.id_number = ecoClient.id_number || null;

      // Only the client's OWN company (old self-customer records). customers.eco_client_id
      // is also used by company-link records in OTHER companies — never overwrite those.
      const ownCompanyId = ecoClient.client_company_id || ecoClient.company_id;
      const { error } = await supabase
        .from('customers')
        .update(patch)
        .eq('eco_client_id', ecoClient.id)
        .eq('company_id', ownCompanyId);

      if (error) throw error;
      updated.push('POS');
    } catch (err) {
      console.error('syncUpdate → POS failed:', err.message);
      errors.push({ app: 'pos', error: err.message });
    }
  }

  // Payroll (2026-11-11): nothing to update — the client is no longer created as an
  // employee of its own payroll, and real employees never carry eco_client_id.

  return { updated, errors };
}

/**
 * GET /api/eco-clients
 * List all clients for user's companies (super_admin sees all).
 * Also returns clients shared with the user's company via eco_client_firm_access.
 * Shared clients are flagged with shared_access: true.
 */
router.get('/', async (req, res) => {
  try {
    const { company_id, app, search, client_type } = req.query;

    // Super admins can pass ?status=all to see inactive clients too (admin control panel)
    const showAll = req.query.status === 'all' && isAdminUser(req.user);

    // ── Resolve effective company filter ──────────────────────────────────────
    // For non-admins: if a company_id param is supplied, verify they actually
    // belong to that company — prevents enumeration of other firms' clients.
    //
    // BUG FIX: Super admins calling the admin-panel endpoint (?status=all) must
    // see ALL eco_clients across every managed practice.  Do NOT inherit the JWT
    // company as a default scope — that silently restricts the result set and hides
    // clients belonging to other account holders (e.g. Kobus Accountants).
    // Super admins can still scope explicitly with a ?company_id= query param.
    let effectiveCompanyId = (isAdminUser(req.user) && showAll)
      ? null
      : (req.companyId || null);
    let roleAtCompany = req.user.role;   // the user's role at effectiveCompanyId (for the invitation filter)

    if (company_id) {
      const requestedId = parseInt(company_id);
      if (isAdminUser(req.user)) {
        // Super admins can scope to any company
        effectiveCompanyId = requestedId;
      } else {
        // Regular users: verify they are a member of the requested company
        const { data: access } = await supabase
          .from('user_company_access')
          .select('id, role')
          .eq('user_id', req.user.userId)
          .eq('company_id', requestedId)
          .eq('is_active', true)
          .limit(1);

        if (!access || access.length === 0) {
          return res.status(403).json({ error: 'Access denied' });
        }
        effectiveCompanyId = requestedId;
        roleAtCompany = access[0].role;
      }
    }

    // ── 1. Fetch directly managed (owned) clients ──────────────────────────────
    let q = supabase
      .from('eco_clients')
      .select('*')
      .order('name');

    if (!showAll) {
      q = q.eq('is_active', true);
    }

    // Firmflow-only clients (Ruan 2026-11-26): a client added in Firmflow gets an identity record here
    // but no company of its own until it is activated on the ecosystem (Firmflow → "Activate on the
    // ecosystem"). The dashboard always creates the client's own company, so "no client_company_id" =
    // Firmflow-only. Those stay out of the ECO Hub lists unless explicitly asked for.
    if (String(req.query.include_firmflow_only || '') !== '1') {
      q = q.not('client_company_id', 'is', null);
    }

    if (!isAdminUser(req.user) || effectiveCompanyId) {
      if (isAdminUser(req.user) && effectiveCompanyId) {
        // Super admin scoped to a specific company
        q = q.eq('company_id', effectiveCompanyId);
      } else if (!isAdminUser(req.user)) {
        q = q.eq('company_id', effectiveCompanyId);
      }
      // Super admin with no company filter → returns all (no eq added) — used by admin panel only
    } else if (app && effectiveCompanyId) {
      // Defense-in-depth: when an app filter is provided (e.g. app=accounting),
      // always scope to the practice company even for super admins.
      // Prevents cross-practice data leaking into app-specific dropdowns.
      q = q.eq('company_id', effectiveCompanyId);
    }

    if (client_type) {
      q = q.eq('client_type', client_type);
    }

    // ── Parallel phase: run owned-clients query, firm-access lookup,
    //    and per-user access filter all at the same time ─────────────────────
    // (2026-11-26: also with ?company_id= — the invitation filter must never be skippable)
    const isNonAdminWithCompany = !isAdminUser(req.user) && req.user.userId && effectiveCompanyId;

    // Clients SHARED with the company in view (🏛 Firms on the managing company's card).
    // Keyed on effectiveCompanyId — already membership-checked above for ?company_id=.
    // 2026-12-10: this used to require "no ?company_id=", but the ECO Hub always sends
    // it, so a shared client never appeared anywhere. Super admins scoped to a company
    // see its shared clients too (the owned query alone does not include them).
    const firmAccessPromise = effectiveCompanyId
      ? supabase
          .from('eco_client_firm_access')
          .select('eco_client_id')
          .eq('firm_company_id', effectiveCompanyId)
          .eq('is_active', true)
      : Promise.resolve({ data: null });

    const userClientAccessPromise = isNonAdminWithCompany
      ? supabase
          .from('user_client_access')
          .select('eco_client_id')
          .eq('user_id', req.user.userId)
          .eq('company_id', effectiveCompanyId)
      : Promise.resolve({ data: null });

    const [
      { data: ownedClients, error },
      { data: firmAccessData },
      { data: userClientRows }
    ] = await Promise.all([q, firmAccessPromise, userClientAccessPromise]);

    if (error) {
      console.error('eco-clients list error:', error.message);
      return res.status(500).json({ error: 'Failed to fetch clients' });
    }

    let results = ownedClients || [];

    // ── 2. Fetch shared clients (via eco_client_firm_access) ───────────────────
    // Only when a company is in view (see firmAccessPromise above).
    if (firmAccessData && firmAccessData.length > 0) {
      const ownedIds = new Set(results.map(c => c.id));
      const newIds = firmAccessData
        .map(a => a.eco_client_id)
        .filter(id => !ownedIds.has(id));

      if (newIds.length > 0) {
        let sharedQ = supabase
          .from('eco_clients')
          .select('*')
          .in('id', newIds)
          .neq('company_id', effectiveCompanyId)  // defensive: never include own-firm clients via shared path
          .order('name');

        if (!showAll) sharedQ = sharedQ.eq('is_active', true);

        const { data: sharedClients } = await sharedQ;
        if (sharedClients) {
          // Mark shared clients so the UI can badge them differently
          results = [...results, ...sharedClients.map(c => ({ ...c, shared_access: true }))];
        }
      }
    }

    // ── 3. Per-user client access (data already fetched in parallel) ──
    // 2026-11-26 (Ruan): invitation model — the practice OWNER sees all its clients; everyone
    // else sees only the clients they were invited to (user_client_access). No invitations =
    // no clients (it used to mean "all"). The practice's own self row stays visible.
    // Same rule as select-company / sso-launch / the session check (shared/services/clientAccess.js).
    if (isNonAdminWithCompany && !isOwnerRole(roleAtCompany)) {
      const allowedIds = new Set((userClientRows || []).map(r => r.eco_client_id));
      results = results.filter(c => allowedIds.has(c.id) || Number(c.client_company_id) === Number(effectiveCompanyId));
    }

    let filtered = results;

    // Filter by app (apps is a jsonb array)
    if (app) {
      filtered = filtered.filter(c => Array.isArray(c.apps) && c.apps.includes(app));
    }

    // Search by name, email, or id_number
    if (search) {
      const s = search.toLowerCase();
      filtered = filtered.filter(c =>
        (c.name && c.name.toLowerCase().includes(s)) ||
        (c.email && c.email.toLowerCase().includes(s)) ||
        (c.id_number && c.id_number.includes(s))
      );
    }

    // Enrich each eco_client with the client company's account_holder_type so the
    // PCC can conditionally show the Practice Management toggle only for accounting practices.
    const clientCompanyIds = [...new Set(filtered.map(c => c.client_company_id).filter(Boolean))];
    if (clientCompanyIds.length > 0) {
      const { data: clientCos } = await supabase
        .from('companies')
        .select('id, account_holder_type')
        .in('id', clientCompanyIds);
      if (clientCos) {
        const typeMap = {};
        clientCos.forEach(co => { typeMap[co.id] = co.account_holder_type || null; });
        filtered = filtered.map(c => ({
          ...c,
          client_account_holder_type: c.client_company_id ? (typeMap[c.client_company_id] || null) : null
        }));
      }
    }

    // Open app requests / scheduled cancellations (migration 179) so client
    // cards can show "requested" and "ends on" badges. Never fails the list.
    const listedIds = filtered.map(c => c.id);
    if (listedIds.length > 0) {
      try {
        const { data: openReqs, error: reqErr } = await supabase
          .from('app_subscription_requests')
          .select('id, eco_client_id, app_key, kind, status, effective_date')
          .in('eco_client_id', listedIds)
          .in('status', ['pending', 'scheduled', 'applying']);
        if (!reqErr && openReqs) {
          const byClient = {};
          openReqs.forEach(r => { (byClient[r.eco_client_id] = byClient[r.eco_client_id] || []).push(r); });
          filtered = filtered.map(c => ({ ...c, open_app_requests: byClient[c.id] || [] }));
        }
      } catch (_) { /* table not migrated yet — cards simply show no badges */ }
    }

    res.json({ clients: filtered, total: filtered.length });
  } catch (err) {
    console.error('eco-clients GET / error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/eco-clients/payroll-billing-summary
 * Returns per-client active employee count for the super-admin billing panel.
 *
 * Billing rule: ALL active employees on the system for that client.
 *
 * Resolution order (handles both new and legacy employee records):
 *   1. eco_client_id on the employee record  (set for employees created after migration 005)
 *   2. company_id → client_company_id lookup (fallback for employees created before migration 005)
 *
 * Returns:
 *   by_client_id  — { [eco_client_id]: N }             (authoritative — always correct)
 *   summary       — { [company_id]: { active_employees: N } }  (legacy, kept for compat)
 */
router.get('/payroll-billing-summary', async (req, res) => {
  try {
    // Fetch employees AND eco_clients in parallel
    const [empsResult, clientsResult] = await Promise.all([
      supabase.from('employees').select('company_id, eco_client_id, is_active'),
      supabase.from('eco_clients').select('id, client_company_id')
    ]);
    if (empsResult.error) throw empsResult.error;
    if (clientsResult.error) throw clientsResult.error;

    // Build reverse map: client_company_id → eco_client.id
    // Used to resolve employees that have company_id but no eco_client_id
    // (i.e. employees created before migration 005 added eco_client_id)
    const companyToClientId = {};
    (clientsResult.data || []).forEach(c => {
      if (c.client_company_id) companyToClientId[c.client_company_id] = c.id;
    });

    const byClientId = {};  // { [eco_client_id]: count }  — authoritative
    const summary    = {};  // { [company_id]: { active_employees: N } }  — legacy fallback

    (empsResult.data || []).forEach(e => {
      if (!e.is_active) return;

      // Resolve to eco_client_id — use direct column first, then company mapping
      const clientId = e.eco_client_id || companyToClientId[e.company_id];
      if (clientId) {
        byClientId[clientId] = (byClientId[clientId] || 0) + 1;
      }

      // Legacy company_id index (retained for backward compatibility)
      if (e.company_id) {
        if (!summary[e.company_id]) summary[e.company_id] = { active_employees: 0 };
        summary[e.company_id].active_employees++;
      }
    });

    res.json({ summary, by_client_id: byClientId });
  } catch (err) {
    console.error('payroll-billing-summary error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/eco-clients/employee-counts
 * Returns { [client_company_id]: activeCount } for payroll invoicing
 */
router.get('/employee-counts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('employees')
      .select('company_id, is_active');

    if (error) {
      console.error('employee-counts error:', error.message);
      return res.status(500).json({ error: 'Failed to fetch employee counts' });
    }

    const counts = {};
    (data || []).forEach(e => {
      if (e.is_active) {
        counts[e.company_id] = (counts[e.company_id] || 0) + 1;
      }
    });

    res.json({ counts });
  } catch (err) {
    console.error('employee-counts error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/eco-clients/:id
 * Get a single client. Only accessible to users whose company manages this client
 * (or has shared access), or super admins.
 */
router.get('/:id', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);

    const { data: client, error } = await supabase
      .from('eco_clients')
      .select('*')
      .eq('id', clientId)
      .single();

    if (error || !client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Verify ownership: super admin, direct owner, or shared access
    if (!isAdminUser(req.user)) {
      const isOwner = client.company_id === req.companyId;

      let hasSharedAccess = false;
      if (!isOwner) {
        const { data: sharedRow } = await supabase
          .from('eco_client_firm_access')
          .select('id')
          .eq('eco_client_id', clientId)
          .eq('firm_company_id', req.companyId)
          .eq('is_active', true)
          .limit(1);
        hasSharedAccess = !!(sharedRow && sharedRow.length > 0);
      }

      if (!isOwner && !hasSharedAccess) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    // Fetch company name
    const { data: company } = await supabase
      .from('companies')
      .select('company_name, trading_name')
      .eq('id', client.company_id)
      .single();

    res.json({
      ...client,
      company_name: company ? (company.trading_name || company.company_name) : 'Unknown'
    });
  } catch (err) {
    console.error('eco-clients GET /:id error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/eco-clients/adopt-company
 * Super admin only — adopt an existing standalone registered company as an eco_client
 * under a parent practice/business owner, WITHOUT creating a new company data silo.
 * The existing company (company_id) becomes the client's data silo (client_company_id).
 *
 * Use case: a company that registered via signup as a standalone entity now needs to
 * appear as a managed client beneath a practice or business owner in the admin panel.
 *
 * Body: { company_id: <existing company ID>, parent_company_id: <managing practice ID> }
 *
 * Safety checks (all enforced before any write):
 *   - Super admin only
 *   - Both companies must be active
 *   - company_id must NOT already be a client_company_id of any eco_client
 *   - company_id must NOT be managing any active eco_clients of its own (would orphan them)
 *   - company_id must NOT equal parent_company_id
 *
 * Multi-tenant safety:
 *   - Only eco_clients.company_id (managing parent) is new; client_company_id is the
 *     existing company so all app data already in that company remains intact.
 *   - user_company_access rows for the adopted company are NOT changed — users who had
 *     direct access to that company still have it.
 */
router.post('/adopt-company', async (req, res) => {
  try {
    if (!req.user || !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Super admin access required' });
    }

    const companyId = parseInt(req.body.company_id);
    const parentId  = parseInt(req.body.parent_company_id);

    if (!companyId || !parentId || isNaN(companyId) || isNaN(parentId)) {
      return res.status(400).json({ error: 'company_id and parent_company_id are required' });
    }
    if (companyId === parentId) {
      return res.status(400).json({ error: 'Cannot adopt a company as its own client' });
    }

    // Verify target company exists and is active
    const { data: company } = await supabase
      .from('companies')
      .select('id, company_name, trading_name, is_active')
      .eq('id', companyId)
      .single();

    if (!company || !company.is_active) {
      return res.status(404).json({ error: 'Target company not found or inactive' });
    }

    // Verify parent company exists and is active
    const { data: parent } = await supabase
      .from('companies')
      .select('id, company_name, trading_name')
      .eq('id', parentId)
      .eq('is_active', true)
      .single();

    if (!parent) {
      return res.status(404).json({ error: 'Parent company not found or inactive' });
    }

    // Safety check 1: already a data silo for another eco_client?
    const { data: existingAsSilo } = await supabase
      .from('eco_clients')
      .select('id, name, company_id')
      .eq('client_company_id', companyId)
      .limit(1);

    if (existingAsSilo && existingAsSilo.length > 0) {
      const silo = existingAsSilo[0];
      // Look up which parent company manages this existing record so the error
      // message tells the operator exactly where to find the client in the UI.
      const { data: siloParent } = await supabase
        .from('companies')
        .select('company_name, trading_name')
        .eq('id', silo.company_id)
        .single();
      const parentDisplayName = siloParent
        ? (siloParent.trading_name || siloParent.company_name)
        : `company #${silo.company_id}`;
      return res.status(409).json({
        error: `This company is already linked as a managed client ("${silo.name}") under "${parentDisplayName}". It is visible in the admin panel under that account holder. To re-assign it, deactivate the existing client record first.`,
        existingClientId:        silo.id,
        existingParentCompanyId: silo.company_id,
        existingParentName:      parentDisplayName,
      });
    }

    // Safety check 2: this company manages other eco_clients — adopting it would orphan them
    const { data: managedClients } = await supabase
      .from('eco_clients')
      .select('id, name')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .limit(3);

    if (managedClients && managedClients.length > 0) {
      const names = managedClients.map(c => `"${c.name}"`).join(', ');
      return res.status(409).json({
        error: `Cannot adopt: this company currently manages ${managedClients.length} client(s) (${names}). Move those clients to another parent first, then adopt.`,
      });
    }

    // Create the eco_client record — existing company becomes the client_company_id data silo
    const clientName = company.trading_name || company.company_name;
    const { data: inserted, error: insertErr } = await supabase
      .from('eco_clients')
      .insert({
        company_id:        parentId,
        client_company_id: companyId,
        name:              clientName,
        client_type:       'business',
        apps:              [],
        is_active:         true,
      })
      .select()
      .single();

    if (insertErr) {
      console.error('[adopt-company] Insert error:', insertErr.message);
      return res.status(500).json({ error: 'Failed to create eco_client: ' + insertErr.message });
    }

    const parentName = parent.trading_name || parent.company_name;
    await auditFromReq(req, 'CREATE', 'eco_client', inserted.id, {
      action:             'adopt_existing_company',
      adoptedCompanyId:   companyId,
      adoptedCompanyName: clientName,
      parentCompanyId:    parentId,
      parentCompanyName:  parentName,
    });

    require('../services/ecoBilling').syncSoon();

    res.status(201).json({
      client:  inserted,
      message: `"${clientName}" adopted as a client under "${parentName}"`,
    });
  } catch (err) {
    console.error('eco-clients POST /adopt-company error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/eco-clients
 * Create a new ecosystem client and sync to selected apps
 */
router.post('/', async (req, res) => {
  try {
    const {
      name, email, phone, id_number, address, client_type, apps, company_id, client_company_id, notes,
      // Extra fields from PDF import — passed through to auto-created company record
      company_type, registration_date, directors,
      // import_source: 'manual' | 'pdf-import' — tracks how the client was created
      import_source,
      // force: true — bypass duplicate check (user confirmed after seeing warning)
      force,
    } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Client name is required' });
    }

    // ── Tenant guards ──────────────────────────────────────────────────────────
    // client_company_id links this client to an EXISTING company, which then
    // grants the managing practice access to it (select-company / sso-launch).
    // Accepting it from a non-admin let anyone attach — and so take over — any
    // company on the platform. Linking existing companies is a super admin
    // action (see POST /adopt-company); everyone else gets a fresh company.
    if (client_company_id && !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only a super admin can link an existing company to a client' });
    }
    // A client may only be created under a practice the caller manages.
    if (!(await canManageClientsOf(req, parseInt(company_id) || req.companyId))) {
      return res.status(403).json({ error: 'You can only add clients to a practice you manage' });
    }
    // Same rule as PUT /:id: Firmflow only for accounting practices — a freshly
    // created client company never is one, so it can't start with Firmflow.
    if (Array.isArray(apps) && apps.includes('practice') && !isAdminUser(req.user)) {
      return res.status(403).json({
        error: 'Firmflow can only be activated for accounting practices. Create the client first, set its type to "Accounting Practice", then activate Firmflow.'
      });
    }

    // ── Per-practice duplicate check (by id_number / registration number) ──────────────
    // Scoped to the managing practice (company_id) — the same client CAN legitimately
    // exist under different practices, but never twice under the same practice.
    // Skipped when force=true (user has already been warned and confirmed).
    if (!force && id_number) {
      const practiceId = parseInt(company_id) || req.companyId || null;
      let dupQ = supabase
        .from('eco_clients')
        .select('id, name, id_number, is_active')
        .eq('id_number', id_number)
        .limit(3);
      if (practiceId) dupQ = dupQ.eq('company_id', practiceId);

      const { data: existingByRegNum } = await dupQ;

      if (existingByRegNum && existingByRegNum.length > 0) {
        return res.status(409).json({
          error: practiceId
            ? 'A client with this registration/ID number already exists in your practice.'
            : 'A client with this registration/ID number already exists.',
          code:  'DUPLICATE_REG_NUMBER',
          duplicate: existingByRegNum,
          hint:  'If you want to create it anyway, resubmit with force: true in the request body.',
        });
      }
    }

    // ── Resolve managing company (The Infinite Legacy / logged-in company) ──
    let resolvedCompanyId = parseInt(company_id) || req.companyId || null;

    if (!resolvedCompanyId) {
      const isSuperAdmin = isAdminUser(req.user);
      if (isSuperAdmin) {
        const { data: allCos } = await supabase
          .from('companies').select('id').eq('is_active', true).order('id').limit(1);
        if (allCos && allCos.length > 0) resolvedCompanyId = allCos[0].id;
      } else {
        const { data: accessList } = await supabase
          .from('user_company_access').select('company_id')
          .eq('user_id', req.user.userId).eq('is_active', true)
          .order('is_primary', { ascending: false }).limit(1);
        if (accessList && accessList.length > 0) resolvedCompanyId = accessList[0].company_id;
      }
    }

    if (!resolvedCompanyId) {
      const { data: anyCo } = await supabase.from('companies').select('id').limit(1);
      if (anyCo && anyCo.length > 0) resolvedCompanyId = anyCo[0].id;
    }

    if (!resolvedCompanyId) {
      return res.status(400).json({ error: 'No company exists in the system yet. Please create a company first.' });
    }

    // ── Stockton restriction: inventory only for clients managed by Lorenco (see ecoCompanies.js) ──
    const requestedApps = Array.isArray(apps) ? apps : [];
    if (requestedApps.includes('inventory')) {
      const allowed = await isStocktonManagerCompany(resolvedCompanyId);
      if (!allowed) {
        return res.status(403).json({
          error: 'Stockton is only available for Lorenco\'s own clients (managed by Lorenco Accounting Services or the Lorenco Ecosystem profile).'
        });
      }
    }

    // ── App subscriptions (2026-11-11): only a super admin switches apps on ──
    // For anyone else the chosen apps become REQUESTS (Ruan/Anton are emailed
    // and approve them); the client starts with no apps and no modules.
    const callerIsAdmin = isAdminUser(req.user);
    const directApps    = callerIsAdmin ? requestedApps : [];
    const appsToRequest = callerIsAdmin ? [] : [...new Set(requestedApps)];

    // ── Resolve or auto-create the client's OWN company for data isolation ──
    let resolvedClientCompanyId = parseInt(client_company_id) || null;

    if (!resolvedClientCompanyId) {
      // Auto-create a dedicated company for this client
      const clientApps = directApps;

      // Build company insert — include registration details if provided (e.g. from PDF import)
      // The pos/payroll/accounting default when no app was ticked is the original
      // super-admin behaviour; a non-admin's client starts with nothing switched on.
      const companyInsert = {
        company_name:      name,
        trading_name:      name,
        is_active:         true,
        modules_enabled:   clientApps.length > 0 ? clientApps
                           : (callerIsAdmin ? ['pos', 'payroll', 'accounting'] : []),
        subscription_status: 'active',
      };
      if (id_number)          companyInsert.registration_number = id_number;
      if (company_type)       companyInsert.company_type        = company_type;
      if (registration_date)  companyInsert.registration_date   = registration_date;
      if (Array.isArray(directors) && directors.length > 0) companyInsert.directors = directors;
      if (address)            companyInsert.address             = address;

      const { data: newCo, error: coErr } = await supabase
        .from('companies')
        .insert(companyInsert)
        .select()
        .single();

      if (coErr) {
        console.error('[eco-clients] Failed to auto-create client company:', coErr.message);
        // Fall back to managing company — data won't be isolated but won't fail
        resolvedClientCompanyId = resolvedCompanyId;
      } else {
        resolvedClientCompanyId = newCo.id;
        console.log(`[eco-clients] Auto-created company "${name}" (id=${newCo.id}) for client`);
      }
    }

    const newClient = {
      company_id:        resolvedCompanyId,
      client_company_id: resolvedClientCompanyId,
      name,
      email:       email       || null,
      phone:       phone       || null,
      id_number:   id_number   || null,
      address:     address     || null,
      client_type: client_type || 'business',
      apps:        directApps,
      notes:       notes       || null,
      is_active:   true,
      // Random non-sequential client reference (CLT-XXXXXXXX). Unique index enforces global uniqueness.
      // Column exists after migration 092; gracefully ignored by Supabase if absent.
      client_code: 'CLT-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      // Track creation method (column exists after migration 010; gracefully ignored if absent)
      ...(import_source ? { import_source } : {}),
    };

    const { data: inserted, error } = await supabase
      .from('eco_clients')
      .insert(newClient)
      .select()
      .single();

    if (error) {
      console.error('eco-clients create error:', error.message);
      return res.status(500).json({ error: 'Failed to create client: ' + error.message });
    }

    // Sync to selected apps (POS → customers, Payroll → employees, etc.)
    const syncResult = await syncToApps(inserted);

    await auditFromReq(req, 'CREATE', 'eco_client', inserted.id, {
      module: 'ecosystem',
      metadata: { apps: inserted.apps, synced: syncResult.synced, syncErrors: syncResult.errors, requested_apps: appsToRequest }
    });

    // Apps a non-admin ticked → requests (never fails the create itself).
    let appRequests = [];
    if (appsToRequest.length > 0) {
      appRequests = await require('../services/appSubscriptions')
        .createAddRequestsForNewClient(req, inserted, appsToRequest);
    }

    // Keep the Leo customer in Lorenco's billing company in step (background).
    require('../services/ecoBilling').syncSoon();

    res.status(201).json({
      ...inserted,
      sync: syncResult,
      app_requests: appRequests,
    });
  } catch (err) {
    console.error('eco-clients POST / error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/eco-clients/:id
 * Update a client
 */
router.put('/:id', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);

    // Fetch current version for audit — and confirm the caller manages this client
    // (previously any logged-in user could edit any practice's client by id).
    const loaded = await loadManagedClient(req, clientId);
    if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });
    const old = loaded.client;

    // ── Linked company (migration 181): an access grant, not a client record ──
    // Its details and apps belong to the company itself; changing apps here
    // would also rewrite that company's own modules_enabled. Only switching the
    // link off/on (and Lorenco's hide flag) is allowed — new apps = new request.
    if (old.access_link) {
      const allowedKeys = isAdminUser(req.user) ? ['is_active', 'billing_excluded'] : ['is_active'];
      const other = Object.keys(req.body || {}).filter(k =>
        !allowedKeys.includes(k) && JSON.stringify(req.body[k]) !== JSON.stringify(old[k] === undefined ? null : old[k]));
      if (other.length) {
        return res.status(409).json({
          error: 'This is a linked company — its details and apps belong to the company itself. Send a new link request to ask for other apps.',
          code: 'LINKED_COMPANY_READ_ONLY',
        });
      }
    }

    // ── App subscriptions (2026-11-11): only Lorenco switches apps/addons on ──
    // A non-admin changing the app or addon list (or billing fields) is refused;
    // they go through /api/app-subscriptions (request → Ruan/Anton approve,
    // cancel → switched off on the client's next billing date).
    if (!isAdminUser(req.user)) {
      const block = nonAdminUpdateBlock(old, req.body);
      if (block) return res.status(403).json(block);
    }

    if (Array.isArray(req.body.apps)) {
      const invalid = await validateAppAdditions(old, req.body.apps);
      if (invalid) return res.status(invalid.status).json({ error: invalid.error });
    }

    const result = await applyEcoClientUpdate(req, old, req.body);
    if (result.error) return res.status(result.status).json({ error: result.error });

    // Keep the Leo customer in Lorenco's billing company in step (background).
    require('../services/ecoBilling').syncSoon();

    res.json({ ...result.updated, sync: result.syncResult });
  } catch (err) {
    console.error('eco-clients PUT /:id error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// Fields only a super admin may change. Billing markers are Lorenco's own
// bookkeeping of what was invoiced — a client must never be able to set them.
const ADMIN_ONLY_FIELDS = ['package_name', 'billing_day', 'billing_excluded',
                           'last_billed_employees', 'last_billed_period', 'last_billed_date'];

const sameSet = (a, b) => {
  const x = new Set(a || []), y = new Set(b || []);
  return x.size === y.size && [...x].every(v => y.has(v));
};

/**
 * Why a non-admin PUT must be refused, or null when it is fine. Sending the
 * SAME app/addon list back (forms that post every field) is allowed.
 */
function nonAdminUpdateBlock(old, body) {
  if (Array.isArray(body.apps) && !sameSet(old.apps, body.apps)) {
    return {
      error: 'Apps are switched on by request. Use "Manage apps" on the client card — ' +
             'Lorenco is notified and activates the app after approval.',
      code: 'APP_CHANGE_REQUIRES_REQUEST',
    };
  }
  if (Array.isArray(body.addons) && !sameSet(old.addons, body.addons)) {
    return { error: 'Add-ons can only be changed by Lorenco. Please contact us.', code: 'ADDON_CHANGE_REQUIRES_LORENCO' };
  }
  const touched = ADMIN_ONLY_FIELDS.find(f =>
    body[f] !== undefined && JSON.stringify(body[f]) !== JSON.stringify(old[f] === undefined ? null : old[f]));
  if (touched) {
    return { error: 'Billing details can only be changed by Lorenco.', code: 'ADMIN_ONLY_FIELD' };
  }
  return null;
}

/**
 * Business restrictions on which apps a client may have at all — applies to
 * super admins as well (Stockton only under The Infinite Legacy; Firmflow only
 * for accounting practices). Returns null or { status, error }.
 */
async function validateAppAdditions(old, newApps) {
  const oldApps = old.apps || [];

  // ── Stockton restriction: inventory only for clients managed by Lorenco (see ecoCompanies.js) ──
  const inventoryBeingAdded = newApps.includes('inventory') && !oldApps.includes('inventory');
  if (inventoryBeingAdded) {
    const allowed = await isStocktonManagerCompany(old.company_id);
    if (!allowed) {
      return { status: 403, error: 'Stockton is only available for Lorenco\'s own clients (managed by Lorenco Accounting Services or the Lorenco Ecosystem profile).' };
    }
  }

  // ── Practice restriction: Practice Management only for accounting_practice companies ──
  const practiceBeingAdded = newApps.includes('practice') && !oldApps.includes('practice');
  if (practiceBeingAdded && old.client_company_id) {
    const { data: firmCo } = await supabase
      .from('companies')
      .select('account_holder_type')
      .eq('id', old.client_company_id)
      .single();
    if (!firmCo || firmCo.account_holder_type !== 'accounting_practice') {
      return {
        status: 403,
        error: 'Firmflow can only be activated for accounting practices. ' +
               'Set this company\'s type to "Accounting Practice" first.'
      };
    }
  }
  return null;
}

/**
 * Apply an update to an eco_client and run every downstream sync (new app
 * records, modules_enabled, addon flags, company contact fields) + audit.
 * The ONE place this logic lives — used by PUT /:id and by the app
 * subscription approve/cancel flow (shared/services/appSubscriptions.js).
 * Caller is responsible for permission checks. `req` is only used for audit
 * (the scheduler passes a synthetic system req).
 * Returns { updated, syncResult } or { status, error }.
 */
async function applyEcoClientUpdate(req, old, body) {
    const clientId = old.id;
    const allowed = ['name', 'email', 'phone', 'id_number', 'address', 'client_type', 'apps', 'addons',
                     'package_name', 'notes', 'is_active', 'billing_day', 'billing_excluded',
                     'last_billed_employees', 'last_billed_period', 'last_billed_date'];
    const updates = { updated_at: new Date().toISOString() };
    const changedFields = [];
    allowed.forEach(key => {
      if (body[key] !== undefined) {
        updates[key] = body[key];
        if (JSON.stringify(old[key]) !== JSON.stringify(body[key])) {
          changedFields.push(key);
        }
      }
    });

    const { data: updated, error } = await supabase
      .from('eco_clients')
      .update(updates)
      .eq('id', clientId)
      .select()
      .single();

    if (error) {
      console.error('eco-clients update error:', error.message);
      return { status: 500, error: 'Failed to update client' };
    }

    // 1. Sync newly-added apps (create new records in POS/Payroll)
    let newRecordSync = { synced: [], errors: [] };
    const oldApps  = old.apps || [];
    const newApps  = updated.apps || [];
    const addedApps = newApps.filter(a => !oldApps.includes(a));
    if (addedApps.length > 0) {
      newRecordSync = await syncToApps({ ...updated, apps: addedApps });
    }

    // 2. Push field-level updates to already-linked app records
    const fieldSync = await syncUpdateToApps(updated, changedFields);

    // 2b. Name / email / phone → the client's own company record, so Leo,
    //     Paytime, Firmflow and invoices show the same (companyIdentitySync).
    await require('../services/companyIdentitySync').mirrorEcoClientToCompany(updated, changedFields);

    // 3. Sync Sean addon toggle → companies.modules_enabled for this client's company
    if (changedFields.includes('addons') && updated.client_company_id) {
      try {
        const newAddons = updated.addons || [];
        const oldAddons = old.addons || [];
        const seanAdded   = newAddons.includes('sean') && !oldAddons.includes('sean');
        const seanRemoved = !newAddons.includes('sean') && oldAddons.includes('sean');
        if (seanAdded || seanRemoved) {
          const { data: coData } = await supabase
            .from('companies')
            .select('modules_enabled')
            .eq('id', updated.client_company_id)
            .single();
          if (coData) {
            let mods = coData.modules_enabled || [];
            if (seanAdded   && !mods.includes('sean')) mods = [...mods, 'sean'];
            if (seanRemoved) mods = mods.filter(m => m !== 'sean');
            await supabase
              .from('companies')
              .update({ modules_enabled: mods })
              .eq('id', updated.client_company_id);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] Sean addon sync to companies failed:', syncErr.message);
      }
    }

    // 4. Sync Practice app toggle → companies.modules_enabled for the firm's company
    if (changedFields.includes('apps') && updated.client_company_id) {
      try {
        const practiceAdded   = newApps.includes('practice') && !oldApps.includes('practice');
        const practiceRemoved = !newApps.includes('practice') && oldApps.includes('practice');
        if (practiceAdded || practiceRemoved) {
          const { data: coData } = await supabase
            .from('companies')
            .select('modules_enabled, account_holder_type')
            .eq('id', updated.client_company_id)
            .single();
          if (coData) {
            let mods = coData.modules_enabled || [];
            if (practiceAdded && !mods.includes('practice')) mods = [...mods, 'practice'];
            if (practiceRemoved) mods = mods.filter(m => m !== 'practice');
            await supabase
              .from('companies')
              .update({ modules_enabled: mods })
              .eq('id', updated.client_company_id);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] Practice app sync to companies failed:', syncErr.message);
      }
    }

    // 4b. Sync core app toggles (pos/payroll/accounting/inventory) → the
    //     CLIENT'S OWN companies.modules_enabled — not just the eco_clients.apps
    //     list. Without this, checking a core app in the "+Add" modal never
    //     actually unlocked the tile on that client's own dashboard (it only
    //     created a stub customer/employee record via syncToApps) — found
    //     2026-10-28 while onboarding the first direct (non-practice) paying
    //     client, who correctly should see nothing until Ruan checks a box here.
    const CORE_APP_KEYS = ['pos', 'payroll', 'accounting', 'inventory'];
    if (changedFields.includes('apps') && updated.client_company_id) {
      try {
        const coreAdded   = CORE_APP_KEYS.filter(a => newApps.includes(a) && !oldApps.includes(a));
        const coreRemoved = CORE_APP_KEYS.filter(a => !newApps.includes(a) && oldApps.includes(a));
        if (coreAdded.length > 0 || coreRemoved.length > 0) {
          const { data: coData } = await supabase
            .from('companies')
            .select('modules_enabled')
            .eq('id', updated.client_company_id)
            .single();
          if (coData) {
            let mods = coData.modules_enabled || [];
            coreAdded.forEach(a => { if (!mods.includes(a)) mods = [...mods, a]; });
            mods = mods.filter(m => !coreRemoved.includes(m));
            await supabase
              .from('companies')
              .update({ modules_enabled: mods })
              .eq('id', updated.client_company_id);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] Core app sync to companies failed:', syncErr.message);
      }
    }

    // 5. Sync add-on toggles that live in companies.modules_enabled:
    //    serial_tracking (POS) and client_portal (Firmflow, 2026-12-04 migration 214)
    //    — see Control Panel APP_REGISTRY seanAddonKey.
    if (changedFields.includes('addons') && updated.client_company_id) {
      try {
        const newAddons = updated.addons || [];
        const oldAddons = old.addons || [];
        const MIRRORED = ['serial_tracking', 'client_portal'];
        const added   = MIRRORED.filter(k => newAddons.includes(k) && !oldAddons.includes(k));
        const removed = MIRRORED.filter(k => !newAddons.includes(k) && oldAddons.includes(k));
        if (added.length || removed.length) {
          const { data: coData } = await supabase
            .from('companies')
            .select('modules_enabled')
            .eq('id', updated.client_company_id)
            .single();
          if (coData) {
            let mods = coData.modules_enabled || [];
            for (const k of added) if (!mods.includes(k)) mods = [...mods, k];
            mods = mods.filter(m => !removed.includes(m));
            await supabase
              .from('companies')
              .update({ modules_enabled: mods })
              .eq('id', updated.client_company_id);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] Add-on sync (serial_tracking/client_portal) to companies failed:', syncErr.message);
      }
    }

    // 6. Sync Paytime Sean Chat addon toggle → companies.modules_enabled
    //    (Payroll add-on — see Control Panel APP_REGISTRY 'payroll' entry's second addon row)
    if (changedFields.includes('addons') && updated.client_company_id) {
      try {
        const newAddons = updated.addons || [];
        const oldAddons = old.addons || [];
        const chatAdded   = newAddons.includes('paytime_chat') && !oldAddons.includes('paytime_chat');
        const chatRemoved = !newAddons.includes('paytime_chat') && oldAddons.includes('paytime_chat');
        if (chatAdded || chatRemoved) {
          const { data: coData } = await supabase
            .from('companies')
            .select('modules_enabled')
            .eq('id', updated.client_company_id)
            .single();
          if (coData) {
            let mods = coData.modules_enabled || [];
            if (chatAdded   && !mods.includes('paytime_chat')) mods = [...mods, 'paytime_chat'];
            if (chatRemoved) mods = mods.filter(m => m !== 'paytime_chat');
            await supabase
              .from('companies')
              .update({ modules_enabled: mods })
              .eq('id', updated.client_company_id);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] Paytime Sean Chat addon sync to companies failed:', syncErr.message);
      }
    }

    // 5. Sync core contact fields → companies table (eco hub → accounting direction)
    // eco_clients.name ↔ companies.company_name
    // eco_clients.email ↔ companies.email
    // eco_clients.phone ↔ companies.phone
    // eco_clients.address ↔ companies.physical_address
    const coreContactChanged = changedFields.some(f => ['name', 'email', 'phone', 'address'].includes(f));
    if (coreContactChanged && updated.client_company_id) {
      try {
        const companyPatch = {};
        if (changedFields.includes('name'))    companyPatch.company_name    = updated.name    || null;
        if (changedFields.includes('email'))   companyPatch.email           = updated.email   || null;
        if (changedFields.includes('phone'))   companyPatch.phone           = updated.phone   || null;
        if (changedFields.includes('address')) companyPatch.physical_address = updated.address || null;
        if (Object.keys(companyPatch).length > 0) {
          const { error: compSyncErr } = await supabase
            .from('companies')
            .update(companyPatch)
            .eq('id', updated.client_company_id);
          if (compSyncErr) {
            console.warn('[eco-clients] companies sync warning:', compSyncErr.message);
          }
        }
      } catch (syncErr) {
        console.error('[eco-clients] companies sync failed:', syncErr.message);
      }
    }

    const syncResult = {
      synced:  newRecordSync.synced,
      updated: fieldSync.updated,
      errors:  [...newRecordSync.errors, ...fieldSync.errors],
    };

    await auditFromReq(req, 'UPDATE', 'eco_client', clientId, {
      module: 'ecosystem',
      metadata: { old_apps: old.apps, new_apps: updated.apps, changedFields, synced: syncResult.synced, updated: syncResult.updated }
    });

    return { updated, syncResult };
}

// ─── Firm Access Routes ──────────────────────────────────────────────────────

/**
 * GET /api/eco-clients/:id/firm-access
 * List all accounting firms that have been granted visibility of this client.
 * Includes firm company name for display.
 */
router.get('/:id/firm-access', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);

    // Verify the client exists
    const { data: client, error: clientErr } = await supabase
      .from('eco_clients')
      .select('id, name, company_id')
      .eq('id', clientId)
      .single();

    if (clientErr || !client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Only the managing firm (or super admin) may see which other firms have access.
    if (!isAdminUser(req.user) && String(client.company_id) !== String(req.companyId)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Fetch all active firm-access records for this client
    const { data: rows, error } = await supabase
      .from('eco_client_firm_access')
      .select('*')
      .eq('eco_client_id', clientId)
      .eq('is_active', true)
      .order('granted_at');

    if (error) {
      console.error('eco-clients firm-access GET error:', error.message);
      return res.status(500).json({ error: 'Failed to fetch firm access' });
    }

    // Enrich with firm company names
    const firmIds = (rows || []).map(r => r.firm_company_id);
    let firmMap = {};
    if (firmIds.length > 0) {
      const { data: firms } = await supabase
        .from('companies')
        .select('id, company_name, trading_name')
        .in('id', firmIds);
      if (firms) {
        firms.forEach(f => { firmMap[f.id] = f.trading_name || f.company_name; });
      }
    }

    const enriched = (rows || []).map(r => ({
      ...r,
      firm_name: firmMap[r.firm_company_id] || 'Unknown Firm'
    }));

    res.json({ client_id: clientId, firm_access: enriched });
  } catch (err) {
    console.error('eco-clients firm-access GET /:id error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/eco-clients/:id/firm-access
 * Grant an accounting firm visibility of this client.
 * Body: { firm_company_id }
 * Only the managing company or super admin can grant access.
 */
router.post('/:id/firm-access', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);
    const { firm_company_id } = req.body;

    if (!firm_company_id) {
      return res.status(400).json({ error: 'firm_company_id is required' });
    }

    // Verify client exists
    const { data: client, error: clientErr } = await supabase
      .from('eco_clients')
      .select('id, name, company_id')
      .eq('id', clientId)
      .single();

    if (clientErr || !client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Only the managing company or super admin can grant access
    if (!isAdminUser(req.user) && client.company_id !== req.companyId) {
      return res.status(403).json({ error: 'Only the managing firm can grant access' });
    }

    // Cannot grant access to the managing company itself (they already own it)
    if (parseInt(firm_company_id) === client.company_id) {
      return res.status(400).json({ error: 'Managing company already has full access' });
    }

    // Verify the target firm exists and is active
    const { data: firm, error: firmErr } = await supabase
      .from('companies')
      .select('id, company_name, trading_name')
      .eq('id', parseInt(firm_company_id))
      .eq('is_active', true)
      .single();

    if (firmErr || !firm) {
      return res.status(404).json({ error: 'Accounting firm not found or inactive' });
    }

    // Upsert — if a previous revoked record exists, reactivate it
    const { data: existing } = await supabase
      .from('eco_client_firm_access')
      .select('id, is_active')
      .eq('eco_client_id', clientId)
      .eq('firm_company_id', parseInt(firm_company_id))
      .maybeSingle();

    let result;
    if (existing) {
      if (existing.is_active) {
        return res.status(409).json({ error: `${firm.trading_name || firm.company_name} already has access` });
      }
      // Reactivate
      const { data: updated, error: updErr } = await supabase
        .from('eco_client_firm_access')
        .update({ is_active: true, granted_at: new Date().toISOString(), granted_by_company_id: req.companyId })
        .eq('id', existing.id)
        .select()
        .single();
      if (updErr) throw updErr;
      result = updated;
    } else {
      const { data: inserted, error: insErr } = await supabase
        .from('eco_client_firm_access')
        .insert({
          eco_client_id: clientId,
          firm_company_id: parseInt(firm_company_id),
          granted_by_company_id: req.companyId || null,
          is_active: true
        })
        .select()
        .single();
      if (insErr) throw insErr;
      result = inserted;
    }

    await auditFromReq(req, 'CREATE', 'eco_client_firm_access', clientId, {
      module: 'ecosystem',
      metadata: { firm_company_id, firm_name: firm.trading_name || firm.company_name }
    });

    res.status(201).json({
      ...result,
      firm_name: firm.trading_name || firm.company_name,
      message: `${firm.trading_name || firm.company_name} can now view "${client.name}"`
    });
  } catch (err) {
    console.error('eco-clients firm-access POST /:id error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/eco-clients/:id/firm-access/:firmId
 * Revoke a firm's access to this client (soft delete).
 * Only the managing company or super admin can revoke.
 */
router.delete('/:id/firm-access/:firmId', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);
    const firmId = parseInt(req.params.firmId);

    // Verify client exists
    const { data: client, error: clientErr } = await supabase
      .from('eco_clients')
      .select('id, name, company_id')
      .eq('id', clientId)
      .single();

    if (clientErr || !client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Only the managing company or super admin can revoke
    if (!isAdminUser(req.user) && client.company_id !== req.companyId) {
      return res.status(403).json({ error: 'Only the managing firm can revoke access' });
    }

    const { data: updated, error } = await supabase
      .from('eco_client_firm_access')
      .update({ is_active: false })
      .eq('eco_client_id', clientId)
      .eq('firm_company_id', firmId)
      .select()
      .single();

    if (error || !updated) {
      return res.status(404).json({ error: 'Firm access record not found' });
    }

    await auditFromReq(req, 'DELETE', 'eco_client_firm_access', clientId, {
      module: 'ecosystem',
      metadata: { firm_company_id: firmId }
    });

    res.json({ success: true, message: 'Firm access revoked' });
  } catch (err) {
    console.error('eco-clients firm-access DELETE /:id/:firmId error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PATCH /api/eco-clients/:id/parent
 * Super admin only — reassign a client to a different managing company (parent practice/owner).
 * Moves eco_clients.company_id to the new parent.
 * The client's data silo (client_company_id) is NOT changed — all app data is preserved.
 *
 * Body: { company_id: <new parent company id> }
 */
router.patch('/:id/parent', async (req, res) => {
  try {
    if (!req.user || !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Super admin access required' });
    }

    const clientId = parseInt(req.params.id);
    const newParentId = parseInt(req.body.company_id);

    if (!newParentId || isNaN(newParentId)) {
      return res.status(400).json({ error: 'company_id (new parent) is required' });
    }

    // Verify client exists
    const { data: client, error: clientErr } = await supabase
      .from('eco_clients')
      .select('id, name, company_id, client_company_id')
      .eq('id', clientId)
      .single();

    if (clientErr || !client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Verify new parent company exists and is active
    const { data: newParent, error: parentErr } = await supabase
      .from('companies')
      .select('id, company_name, trading_name')
      .eq('id', newParentId)
      .eq('is_active', true)
      .single();

    if (parentErr || !newParent) {
      return res.status(404).json({ error: 'Target parent company not found or inactive' });
    }

    // Prevent assigning a client to its own data silo company (would break isolation)
    if (client.client_company_id && newParentId === client.client_company_id) {
      return res.status(400).json({ error: 'Cannot assign a client to its own data silo company' });
    }

    const oldParentId = client.company_id;

    const { data: updated, error: updateErr } = await supabase
      .from('eco_clients')
      .update({ company_id: newParentId, updated_at: new Date().toISOString() })
      .eq('id', clientId)
      .select()
      .single();

    if (updateErr) return res.status(500).json({ error: updateErr.message });

    await auditFromReq(req, 'UPDATE', 'eco_client', clientId, {
      action: 'parent_reassignment',
      oldParentId,
      newParentId,
      clientName: client.name,
    });

    const parentName = newParent.trading_name || newParent.company_name;
    res.json({ client: updated, message: `Client "${client.name}" moved under "${parentName}"` });
  } catch (err) {
    console.error('eco-clients PATCH /:id/parent error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/eco-clients/:id
 * Soft delete (set is_active = false)
 */
// ═══════════════════════════════════════════════════════════════════════════════
// OWNER USER CREATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /api/eco-clients/:ecoClientId/create-owner
 *
 * Creates a business_owner login for a client company.
 * The owner can log in independently (scoped to their company only),
 * manage their own users, and launch their apps — but cannot access ECO Hub
 * practice management.
 *
 * Auth: practice user with role in ['business_owner', 'accountant', 'store_manager', 'super_admin']
 *
 * Body: { full_name, email, password }
 *
 * Effect:
 *   1. Creates user in `users` table
 *   2. Adds user_company_access(user_id, company_id=client_company_id, role='business_owner')
 *   3. Adds user_app_access rows for all apps enabled on the client
 *   4. Audit logs the creation
 */
router.post('/:ecoClientId/create-owner', async (req, res) => {
  try {
    const ecoClientId = parseInt(req.params.ecoClientId);
    const { full_name, password } = req.body;
    const email = normalizeLogin(req.body.email);   // logins stored lower-case (shared/utils/loginIdentity.js)

    // Permission check — only practice-level roles may create owner logins
    const allowedRoles = ['business_owner', 'accountant', 'store_manager', 'super_admin'];
    if (!allowedRoles.includes(req.user?.role)) {
      return res.status(403).json({ error: 'Only practice users with management roles can create owner accounts' });
    }

    // Validate body
    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'full_name, email, and password are required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // Load the eco_client to get client_company_id and apps
    const { data: ecoClient, error: clientErr } = await supabase
      .from('eco_clients')
      .select('id, name, client_company_id, apps, company_id, is_active')
      .eq('id', ecoClientId)
      .maybeSingle();

    if (clientErr || !ecoClient) {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (!ecoClient.is_active) {
      return res.status(400).json({ error: 'Client is inactive — cannot create owner for inactive client' });
    }
    if (!ecoClient.client_company_id) {
      return res.status(400).json({ error: 'Client has no associated company — ensure client was fully provisioned' });
    }

    // Practice isolation — verify the requesting user belongs to the managing practice
    if (!isAdminUser(req.user) && String(req.companyId) !== String(ecoClient.company_id)) {
      return res.status(403).json({ error: 'Access denied — this client does not belong to your practice' });
    }

    const clientCompanyId = ecoClient.client_company_id;

    // Check email is not already registered
    const { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .or(loginOrFilter(email))
      .limit(1)
      .maybeSingle();
    if (existingUser) {
      return res.status(409).json({ error: 'A user with this email already exists' });
    }

    // Hash password
    const password_hash = await bcrypt.hash(password, 12);

    // Create user
    const username = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const { data: newUser, error: userErr } = await supabase
      .from('users')
      .insert({
        username,
        email,
        full_name,
        password_hash,
        is_active: true,
        created_at: new Date().toISOString(),
      })
      .select('id, username, email, full_name, is_active, created_at')
      .single();

    if (userErr) {
      console.error('create-owner user insert error:', userErr.message);
      return res.status(500).json({ error: userErr.message });
    }

    // Grant user_company_access for client's company with role=business_owner
    const { error: accessErr } = await supabase
      .from('user_company_access')
      .insert({
        user_id: newUser.id,
        company_id: clientCompanyId,
        role: 'business_owner',
        is_primary: true,
        is_active: true,
      });

    if (accessErr) {
      console.error('create-owner user_company_access error:', accessErr.message);
      // Rollback user creation
      await supabase.from('users').delete().eq('id', newUser.id);
      return res.status(500).json({ error: 'Failed to grant company access: ' + accessErr.message });
    }

    // Grant user_app_access for all apps enabled on the client
    const apps = Array.isArray(ecoClient.apps) ? ecoClient.apps : [];
    if (apps.length > 0) {
      const appRows = apps.map(app_key => ({
        user_id: newUser.id,
        company_id: clientCompanyId,
        app_key,
        granted_by: req.user.userId,
      }));
      const { error: appErr } = await supabase.from('user_app_access').insert(appRows);
      if (appErr) {
        console.error('create-owner user_app_access error:', appErr.message);
        // Non-fatal — user and company access are already created
      }
    }

    await auditFromReq(req, 'CREATE', 'user', newUser.id, {
      action_type: 'owner_created',
      module: 'ecosystem',
      metadata: {
        eco_client_id: ecoClientId,
        client_company_id: clientCompanyId,
        client_name: ecoClient.name,
        created_by: req.user.userId,
      }
    });

    res.status(201).json({
      user: newUser,
      company_id: clientCompanyId,
      role: 'business_owner',
      apps_granted: apps,
    });
  } catch (err) {
    console.error('create-owner error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const clientId = parseInt(req.params.id);

    const loaded = await loadManagedClient(req, clientId);
    if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });

    const { data: updated, error } = await supabase
      .from('eco_clients')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('id', clientId)
      .select()
      .single();

    if (error || !updated) {
      return res.status(404).json({ error: 'Client not found' });
    }

    await auditFromReq(req, 'DELETE', 'eco_client', clientId, { module: 'ecosystem' });

    res.json({ success: true, message: 'Client deactivated' });
  } catch (err) {
    console.error('eco-clients DELETE /:id error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

// Shared with shared/services/appSubscriptions.js (approve / scheduled cancel)
// so enabling or disabling an app always runs the exact same sync logic.
module.exports.applyEcoClientUpdate = applyEcoClientUpdate;
module.exports.validateAppAdditions = validateAppAdditions;
module.exports.loadManagedClient    = loadManagedClient;
module.exports.isAdminUser          = isAdminUser;
