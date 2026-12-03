const express = require('express');
const { supabase } = require('../../../config/database');
const { authenticate, hasPermission } = require('../middleware/auth');
const AuditLogger = require('../services/auditLogger');
const { ROLES, ROLE_KEYS, getAccountRoles } = require('../services/accountRoles');

const router = express.Router();

/**
 * GET /api/accounts
 * List all accounts for the company
 */
router.get('/', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const { type, isActive, includeInactive } = req.query;
    const companyId = req.user.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'No company context — please select a company and try again', accounts: [] });
    }

    let q = supabase.from('accounts').select('*').eq('company_id', companyId);

    if (type) q = q.eq('type', type);

    if (isActive !== undefined) {
      q = q.eq('is_active', isActive !== 'false');
    } else if (!includeInactive) {
      q = q.eq('is_active', true);
    }

    q = q.order('code');

    const { data, error } = await q;
    if (error) throw error;

    res.json({ accounts: data || [], count: (data || []).length });
  } catch (error) {
    console.error('Error fetching accounts:', error);
    res.status(500).json({ error: 'Failed to fetch accounts' });
  }
});

/**
 * GET /api/accounts/templates
 * Returns available COA templates with account counts and company assignment status.
 * Defined BEFORE /:id to avoid Express routing conflict on single-segment paths.
 */
router.get('/templates', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const companyId = req.user.companyId;

    // Fetch all templates
    const { data: templates, error: tmplErr } = await supabase
      .from('coa_templates')
      .select('*')
      .order('is_default', { ascending: false })
      .order('name');
    if (tmplErr) throw tmplErr;

    // Fetch per-template account counts
    const { data: countRows, error: countErr } = await supabase
      .from('coa_template_accounts')
      .select('template_id');
    if (countErr) throw countErr;

    const countMap = {};
    for (const row of (countRows || [])) {
      countMap[row.template_id] = (countMap[row.template_id] || 0) + 1;
    }

    // Fetch company assignments for this company
    const { data: assignments, error: assignErr } = await supabase
      .from('company_template_assignments')
      .select('template_id, applied_at, accounts_added')
      .eq('company_id', companyId);
    if (assignErr) throw assignErr;

    const assignMap = {};
    for (const a of (assignments || [])) {
      assignMap[a.template_id] = a;
    }

    const result = (templates || []).map(t => ({
      ...t,
      account_count: countMap[t.id] || 0,
      applied_at: assignMap[t.id]?.applied_at || null,
      accounts_added: assignMap[t.id]?.accounts_added || null,
    }));

    res.json({ templates: result });
  } catch (error) {
    console.error('Error fetching COA templates:', error);
    res.status(500).json({ error: 'Failed to fetch COA templates' });
  }
});

/**
 * GET /api/accounts/templates/:id/accounts
 * Preview accounts inside a specific template.
 */
router.get('/templates/:id/accounts', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const templateId = parseInt(req.params.id);
    if (isNaN(templateId)) return res.status(400).json({ error: 'Invalid templateId' });

    const { data: tmpl, error: tmplErr } = await supabase
      .from('coa_templates')
      .select('*, parent:coa_templates!parent_template_id(name)')
      .eq('id', templateId)
      .maybeSingle();
    if (tmplErr) throw tmplErr;
    if (!tmpl) return res.status(404).json({ error: 'Template not found' });

    const { data: accounts, error: accErr } = await supabase
      .from('coa_template_accounts')
      .select('*')
      .eq('template_id', templateId)
      .order('sort_order')
      .order('code');
    if (accErr) throw accErr;

    const templateOut = { ...tmpl, parent_name: tmpl.parent?.name || null };
    delete templateOut.parent;

    res.json({ template: templateOut, accounts: accounts || [] });
  } catch (error) {
    console.error('Error fetching template accounts:', error);
    res.status(500).json({ error: 'Failed to fetch template accounts' });
  }
});

/**
 * GET /api/accounts/:id
 * Get a specific account
 */
// ─── Account roles (audit R9, migration 190) ─────────────────────────────────
// Which account in this company's chart is the debtors / creditors control and
// the VAT input / output account. Every posting and VAT report resolves these
// through services/accountRoles.js instead of the fixed codes 1100/2000/1400/2300.
// Declared before '/:id' so '/roles' is not read as an account id.

router.get('/roles', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    if (!companyId) return res.status(400).json({ error: 'No company context — please select a company and try again' });
    const { roles, warnings } = await getAccountRoles(companyId);
    res.json({
      roles: ROLE_KEYS.map(key => ({
        role: key, label: ROLES[key].label, expectedType: ROLES[key].type, standardCode: ROLES[key].code, optional: !!ROLES[key].optional,
        account: roles[key],
      })),
      warnings,
    });
  } catch (error) {
    console.error('Error fetching account roles:', error);
    res.status(500).json({ error: 'Failed to fetch account roles' });
  }
});

router.put('/roles/:role', authenticate, hasPermission('account.edit'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const role = req.params.role;
    if (!companyId) return res.status(400).json({ error: 'No company context — please select a company and try again' });
    if (!ROLES[role]) return res.status(400).json({ error: `Unknown role. Use one of: ${ROLE_KEYS.join(', ')}` });

    const before = (await getAccountRoles(companyId)).roles[role];
    const accountId = req.body?.accountId === null || req.body?.accountId === '' ? null : parseInt(req.body?.accountId, 10);

    if (accountId === null) {
      // Clear the explicit choice → falls back to the standard code (if valid).
      const { error } = await supabase.from('account_roles').delete().eq('company_id', companyId).eq('role', role);
      if (error) throw error;
    } else {
      if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'accountId must be an account id or null' });
      const { data: acc, error: accErr } = await supabase.from('accounts')
        .select('id, code, name, type, is_active').eq('id', accountId).eq('company_id', companyId).maybeSingle();
      if (accErr) throw accErr;
      if (!acc) return res.status(404).json({ error: 'Account not found in this company' });
      if (acc.is_active === false) return res.status(422).json({ error: 'That account is inactive' });
      if (acc.type !== ROLES[role].type) {
        return res.status(422).json({ error: `${ROLES[role].label} must be a(n) ${ROLES[role].type} account — ${acc.code} "${acc.name}" is ${acc.type}.` });
      }
      const { error } = await supabase.from('account_roles').upsert({
        company_id: companyId, role, account_id: accountId,
        set_by_user_id: req.user.userId || req.user.id || null, updated_at: new Date().toISOString(),
      }, { onConflict: 'company_id,role' });
      if (error) throw error;
    }

    const after = (await getAccountRoles(companyId)).roles[role];
    await AuditLogger.logUserAction(
      req, 'UPDATE', 'ACCOUNT_ROLE', after ? after.id : (before ? before.id : null),
      { role, account: before }, { role, account: after },
      `Account role ${role} changed`
    );
    res.json({ role, account: after });
  } catch (error) {
    console.error('Error setting account role:', error);
    res.status(500).json({ error: error.message || 'Failed to set account role' });
  }
});

router.get('/:id', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('accounts')
      .select('*')
      .eq('id', req.params.id)
      .eq('company_id', req.user.companyId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Account not found' });
    res.json(data);
  } catch (error) {
    console.error('Error fetching account:', error);
    res.status(500).json({ error: 'Failed to fetch account' });
  }
});

/**
 * POST /api/accounts
 * Create a new account
 */
router.post('/', authenticate, hasPermission('account.create'), async (req, res) => {
  try {
    const { code, name, type, parentId, description, subType, reportingGroup, sortOrder, vatCode } = req.body;
    const companyId = req.user.companyId;

    if (!code || !name || !type) {
      return res.status(400).json({ error: 'Code, name, and type are required' });
    }
    const validTypes = ['asset', 'liability', 'equity', 'income', 'expense'];
    if (!validTypes.includes(type)) {
      return res.status(400).json({ error: `Type must be one of: ${validTypes.join(', ')}` });
    }

    // Check for duplicate code
    const { data: existing } = await supabase
      .from('accounts')
      .select('id')
      .eq('company_id', companyId)
      .eq('code', code)
      .maybeSingle();
    if (existing) return res.status(409).json({ error: 'Account code already exists' });

    const { data: account, error } = await supabase
      .from('accounts')
      .insert({
        company_id: companyId,
        code,
        name,
        type,
        parent_id: parentId || null,
        description: description || null,
        sub_type: subType || null,
        reporting_group: reportingGroup || null,
        sort_order: sortOrder != null ? parseInt(sortOrder) : (parseInt(code) || 0),
        vat_code: vatCode || null,
        is_active: true,
      })
      .select()
      .single();
    if (error) throw error;

    await AuditLogger.logUserAction(
      req, 'CREATE', 'ACCOUNT', account.id,
      null, { code: account.code, name: account.name, type: account.type },
      'Account created'
    );

    res.status(201).json(account);
  } catch (error) {
    console.error('Error creating account:', error);
    res.status(500).json({ error: 'Failed to create account' });
  }
});

/**
 * PUT /api/accounts/:id
 * Update an account (code and type are immutable; system accounts are locked)
 */
router.put('/:id', authenticate, hasPermission('account.edit'), async (req, res) => {
  try {
    const { name, description, isActive, subType, reportingGroup, sortOrder, vatCode } = req.body;
    const companyId = req.user.companyId;

    const { data: existing, error: fetchErr } = await supabase
      .from('accounts')
      .select('*')
      .eq('id', req.params.id)
      .eq('company_id', companyId)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!existing) return res.status(404).json({ error: 'Account not found' });
    if (existing.is_system) return res.status(403).json({ error: 'Cannot edit system accounts' });

    const updates = {};
    if (name !== undefined)           updates.name            = name;
    if (description !== undefined)    updates.description     = description;
    if (isActive !== undefined)       updates.is_active       = isActive;
    if (subType !== undefined)        updates.sub_type        = subType || null;
    if (reportingGroup !== undefined) updates.reporting_group = reportingGroup || null;
    if (sortOrder != null)            updates.sort_order      = parseInt(sortOrder);
    if (vatCode !== undefined)        updates.vat_code        = vatCode || null;
    updates.updated_at = new Date().toISOString();

    const { data: account, error: updateErr } = await supabase
      .from('accounts')
      .update(updates)
      .eq('id', req.params.id)
      .eq('company_id', companyId)
      .select()
      .single();
    if (updateErr) throw updateErr;

    await AuditLogger.logUserAction(
      req, 'UPDATE', 'ACCOUNT', account.id,
      { name: existing.name, description: existing.description, isActive: existing.is_active, subType: existing.sub_type },
      { name: account.name, description: account.description, isActive: account.is_active, subType: account.sub_type },
      'Account updated'
    );

    res.json(account);
  } catch (error) {
    console.error('Error updating account:', error);
    res.status(500).json({ error: 'Failed to update account' });
  }
});

/**
 * DELETE /api/accounts/:id
 * Soft delete (deactivate) an account
 */
router.delete('/:id', authenticate, hasPermission('account.delete'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const accountId = req.params.id;

    const { data: existing, error: fetchErr } = await supabase
      .from('accounts')
      .select('*')
      .eq('id', accountId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!existing) return res.status(404).json({ error: 'Account not found' });
    if (existing.is_system) return res.status(403).json({ error: 'Cannot delete system accounts' });

    // Check if account is used in any posted journals
    const { count: usageCount, error: usageErr } = await supabase
      .from('journal_lines')
      .select('journals!inner(status)', { count: 'exact', head: true })
      .eq('account_id', accountId)
      .eq('journals.status', 'posted');
    if (usageErr) throw usageErr;

    if ((usageCount || 0) > 0) {
      return res.status(409).json({
        error: 'Cannot delete account with posted transactions. Consider deactivating instead.'
      });
    }

    const { error: delErr } = await supabase
      .from('accounts')
      .update({ is_active: false })
      .eq('id', accountId);
    if (delErr) throw delErr;

    await AuditLogger.logUserAction(
      req, 'DELETE', 'ACCOUNT', existing.id,
      { code: existing.code, name: existing.name, isActive: true },
      { code: existing.code, name: existing.name, isActive: false },
      'Account deactivated'
    );

    res.json({ message: 'Account deactivated successfully' });
  } catch (error) {
    console.error('Error deleting account:', error);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

/**
 * GET /api/accounts/:accountId/sub-accounts/next-code
 * Returns the suggested next sub-account suffix for a parent account.
 * Inspects existing children, finds highest numeric suffix, returns next padded to 3 digits.
 */
router.get('/:accountId/sub-accounts/next-code', authenticate, hasPermission('account.view'), async (req, res) => {
  try {
    const parentAccountId = parseInt(req.params.accountId);
    if (isNaN(parentAccountId)) return res.status(400).json({ error: 'Invalid account ID' });
    const companyId = req.user.companyId;

    const { data: parent, error: parentErr } = await supabase
      .from('accounts')
      .select('id, code, name, is_active')
      .eq('id', parentAccountId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (parentErr) throw parentErr;
    if (!parent) return res.status(404).json({ error: 'Parent account not found' });

    const { data: children } = await supabase
      .from('accounts')
      .select('code')
      .eq('company_id', companyId)
      .eq('parent_id', parentAccountId);

    const prefix = `${parent.code}/`;
    let maxSuffix = 0;
    for (const child of (children || [])) {
      if (child.code.startsWith(prefix)) {
        const n = parseInt(child.code.slice(prefix.length), 10);
        if (!isNaN(n) && n > maxSuffix) maxSuffix = n;
      }
    }

    const nextNum    = maxSuffix + 1;
    const nextSuffix = String(nextNum).padStart(3, '0');
    const nextCode   = `${parent.code}/${nextSuffix}`;

    res.json({ parentCode: parent.code, parentName: parent.name, nextSuffix, nextCode });
  } catch (error) {
    console.error('Error getting next sub-account code:', error);
    res.status(500).json({ error: 'Failed to get next sub-account code' });
  }
});

/**
 * POST /api/accounts/:accountId/sub-accounts
 * Create a sub-account under a parent account.
 *
 * Body: { suffix, name, description, vatCode, subType }
 * Code format: PARENT_CODE/SUFFIX  (e.g. 5000 + suffix "001" → "5000/001")
 * Full name:   parent.name + " - " + name  (e.g. "Sales Revenue - Online Sales")
 *
 * Side-effects:
 *   - Parent account is_postable is set to false on first sub-account creation.
 *   - Parent account_level remains 0; child account_level = parent_level + 1.
 */
router.post('/:accountId/sub-accounts', authenticate, hasPermission('account.create'), async (req, res) => {
  try {
    const parentAccountId = parseInt(req.params.accountId);
    if (isNaN(parentAccountId)) return res.status(400).json({ error: 'Invalid account ID' });

    const companyId = req.user.companyId;
    const { suffix, name, description, vatCode, subType } = req.body;

    if (!suffix || !suffix.trim()) {
      return res.status(400).json({ error: 'suffix is required (e.g. "001")' });
    }
    if (!/^\d{1,4}$/.test(suffix.trim())) {
      return res.status(400).json({ error: 'suffix must be 1–4 digits (e.g. "001", "002")' });
    }
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }

    // Fetch parent — must belong to this company
    const { data: parent, error: parentErr } = await supabase
      .from('accounts')
      .select('*')
      .eq('id', parentAccountId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (parentErr) throw parentErr;
    if (!parent) return res.status(404).json({ error: 'Parent account not found' });
    if (!parent.is_active) return res.status(409).json({ error: 'Cannot add sub-account to an inactive account' });

    // Build sub-account code: PARENT/SUFFIX
    const subCode = `${parent.code}/${suffix.trim()}`;

    // Check uniqueness per company
    const { data: existing } = await supabase
      .from('accounts')
      .select('id')
      .eq('company_id', companyId)
      .eq('code', subCode)
      .maybeSingle();
    if (existing) {
      return res.status(409).json({ error: `Account code ${subCode} already exists` });
    }

    // Full account name: "Parent Name - Sub Label"
    const fullName = `${parent.name} - ${name.trim()}`;

    // Create sub-account
    const { data: subAccount, error: insertErr } = await supabase
      .from('accounts')
      .insert({
        company_id:           companyId,
        code:                 subCode,
        name:                 fullName,
        type:                 parent.type,
        parent_id:            parentAccountId,
        description:          description || null,
        sub_type:             subType || parent.sub_type || null,
        reporting_group:      parent.reporting_group || null,
        sort_order:           parent.sort_order,
        vat_code:             vatCode || parent.vat_code || null,
        is_active:            true,
        is_system:            false,
        is_postable:          true,
        account_level:        (parent.account_level || 0) + 1,
        created_from_parent:  true,
      })
      .select()
      .single();
    if (insertErr) throw insertErr;

    // Set parent to non-postable (idempotent — already false if it had children before)
    let parentUpdated = false;
    if (parent.is_postable !== false) {
      await supabase
        .from('accounts')
        .update({ is_postable: false, updated_at: new Date().toISOString() })
        .eq('id', parentAccountId)
        .eq('company_id', companyId);
      parentUpdated = true;
    }

    await AuditLogger.logUserAction(
      req, 'CREATE', 'ACCOUNT', subAccount.id,
      null,
      { code: subAccount.code, name: subAccount.name, type: subAccount.type, parentCode: parent.code },
      `Sub-account created under ${parent.code}`
    );
    if (parentUpdated) {
      await AuditLogger.logUserAction(
        req, 'UPDATE', 'ACCOUNT', parentAccountId,
        { is_postable: true },
        { is_postable: false },
        'Parent account set to non-postable (sub-account created)'
      );
    }

    res.status(201).json({ subAccount, parentUpdated, parentCode: parent.code });
  } catch (error) {
    console.error('Error creating sub-account:', error);
    res.status(500).json({ error: error.message || 'Failed to create sub-account' });
  }
});

/**
 * POST /api/accounts/provision-defaults
 * Seeds the standard SA chart of accounts for this company (safe if already has accounts).
 */
router.post('/provision-defaults', authenticate, hasPermission('account.create'), async (req, res) => {
  try {
    const companyId = req.user.companyId;
    const count = await provisionFromTemplateSupabase(companyId);

    if (count === 0) {
      return res.json({ message: 'Chart of accounts already exists — no changes made.', seeded: false });
    }

    const { data: accounts } = await supabase
      .from('accounts')
      .select('*')
      .eq('company_id', companyId)
      .order('sort_order')
      .order('code');

    res.status(201).json({
      message: `${count} accounts provisioned from Standard SA Base template.`,
      seeded: true,
      accounts: accounts || [],
    });
  } catch (error) {
    console.error('Error provisioning default accounts:', error);
    res.status(500).json({ error: 'Failed to provision default accounts' });
  }
});

/**
 * POST /api/accounts/provision-from-template/:templateId
 * Provisions a specific COA template for this company.
 * Only allowed if the company has no accounts yet.
 */
router.post('/provision-from-template/:templateId', authenticate, hasPermission('account.create'), async (req, res) => {
  try {
    const templateId = parseInt(req.params.templateId);
    if (isNaN(templateId)) return res.status(400).json({ error: 'Invalid templateId' });
    const companyId = req.user.companyId;

    const { data: tmpl } = await supabase
      .from('coa_templates')
      .select('id, name, parent_template_id')
      .eq('id', templateId)
      .maybeSingle();
    if (!tmpl) return res.status(404).json({ error: 'COA template not found' });

    // An overlay template (e.g. Farming SA Overlay, Retail SA Overlay) only
    // contains industry-specific additions — it was never meant to stand in
    // for a full chart of accounts. The frontend's initial "no COA yet"
    // picker already filters these out (only base templates are offered
    // there), but this endpoint itself had no equivalent guard — reachable
    // directly (e.g. via a manual/API call) and would silently provision a
    // company with ONLY the ~20 overlay accounts and none of the ~95 base
    // accounts (bank, debtors, creditors, VAT, equity, etc). Found live:
    // Pennygrow ended up with only the 21 Retail SA Overlay accounts and no
    // base at all — fixed for that company as a one-off backfill, this is
    // the guard so no other company can end up in the same state.
    if (tmpl.parent_template_id) {
      return res.status(400).json({
        error: `"${tmpl.name}" is an industry overlay, not a full chart of accounts — it only adds ` +
               `industry-specific accounts on top of a base template. Provision a base template ` +
               `(e.g. Standard SA Base) first, then apply this as an overlay from Industry Templates.`,
        code: 'IS_OVERLAY_TEMPLATE',
        baseTemplateId: tmpl.parent_template_id,
      });
    }

    const count = await provisionFromTemplateSupabase(companyId, templateId);

    if (count === 0) {
      return res.json({ message: 'Chart of accounts already exists — no changes made.', seeded: false });
    }

    const { data: accounts } = await supabase
      .from('accounts')
      .select('*')
      .eq('company_id', companyId)
      .order('sort_order')
      .order('code');

    res.status(201).json({
      message: `${count} accounts provisioned from "${tmpl.name}" template.`,
      seeded: true,
      accounts: accounts || [],
    });
  } catch (error) {
    console.error('Error provisioning from template:', error);
    res.status(500).json({ error: 'Failed to provision accounts from template' });
  }
});

/**
 * POST /api/accounts/apply-overlay/:templateId
 * Applies an industry overlay template to a company that already has a base COA.
 */
router.post('/apply-overlay/:templateId', authenticate, hasPermission('account.create'), async (req, res) => {
  try {
    const templateId = parseInt(req.params.templateId);
    if (isNaN(templateId)) return res.status(400).json({ error: 'Invalid templateId' });
    const companyId = req.user.companyId;

    const { data: tmpl } = await supabase
      .from('coa_templates')
      .select('id, name, parent_template_id')
      .eq('id', templateId)
      .maybeSingle();
    if (!tmpl) return res.status(404).json({ error: 'COA template not found' });

    const count = await applyTemplateOverlaySupabase(companyId, templateId);

    const { data: accounts } = await supabase
      .from('accounts')
      .select('*')
      .eq('company_id', companyId)
      .order('sort_order')
      .order('code');

    res.status(201).json({
      message: `${count} accounts added from "${tmpl.name}" overlay.`,
      added: count,
      accounts: accounts || [],
    });
  } catch (error) {
    console.error('Error applying template overlay:', error);
    res.status(500).json({ error: error.message || 'Failed to apply template overlay' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Supabase-based template provisioning helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Instantiates a COA template into the accounts table for a company.
 * Safe to call multiple times — returns 0 if company already has accounts.
 * @returns {number} accounts inserted
 */
async function provisionFromTemplateSupabase(companyId, templateId = null) {
  // Check if company already has accounts
  const { count: existing } = await supabase
    .from('accounts')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId);
  if ((existing || 0) > 0) return 0;

  // Resolve template
  let tmplId = templateId;
  if (!tmplId) {
    // 2026-09-13 UK rollout: this always picked whichever template has
    // is_default=true (the SA base) regardless of the company's own
    // jurisdiction — a UK company auto-provisioning its chart of accounts
    // (no explicit templateId, the common case) got the South African one
    // by default. Check jurisdiction first and prefer the UK base
    // ("Standard UK Base", seeded by accounting-schema.js's
    // seedCOAUKBaseTemplate) for a UK company; every other jurisdiction —
    // including every existing company, which has no jurisdiction column
    // value predating migration 167 and so reads as 'ZA' — falls through
    // to the exact same is_default lookup as before.
    let jurisdiction = 'ZA';
    try {
      const { data: co } = await supabase.from('companies').select('jurisdiction').eq('id', companyId).maybeSingle();
      jurisdiction = co?.jurisdiction || 'ZA';
    } catch (jErr) {
      console.warn('[accounts] Could not read jurisdiction for company', companyId, '— defaulting to ZA template:', jErr.message);
    }

    if (jurisdiction === 'UK') {
      const { data: ukTmpl } = await supabase
        .from('coa_templates')
        .select('id')
        .eq('name', 'Standard UK Base')
        .maybeSingle();
      if (ukTmpl) tmplId = ukTmpl.id;
      // else: UK template not seeded yet for some reason — fall through to
      // the default lookup below rather than hard-failing provisioning.
    }

    if (!tmplId) {
      const { data: dflt } = await supabase
        .from('coa_templates')
        .select('id')
        .eq('is_default', true)
        .order('id')
        .limit(1)
        .maybeSingle();
      if (!dflt) throw new Error('No default COA template found. Run ensureAccountingSchema first.');
      tmplId = dflt.id;
    }
  }

  // Fetch template accounts
  const { data: tmplAccounts, error: taErr } = await supabase
    .from('coa_template_accounts')
    .select('*')
    .eq('template_id', tmplId)
    .order('sort_order')
    .order('code');
  if (taErr) throw taErr;
  if (!tmplAccounts || tmplAccounts.length === 0) {
    throw new Error(`COA template ${tmplId} has no accounts.`);
  }

  // Upsert accounts (ON CONFLICT company_id+code DO NOTHING)
  const rows = tmplAccounts.map(ta => ({
    company_id: companyId,
    code: ta.code,
    name: ta.name,
    type: ta.type,
    sub_type: ta.sub_type,
    reporting_group: ta.reporting_group,
    description: ta.description,
    sort_order: ta.sort_order,
    vat_code: ta.vat_code || null,
    is_active: true,
    is_system: false,
  }));

  const { data: inserted, error: insertErr } = await supabase
    .from('accounts')
    .upsert(rows, { onConflict: 'company_id,code', ignoreDuplicates: true })
    .select('id');
  if (insertErr) throw insertErr;

  const count = (inserted || []).length;

  // Record template assignment (idempotent)
  await supabase
    .from('company_template_assignments')
    .upsert(
      { company_id: companyId, template_id: tmplId, accounts_added: count },
      { onConflict: 'company_id,template_id' }
    );

  return count;
}

/**
 * Adds overlay template accounts to a company that already has a base COA.
 * Only adds accounts that don't already exist (ON CONFLICT DO NOTHING).
 * @returns {number} new accounts added
 */
async function applyTemplateOverlaySupabase(companyId, templateId) {
  // Verify company has accounts
  const { count: existing } = await supabase
    .from('accounts')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId);
  if ((existing || 0) === 0) {
    throw new Error('Cannot apply overlay: company has no base chart of accounts. Provision a base template first.');
  }

  // Fetch template accounts
  const { data: tmplAccounts, error: taErr } = await supabase
    .from('coa_template_accounts')
    .select('*')
    .eq('template_id', templateId)
    .order('sort_order')
    .order('code');
  if (taErr) throw taErr;
  if (!tmplAccounts || tmplAccounts.length === 0) {
    throw new Error(`COA template ${templateId} has no accounts.`);
  }

  const rows = tmplAccounts.map(ta => ({
    company_id: companyId,
    code: ta.code,
    name: ta.name,
    type: ta.type,
    sub_type: ta.sub_type,
    reporting_group: ta.reporting_group,
    description: ta.description,
    sort_order: ta.sort_order,
    vat_code: ta.vat_code || null,
    is_active: true,
    is_system: false,
  }));

  const { data: inserted, error: insertErr } = await supabase
    .from('accounts')
    .upsert(rows, { onConflict: 'company_id,code', ignoreDuplicates: true })
    .select('id');
  if (insertErr) throw insertErr;

  const count = (inserted || []).length;

  await supabase
    .from('company_template_assignments')
    .upsert(
      { company_id: companyId, template_id: templateId, accounts_added: count },
      { onConflict: 'company_id,template_id' }
    );

  return count;
}

module.exports = router;
