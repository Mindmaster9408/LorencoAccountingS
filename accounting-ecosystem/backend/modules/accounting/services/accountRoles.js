/**
 * ============================================================================
 * Account roles — which account in THIS company's chart plays each system role
 * ============================================================================
 * Audit R9 (2026-11-30). Ledger Leo used to hard-code account codes:
 *   1100 debtors control · 2000 creditors control · 1400 VAT input · 2300 VAT output
 * A chart with other codes got a silently empty VAT201, or postings landed on
 * whatever account carried the code (live: one company's 1100 is an INCOME account).
 *
 * Resolution, per role:
 *   1. an explicit row in account_roles (migration 190) — the company's choice;
 *   2. otherwise the standard code, ONLY if that account is active and of the
 *      expected type (asset / liability);
 *   3. otherwise missing → a warning, and callers that must post refuse with
 *      a clear message instead of guessing.
 *
 * Every hard-coded '1100' / '2000' / '1400' / '2300' lookup in Leo goes through
 * here. Do not add a new literal account code anywhere — add a role.
 * ============================================================================
 */
// Lazy: the pure decideRoles() must load without a database (Sean engine, tests).
const db = () => require('../../../config/database').supabase;

const ROLES = Object.freeze({
  ar_control: { code: '1100', type: 'asset',     label: 'Accounts Receivable (debtors control)' },
  ap_control: { code: '2000', type: 'liability', label: 'Accounts Payable (creditors control)' },
  vat_input:  { code: '1400', type: 'asset',     label: 'VAT Input' },
  vat_output: { code: '2300', type: 'liability', label: 'VAT Output' },
  // 2026-12-01 (migration 202): the account year-end close transfers the year's
  // profit or loss to. Was looked up by sub_type 'retained_earnings', which no
  // chart template sets — so every year-end close was refused.
  retained_earnings: { code: '3100', type: 'equity', label: 'Retained Earnings (year-end close)' },
  // 2026-12-03 (migration 208): read by Firmflow's dividend check (practice/lib/dividend-leo-recon.js).
  // OPTIONAL — Leo itself never posts with them, so a company without them gets no warning.
  dividends_payable:     { code: '2600', type: 'liability', label: 'Dividends Payable', optional: true },
  dividends_tax_payable: { code: '2610', type: 'liability', label: 'Dividends Tax Payable (withheld for SARS)', optional: true },
  // 2026-12-04 (migration 212): Stockton → Leo daily stock journal
  // (modules/inventory/services/leoLinkService.js). OPTIONAL — only a company that
  // switches the Stockton link on needs them, so nobody else gets a warning.
  inventory:        { code: '1200', type: 'asset',     label: 'Inventory (Stockton stock value)', optional: true },
  grni:             { code: '2060', type: 'liability', label: 'Goods Received Not Invoiced (Stockton receipts)', optional: true },
  cogs:             { code: '5000', type: 'expense',   label: 'Cost of Sales (Stockton sales + production)', optional: true },
  stock_adjustment: { code: '5400', type: 'expense',   label: 'Stock Adjustments / Write-offs (Stockton counts)', optional: true },
  // 2026-12-04 (migration 213): when set, production runs through WIP instead of cost of sales.
  inventory_wip:    { code: '1210', type: 'asset',     label: 'Work in Progress (Stockton production)', optional: true },
});
const ROLE_KEYS = Object.keys(ROLES);

function isMissingTable(error) {
  if (!error) return false;
  const msg = String(error.message || '');
  return error.code === '42P01' || error.code === 'PGRST205' || /account_roles/.test(msg) && /does not exist|schema cache/i.test(msg);
}

/**
 * Pure: decide each role from the explicit rows + the company's accounts.
 * Exported for tests.
 * @returns {{ roles: Object<string, {id,code,name,type,source}|null>, warnings: string[] }}
 */
function decideRoles(explicitRows, accounts) {
  const byId = new Map((accounts || []).map(a => [a.id, a]));
  const roles = {};
  const warnings = [];

  for (const key of ROLE_KEYS) {
    const def = ROLES[key];
    const row = (explicitRows || []).find(r => r.role === key);
    if (row) {
      const acc = byId.get(row.account_id);
      if (acc && acc.is_active !== false) {
        roles[key] = { id: acc.id, code: acc.code, name: acc.name, type: acc.type, source: 'set' };
        continue;
      }
      warnings.push(`${def.label}: the account chosen for this role is inactive or no longer exists — choose another under Chart of Accounts → Account roles.`);
      roles[key] = null;
      continue;
    }

    const std = (accounts || []).find(a => a.code === def.code && a.is_active !== false);
    if (std && std.type === def.type) {
      roles[key] = { id: std.id, code: std.code, name: std.name, type: std.type, source: 'standard' };
    } else if (std) {
      roles[key] = null;
      warnings.push(`${def.label}: account ${std.code} "${std.name}" is a(n) ${std.type} account, not ${def.type} — it is NOT used for this role. Choose the right account under Chart of Accounts → Account roles.`);
    } else {
      roles[key] = null;
      if (!def.optional) warnings.push(`${def.label}: no account set and no standard account ${def.code} — choose one under Chart of Accounts → Account roles.`);
    }
  }
  return { roles, warnings };
}

/** Resolve all roles for a company. Throws only on a real DB error. */
async function getAccountRoles(companyId) {
  if (!companyId) throw new Error('getAccountRoles: companyId is required');

  const supabase = db();
  const [explicit, accounts] = await Promise.all([
    supabase.from('account_roles').select('role, account_id').eq('company_id', companyId),
    supabase.from('accounts').select('id, code, name, type, is_active')
      .eq('company_id', companyId)
      .in('code', ROLE_KEYS.map(k => ROLES[k].code)),
  ]);
  if (explicit.error && !isMissingTable(explicit.error)) throw new Error(explicit.error.message);
  if (accounts.error) throw new Error(accounts.error.message);

  // Explicitly chosen accounts may carry any code — load them too.
  const explicitRows = explicit.error ? [] : (explicit.data || []);
  let allAccounts = accounts.data || [];
  const missingIds = explicitRows.map(r => r.account_id).filter(id => !allAccounts.some(a => a.id === id));
  if (missingIds.length) {
    const { data: extra, error } = await supabase.from('accounts')
      .select('id, code, name, type, is_active').eq('company_id', companyId).in('id', missingIds);
    if (error) throw new Error(error.message);
    allAccounts = allAccounts.concat(extra || []);
  }
  return decideRoles(explicitRows, allAccounts);
}

/**
 * The account for one role, or null. Never throws on a DB error (logs it and
 * returns null) — the same contract as the findAccountByCode helpers it
 * replaces, whose callers sit in Express 4 handlers that do not catch async
 * throws. A null makes the caller refuse with the "not set" message.
 */
async function getRoleAccount(companyId, role) {
  if (!ROLES[role]) throw new Error(`Unknown account role: ${role}`);
  try {
    const { roles } = await getAccountRoles(companyId);
    return roles[role];
  } catch (err) {
    console.error(`[accountRoles] could not resolve ${role} for company ${companyId}:`, err.message);
    return null;
  }
}

/** The account id for one role, or null (drop-in for the old findAccountByCode → id). */
async function roleAccountId(companyId, role) {
  const acc = await getRoleAccount(companyId, role);
  return acc ? acc.id : null;
}

/** User-facing message when a role is missing. */
function missingRoleMessage(role) {
  return `${ROLES[role].label} account is not set for this company. Choose it under Chart of Accounts → Account roles (standard code ${ROLES[role].code}).`;
}

/** Error thrown when posting needs a role the company has not got. */
class MissingAccountRoleError extends Error {
  constructor(role) {
    super(missingRoleMessage(role));
    this.name = 'MissingAccountRoleError';
    this.role = role;
    this.statusCode = 422;
  }
}

/** The account id for one role; throws MissingAccountRoleError when missing. */
async function requireRoleAccountId(companyId, role) {
  const acc = await getRoleAccount(companyId, role);
  if (!acc) throw new MissingAccountRoleError(role);
  return acc.id;
}

/** Ids of the VAT input / output accounts (each may be null). */
async function getVatAccountIds(companyId) {
  const { roles, warnings } = await getAccountRoles(companyId);
  return {
    inputId:  roles.vat_input  ? roles.vat_input.id  : null,
    outputId: roles.vat_output ? roles.vat_output.id : null,
    roles, warnings,
  };
}

module.exports = {
  ROLES, ROLE_KEYS, decideRoles, getAccountRoles, getRoleAccount, roleAccountId,
  requireRoleAccountId, getVatAccountIds, missingRoleMessage, MissingAccountRoleError,
};
