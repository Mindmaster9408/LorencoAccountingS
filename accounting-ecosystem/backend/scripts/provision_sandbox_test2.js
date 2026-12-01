// Provision the SECOND permanent sandbox company "Infinite Legacy — TEST 2" (Ruan 2026-12-01, CLAUDE.md Part H).
// Needed for anything that takes two companies (Insights groups / consolidation, inter-company links).
// Mirrors company 51: same apps + addons, managed under company 1 (eco_clients), excluded from billing,
// Ruan (user 1) as business_owner, Leo's default SA chart of accounts (provisionFromTemplate).
// ONE transaction; idempotent — does nothing if a company with this name already exists.
// Usage (from accounting-ecosystem/backend): node scripts/provision_sandbox_test2.js
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');
const { provisionFromTemplate } = require('../config/accounting-schema');

const NAME = 'Infinite Legacy — TEST 2';
const SANDBOX_TEMPLATE_COMPANY = 51;
const SUPER_PROFILE = 1;
const RUAN_USER_ID = 1;

(async () => {
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    const { rows: existing } = await c.query('SELECT id FROM companies WHERE company_name = $1', [NAME]);
    if (existing.length) { console.log(`Already exists: company ${existing[0].id} — nothing done.`); return; }

    await c.query('BEGIN');
    const { rows: [tpl] } = await c.query('SELECT modules_enabled, jurisdiction, currency_code FROM companies WHERE id = $1', [SANDBOX_TEMPLATE_COMPANY]);
    const { rows: [tplEco] } = await c.query('SELECT apps, addons FROM eco_clients WHERE client_company_id = $1 AND company_id = $2', [SANDBOX_TEMPLATE_COMPANY, SUPER_PROFILE]);
    const invitation = 'IC-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const { rows: [co] } = await c.query(
      `INSERT INTO companies (company_name, trading_name, modules_enabled, subscription_status, is_active, inter_company_enabled,
                              invitation_code, jurisdiction, currency_code, sdl_registered, uif_registered, is_demo, account_holder_type)
       VALUES ($1, $1, $2, 'active', TRUE, TRUE, $3, $4, $5, TRUE, TRUE, FALSE, 'business') RETURNING id`,
      [NAME, tpl.modules_enabled, invitation, tpl.jurisdiction || 'ZA', tpl.currency_code || 'ZAR']);
    const clientCode = 'CLT-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const { rows: [eco] } = await c.query(
      `INSERT INTO eco_clients (company_id, name, client_type, apps, addons, notes, is_active, client_company_id, package_name, client_code, billing_excluded, access_link)
       VALUES ($1, $2, 'business', $3, $4, $5, TRUE, $6, 'standard', $7, TRUE, FALSE) RETURNING id`,
      [SUPER_PROFILE, NAME, tplEco.apps, tplEco.addons,
        'SECOND permanent sandbox/test company (2026-12-01) for tests that need two companies (Insights groups / consolidation, inter-company links). Same rules as company 51 (CLAUDE.md Part H): never real data; Sean governance applies in full.',
        co.id, clientCode]);
    await c.query(
      `INSERT INTO user_company_access (user_id, company_id, role, is_active, is_primary, granted_at) VALUES ($1, $2, 'business_owner', TRUE, FALSE, NOW())`,
      [RUAN_USER_ID, co.id]);
    const accounts = await provisionFromTemplate(co.id, c);
    await c.query('COMMIT');
    console.log(`Created company ${co.id} "${NAME}" — eco_client ${eco.id} (${clientCode}), ${accounts} accounts from the default SA template, user ${RUAN_USER_ID} = business_owner.`);
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('FAILED (rolled back):', err.message);
    process.exitCode = 1;
  } finally {
    await c.end();
  }
})();
