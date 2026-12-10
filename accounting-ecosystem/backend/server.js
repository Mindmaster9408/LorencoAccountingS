/**
 * ============================================================================
 * Accounting Ecosystem — Main Server Entry Point
 * ============================================================================
 * Unified modular Express server for:
 *   - Checkout Charlie POS    (module: pos)
 *   - Lorenco Paytime Payroll (module: payroll)
 *   - General Accounting      (module: accounting)
 *
 * Modules are conditionally loaded based on env config.
 * Shared routes (auth, users, companies, employees, audit) are always active.
 * All data is stored in Supabase/PostgreSQL.
 * ============================================================================
 */

// Load environment variables FIRST
const path = require('path');
const fs   = require('fs');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// ─── Build Version ────────────────────────────────────────────────────────────
// Each Zeabur redeploy starts a fresh container → new timestamp → new SW bytes
// → browsers detect the updated service worker → caches invalidated automatically.
// Override with BUILD_VERSION env var for deterministic versioning in CI/CD.
const BUILD_VERSION = process.env.BUILD_VERSION || Date.now().toString(36);
// MIN_COMPATIBLE_VERSION: clients older than this must reload before transacting.
// FORCE_UPDATE: if 'true', clients running any older version are hard-blocked.
const MIN_COMPATIBLE_VERSION = process.env.MIN_COMPATIBLE_VERSION || '';
const FORCE_UPDATE = process.env.FORCE_UPDATE === 'true';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

// ─── Config ──────────────────────────────────────────────────────────────────
const { supabase, checkConnection, ensureDefaultCompany } = require('./config/database');
const { isModuleEnabled, getEnabledModules, getAllModules } = require('./config/modules');

// ─── Middleware ──────────────────────────────────────────────────────────────
const { authenticateToken, requireCompany } = require('./middleware/auth');
const { auditMiddleware } = require('./middleware/audit');
const { requireModule } = require('./middleware/module-check');

// ─── Route Loading ──────────────────────────────────────────────────────────
const authRoutes = require('./shared/routes/auth');
const companiesRoutes = require('./shared/routes/companies');
const usersRoutes = require('./shared/routes/users');
const employeesRoutes = require('./shared/routes/employees');
const auditRoutes = require('./shared/routes/audit');
const customersRoutes = require('./shared/routes/customers');
const clientLinksRoutes  = require('./shared/routes/client-links');
const ecoClientsRoutes    = require('./shared/routes/eco-clients');
const appSubscriptionRoutes = require('./shared/routes/app-subscriptions');
const billingReportRoutes = require('./shared/routes/billing-report');
// Global KV store — all ecosystem frontend business data (NEVER in localStorage)
const globalKvRoutes = require('./shared/routes/kv');
const ocrRoutes          = require('./shared/routes/ocr');
const featureFlagsRoutes = require('./shared/routes/featureFlags');
const pdfImportRoutes    = require('./shared/routes/pdfImport');
const adminPanelRoutes   = require('./shared/routes/admin-panel');
const qaHubRoutes        = require('./shared/routes/qa-hub.routes');
// 2FA — dormant foundation (not enforced; TWO_FACTOR_AUTH_ENABLED=false by default)
const twoFactorRoutes    = require('./shared/routes/twoFactor');
// SEVCO Phase 2 — chat-driven Paytime actions (superuser-only, calls existing
// validated payroll routes internally rather than writing payroll tables directly)
const paytimeChatRoutes  = require('./modules/paytime-chat/routes');

let posRoutes, payrollRoutes, accountingRoutes, seanRoutes, interCompanyRoutes, coachingRoutes;
let receiptsRoutes, barcodesRoutes, reportsRoutes;
let inventoryRoutes, practiceRoutes, commanderRoutes, collectorRoutes, collectorPublicRoutes, slipsRoutes, insightsRoutes, hrRoutes, assetsRoutes;

if (isModuleEnabled('pos')) {
  posRoutes = require('./modules/pos');
  receiptsRoutes = require('./modules/pos/routes/receipts');
  barcodesRoutes = require('./modules/pos/routes/barcodes');
  reportsRoutes = require('./modules/pos/routes/reports');
}
if (isModuleEnabled('payroll'))    payrollRoutes = require('./modules/payroll');
if (isModuleEnabled('accounting')) accountingRoutes = require('./modules/accounting');
if (isModuleEnabled('sean'))       seanRoutes = require('./sean/routes');
if (isModuleEnabled('sean'))       interCompanyRoutes = require('./inter-company/routes');
if (isModuleEnabled('inventory'))  inventoryRoutes = require('./modules/inventory');
if (isModuleEnabled('practice'))   practiceRoutes = require('./modules/practice');
if (isModuleEnabled('commander'))  commanderRoutes = require('./modules/commander');
if (isModuleEnabled('collector')) {
  collectorRoutes = require('./modules/collector');
  collectorPublicRoutes = require('./modules/collector/routes/public-portal');
}
if (isModuleEnabled('slips'))      slipsRoutes = require('./modules/slips');
if (isModuleEnabled('insights'))   insightsRoutes = require('./modules/insights');
if (isModuleEnabled('hr'))         hrRoutes = require('./modules/hr');
if (isModuleEnabled('assets'))     assetsRoutes = require('./modules/assets');

// Coaching module — always load routes (routing is separate from DB connection).
// DB connection is lazy: coaching module only connects to Postgres when first route is called.
// Requires COACHING_DATABASE_URL (direct Supabase Postgres URL) to be set for DB operations.
try {
  coachingRoutes = require('./modules/coaching');
} catch (err) {
  console.warn('  ⚠️  Coaching module failed to load:', err.message);
}

// ─── Express App ─────────────────────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;

// Render puts one proxy in front of the app. Without this, req.ip is the proxy's
// address for EVERY request: per-IP rate limits (auth throttling, Collector public
// portal) would lump all users into one bucket, and audit rows would log the
// proxy IP. If a CDN is ever added in front of Render, raise TRUST_PROXY_HOPS.
// (audit K2, 2026-11-27)
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS, 10) || 1);

// ─── Global Middleware ───────────────────────────────────────────────────────

// Security headers
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false  // Disabled for API — frontends handle CSP
}));

// CORS — allow configured frontend origins
const allowedOrigins = [
  process.env.FRONTEND_POS_URL || 'http://localhost:5173',
  process.env.FRONTEND_PAYROLL_URL || 'http://localhost:5174',
  process.env.FRONTEND_ACCOUNTING_URL || 'http://localhost:5175',
  process.env.APP_URL, // Production URL (e.g. https://your-app.zeabur.app)
  'http://localhost:3000', // Self (for serving static files)
].filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (curl, Postman, server-to-server)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    // In development, allow all localhost origins
    if (process.env.NODE_ENV === 'development' && origin.startsWith('http://localhost')) {
      return callback(null, true);
    }
    // In production, allow Zeabur domains
    if (origin && (origin.endsWith('.zeabur.app') || origin.endsWith('.zeabur.com'))) {
      return callback(null, true);
    }
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Company-Id']
}));

// Body parsing
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Request logging
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

// ─── Startup gate (2026-11-11) ───────────────────────────────────────────────
// The port opens straight away (see start()) and the slow startup work — schema
// checks, COA template seeding, ~1–2 min against Supabase — runs afterwards.
// Before that, the host's port scan timed out ("no open HTTP ports detected")
// and the deploy failed. Until the startup work is done, /api/* answers 503
// "starting" (incl. /api/health, so a health-checked deploy keeps the old
// instance serving until this one is really ready). Static pages are served.
let appReady = false;
app.use((req, res, next) => {
  if (appReady || !req.path.startsWith('/api/')) return next();
  res.set('Retry-After', '30');
  return res.status(503).json({ status: 'starting', error: 'The server is starting up — please try again in a moment.' });
});

// ─── Health & Status Endpoints (no auth required) ────────────────────────────

app.get('/api/health', async (req, res) => {
  const dbOk = await checkConnection();
  const enabledModules = getEnabledModules();
  // `checks` (2026-11-11): secret-free yes/no on the accounting Postgres
  // pool, email and the monthly-plan scheduler. Informational only — the
  // HTTP status stays tied to the Supabase check, so a hosting health probe
  // on this URL never starts restart-looping because of an optional service.
  let checks = null;
  try {
    checks = await require('./config/runtimeChecks').getConfigChecks();
  } catch (e) {
    checks = { error: 'checks unavailable' };
  }
  res.status(dbOk ? 200 : 503).json({
    status: dbOk ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    version: BUILD_VERSION,
    database: dbOk ? 'connected' : 'disconnected',
    modules: enabledModules.map(m => m.key),
    uptime: Math.floor(process.uptime()),
    checks,
  });
});

app.get('/api/modules', (req, res) => {
  res.json({
    modules: getAllModules(),
    enabled: getEnabledModules().map(m => m.key)
  });
});

/**
 * GET /api/version
 * Returns the running build version for client-side update detection.
 * Served with no-cache so clients always get the current server version.
 * Frontend pages poll this endpoint periodically; if the version changes
 * it means a new deployment has occurred and the UI shows an update banner.
 */
app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    version: BUILD_VERSION,
    min_compatible_version: MIN_COMPATIBLE_VERSION,
    force_update: FORCE_UPDATE,
    timestamp: new Date().toISOString()
  });
});

// ─── One-time admin password reset endpoint ───────────────────────────────────
// Break-glass recovery for the master super admin. Needs BOTH env vars set in
// Zeabur: FORCE_RESET_ADMIN=true and FORCE_RESET_ADMIN_PASSWORD=<new password>.
// Remove both after use. The password is never kept in source — a hardcoded
// one used to live here (2026-10-01: removed; it is still in git history and
// must be treated as compromised).
app.get('/api/admin/reset-master', async (req, res) => {
  const password = process.env.FORCE_RESET_ADMIN_PASSWORD;
  if (process.env.FORCE_RESET_ADMIN !== 'true' || !password || password.length < 12) {
    return res.status(403).json({ error: 'Disabled' });
  }
  try {
    const bcrypt = require('bcryptjs');
    const { supabase } = require('./config/database');
    const email = 'ruanvlog@lorenco.co.za';
    const password_hash = await bcrypt.hash(password, 12);

    // Check if user exists
    const { data: existing } = await supabase
      .from('users')
      .select('id, email, is_active, is_super_admin')
      .or(`email.eq.${email},username.eq.${email}`)
      .maybeSingle();

    if (!existing) {
      // Create the user
      const { data: newUser, error: createErr } = await supabase
        .from('users')
        .insert({ username: email, email, full_name: 'Ruan', password_hash, role: 'super_admin', is_super_admin: true, is_active: true })
        .select('id').single();
      if (createErr) return res.status(500).json({ error: createErr.message });
      return res.json({ success: true, action: 'created', id: newUser.id });
    }

    // Update existing user
    const { error: updateErr } = await supabase
      .from('users')
      .update({ password_hash, is_active: true, is_super_admin: true, role: 'super_admin' })
      .eq('id', existing.id);

    if (updateErr) return res.status(500).json({ error: updateErr.message });
    res.json({ success: true, action: 'updated', id: existing.id, was_active: existing.is_active, was_super_admin: existing.is_super_admin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Shared Routes (always active) ──────────────────────────────────────────
app.use('/api/auth', authRoutes);
// Local AI worker on Ruan's computer (Ollama) asks for work here — own token, no JWT;
// answers 404 unless LOCAL_AI_WORKER_TOKEN is set. Slip Capture layer 3 (2026-11-10).
app.use('/api/local-ai', require('./shared/routes/localAiWorker'));
// SEVCO help chatbot (2026-11-10): /api/help for every app user, /api/sevco/help for super users.
const sevcoHelp = require('./sean/help/routes');
app.use('/api/help', authenticateToken, requireCompany, sevcoHelp.userRouter);
app.use('/api/sevco/help', authenticateToken, sevcoHelp.adminRouter);
// 2FA endpoints — dormant; no login flow change until TWO_FACTOR_AUTH_ENABLED=true
app.use('/api/auth', twoFactorRoutes);

// Personal access tokens (migration 186) — a user's own keys for bots / AI agents.
app.use('/api/api-tokens', authenticateToken, require('./shared/routes/apiTokens'));

// MCP server for external AI bots (e.g. Grok) acting AS a user with that user's rights.
// Always mounted so it can refuse clearly: 503 unless MCP_ENABLED=true and the
// feature_flags kill switch 'mcp_kill_switch' is not active.
// See docs/accounting/GROK_MCP_INTEGRATION_AUDIT_2026-11-18.md.
app.use('/mcp', require('./modules/mcp').createMcpRouter());
console.log(String(process.env.MCP_ENABLED || '').toLowerCase() === 'true'
  ? '  🤖 MCP server (/mcp) — ACTIVE' : '  ⬜ MCP server (/mcp) — off (MCP_ENABLED is not true)');
app.use('/api/companies', authenticateToken, companiesRoutes);
app.use('/api/users', authenticateToken, usersRoutes);
app.use('/api/employees', authenticateToken, employeesRoutes);
app.use('/api/audit', authenticateToken, auditRoutes);
app.use('/api/eco-clients', authenticateToken, ecoClientsRoutes);
// App requests / cancellations (clients request, Lorenco approves) — migration 179
app.use('/api/app-subscriptions', authenticateToken, appSubscriptionRoutes);
app.use('/api/eco-billing', authenticateToken, require('./shared/routes/eco-billing'));
app.use('/api/link-requests', authenticateToken, require('./shared/routes/link-requests'));
// Billing report — super admin only (requireSuperAdmin applied inside billingReportRoutes)
app.use('/api/ecosystem/billing-report', authenticateToken, billingReportRoutes);
app.use('/api/customers', authenticateToken, customersRoutes);
app.use('/api/client-links', authenticateToken, clientLinksRoutes);
// Global KV store — ecosystem-wide cloud persistence (NO browser localStorage for business data)
app.use('/api/kv', globalKvRoutes);
// OCR — image and scanned-PDF text extraction (any authenticated user)
app.use('/api/ocr', authenticateToken, ocrRoutes);
// Feature flags — admin management + per-user/company flag checks
app.use('/api/feature-flags', authenticateToken, featureFlagsRoutes);
// PDF import — company registration document extraction and duplicate check
// authenticateToken is applied inside pdfImportRoutes
app.use('/api/import', pdfImportRoutes);
// Admin Panel — super admin only routes (entity classification, user management)
// authenticateToken + requireSuperAdmin are applied inside adminPanelRoutes
app.use('/api/admin', adminPanelRoutes);
// QA Hub — internal smoke-testing session management (super admin only)
// authenticateToken + requireSuperAdmin are applied inside qaHubRoutes
app.use('/api/ecosystem/qa-sessions', qaHubRoutes);

// ─── Top-level POS-related Routes (receipts, barcodes, reports, analytics) ──
if (receiptsRoutes) {
  app.use('/api/receipts', authenticateToken, receiptsRoutes);
}
if (barcodesRoutes) {
  app.use('/api/barcode', authenticateToken, barcodesRoutes);
}
if (reportsRoutes) {
  app.use('/api/reports', authenticateToken, reportsRoutes);
  app.use('/api/analytics', authenticateToken, reportsRoutes);
}

// 2026-12-04: the old "inventory alias" that ran POS routes FIRST on /api/inventory
// is gone. /api/inventory belongs to Stockton only; Charlie's own screens call
// /api/pos/inventory/*. The alias made POS's GET /inventory/transfers answer
// Stockton's transfer list (warehouse transfers seemed to vanish) and exposed POS
// endpoints under /api/inventory without the inventory module/company gates.

// ─── Stub routes for features not yet backed by Supabase ─────────────────────
app.get('/api/locations', authenticateToken, (req, res) => res.json({ locations: [] }));
app.get('/api/transfers', authenticateToken, (req, res) => res.json({ transfers: [] }));
app.get('/api/purchase-orders', authenticateToken, (req, res) => res.json({ purchase_orders: [] }));
app.get('/api/suppliers', authenticateToken, (req, res) => res.json({ suppliers: [] }));
app.get('/api/loyalty/programs', authenticateToken, (req, res) => res.json({ programs: [] }));
// /api/promotions stub removed 2026-08-02 — replaced by the real, company-
// scoped Promotion Campaigns feature at /api/pos/promotion-campaigns
// (routes/promotionCampaigns.js), grouping per-product Daily Discount rows.
app.get('/api/scheduling/shifts', authenticateToken, (req, res) => res.json({ shifts: [] }));
app.get('/api/scheduling/time/status', authenticateToken, (req, res) => res.json({ status: 'not_clocked_in' }));
app.post('/api/scheduling/time/clock-in', authenticateToken, (req, res) => res.json({ success: true, clocked_in_at: new Date().toISOString() }));
app.post('/api/scheduling/time/clock-out', authenticateToken, (req, res) => res.json({ success: true, clocked_out_at: new Date().toISOString() }));
app.get('/api/loss-prevention/alerts', authenticateToken, (req, res) => res.json({ alerts: [] }));
app.get('/api/audit/suspicious-activity', authenticateToken, (req, res) => res.json({ activities: [] }));

// ─── Module Routes (conditionally registered) ───────────────────────────────

if (posRoutes) {
  app.use('/api/pos',
    authenticateToken,
    requireModule('pos'),
    auditMiddleware,
    posRoutes
  );
  console.log('  ✅ POS module (Checkout Charlie) — ACTIVE');
} else {
  console.log('  ⬜ POS module (Checkout Charlie) — disabled');
}

if (payrollRoutes) {
  // SEAN × Payroll integration (mount BEFORE generic payroll so /api/payroll/sean/* matches first)
  if (isModuleEnabled('sean')) {
    const seanPayrollRoutes = require('./modules/payroll/routes/sean-integration');
    app.use('/api/payroll/sean',
      authenticateToken,
      requireModule('payroll'),
      seanPayrollRoutes
    );
    console.log('  🧠 SEAN × Payroll intelligence — ACTIVE');
  }

  app.use('/api/payroll',
    authenticateToken,
    requireModule('payroll'),
    auditMiddleware,
    payrollRoutes
  );
  console.log('  ✅ Payroll module (Lorenco Paytime) — ACTIVE');
} else {
  console.log('  ⬜ Payroll module (Lorenco Paytime) — disabled');
}

if (accountingRoutes) {
  // Lorenco Accounting handles its own audit logging via AuditLogger service
  app.use('/api/accounting',
    authenticateToken,
    requireModule('accounting'),
    accountingRoutes
  );
  console.log('  ✅ Accounting module (Lorenco Accounting) — ACTIVE');
} else {
  console.log('  ⬜ Accounting module (Lorenco Accounting) — disabled');
}

if (seanRoutes) {
  app.use('/api/sean',
    authenticateToken,
    requireModule('sean'),
    seanRoutes
  );
  console.log('  ✅ SEAN AI module — ACTIVE');
} else {
  console.log('  ⬜ SEAN AI module — disabled');
}

// Paytime Sean Chat (SEVCO Phase 2) — superuser-only, deliberately outside
// backend/modules/payroll/** so it is not covered by that CRITICAL protected
// glob; requireSuperAdmin is applied inside paytimeChatRoutes itself.
app.use('/api/paytime-chat', authenticateToken, requireCompany, paytimeChatRoutes);

if (interCompanyRoutes) {
  app.use('/api/inter-company',
    authenticateToken,
    requireModule('sean'),
    interCompanyRoutes
  );
  console.log('  ✅ Inter-Company Invoice Sync — ACTIVE');
} else {
  console.log('  ⬜ Inter-Company Invoice Sync — disabled');
}

if (coachingRoutes) {
  app.use('/api/coaching', coachingRoutes);
  console.log('  ✅ Coaching module — ACTIVE (set COACHING_DATABASE_URL for DB operations)');
} else {
  console.log('  ⚠️  Coaching module — failed to load (check server startup logs)');
}

if (inventoryRoutes) {
  app.use('/api/inventory',
    authenticateToken,
    requireCompany,              // Codebox 11: block all inventory access without company context
    requireModule('inventory'),
    auditMiddleware,
    inventoryRoutes
  );
  console.log('  ✅ Inventory module (Lorenco Storehouse) — ACTIVE');
} else {
  console.log('  ⬜ Inventory module (Lorenco Storehouse) — disabled');
}

if (practiceRoutes) {
  app.use('/api/practice',
    authenticateToken,
    requireModule('practice'),
    auditMiddleware,
    practiceRoutes
  );
  console.log('  ✅ Practice module (Lorenco Practice) — ACTIVE');
  // Firmflow Client Portal add-on (2026-12-04) — PUBLIC, token-gated, NO authenticateToken,
  // own rate limits. Company + client come only from the token; add-on checked per request.
  const { portalViewLimiter, portalUploadLimiter } = require('./modules/practice/client-portal/rateLimits');
  app.use('/api/portal/public/:token/upload', portalUploadLimiter);
  app.use('/api/portal/public', portalViewLimiter, require('./modules/practice/client-portal/public'));
} else {
  console.log('  ⬜ Practice module (Lorenco Practice) — disabled');
}

// Commander — full functional copy of Firmflow, being adapted for international
// companies (2026-09-12). active: true (hardcoded in config/modules.js, not env-
// gated) so it works immediately for super-admin testing; NOT enabled on any
// company's modules_enabled, so requireModule('commander')'s company-level check
// blocks every non-super-admin — the existing super-admin bypass already built
// into requireModule()/companyHasModule() (CLAUDE.md Rule F1) is what makes this
// reachable at all right now.
if (commanderRoutes) {
  app.use('/api/commander',
    authenticateToken,
    requireModule('commander'),
    auditMiddleware,
    commanderRoutes
  );
  console.log('  ✅ Commander module (international Firmflow adaptation) — ACTIVE (super-admin only, no company opted in)');
} else {
  console.log('  ⬜ Commander module (international Firmflow adaptation) — disabled');
}

// Collector: two SEPARATE mounts. The staff side gets the normal
// authenticateToken/requireModule/auditMiddleware chain, exactly like every
// other module. The public upload portal is mounted on its own path with
// its OWN rate limiter and NO authenticateToken at all — it must be reachable
// by a client with no account/login, and must never accidentally inherit the
// staff auth chain. Keeping these as two distinct app.use() calls (rather
// than one router with an internal auth branch) makes that separation
// visible at the server.js level, not just inside the module.
if (collectorRoutes) {
  app.use('/api/collector',
    authenticateToken,
    requireModule('collector'),
    auditMiddleware,
    collectorRoutes
  );
  console.log('  ✅ Collector module (Smart Client Document Collector) — ACTIVE');
} else {
  console.log('  ⬜ Collector module (Smart Client Document Collector) — disabled');
}
if (collectorPublicRoutes) {
  const { collectorPublicViewLimiter, collectorPublicUploadLimiter } = require('./modules/collector/services/rateLimits');
  app.use('/api/collector/public/:token/upload', collectorPublicUploadLimiter);
  app.use('/api/collector/public', collectorPublicViewLimiter, collectorPublicRoutes);
  console.log('  ✅ Collector public upload portal — ACTIVE (no authentication, token-gated)');
}

// Slip Capture (2026-10-19) — phone-first slip/invoice photo archive.
if (slipsRoutes) {
  app.use('/api/slips',
    authenticateToken,
    requireModule('slips'),
    auditMiddleware,
    slipsRoutes
  );
  console.log('  ✅ Slips module (Slip Capture) — ACTIVE');
} else {
  console.log('  ⬜ Slips module (Slip Capture) — disabled');
}

// Insights (2026-11-11) — read-only owner dashboard (Leo financials + Charlie sales).
if (insightsRoutes) {
  app.use('/api/insights',
    authenticateToken,
    requireModule('insights'),
    auditMiddleware,
    insightsRoutes
  );
  console.log('  ✅ Insights module (owner reporting) — ACTIVE');
} else {
  console.log('  ⬜ Insights module (owner reporting) — disabled');
}

// HR (2026-12-01) — employee records next to Paytime (reads employees/leave, own hr_* tables).
if (hrRoutes) {
  app.use('/api/hr',
    authenticateToken,
    requireModule('hr'),
    auditMiddleware,
    hrRoutes
  );
  console.log('  ✅ HR module — ACTIVE');
} else {
  console.log('  ⬜ HR module — disabled');
}

// Assets (2026-12-01) — asset & fleet register (renewals, services, odometer, fuel, documents).
if (assetsRoutes) {
  app.use('/api/assets',
    authenticateToken,
    requireModule('assets'),
    auditMiddleware,
    assetsRoutes
  );
  console.log('  ✅ Assets module — ACTIVE');
} else {
  console.log('  ⬜ Assets module — disabled');
}


// ─── Static File Serving ─────────────────────────────────────────────────────

const ecosystemFrontendPath = path.join(__dirname, '..', 'frontend-ecosystem');
const posFrontendPath       = path.join(__dirname, '..', 'frontend-pos');
const payrollFrontendPath   = path.join(__dirname, '..', 'frontend-payroll');
const seanFrontendPath      = path.join(__dirname, '..', 'frontend-sean');
const accountingFrontendPath = path.join(__dirname, '..', 'frontend-accounting');
const coachingFrontendPath  = path.join(__dirname, '..', 'frontend-coaching');
const inventoryFrontendPath = path.join(__dirname, 'frontend-inventory'); // inside backend/ — guaranteed copy by any Node.js Dockerfile
const practiceFrontendPath  = path.join(__dirname, 'frontend-practice');  // inside backend/ — guaranteed copy by any Node.js Dockerfile
const commanderFrontendPath = path.join(__dirname, 'frontend-commander'); // inside backend/ — guaranteed copy by any Node.js Dockerfile
const collectorFrontendPath       = path.join(__dirname, 'frontend-collector');        // staff-facing, authenticated
const collectorPublicFrontendPath = path.join(__dirname, 'frontend-collector-public'); // client-facing, NO authentication
const slipsFrontendPath           = path.join(__dirname, 'frontend-slips');            // phone-first PWA, own login
const insightsFrontendPath        = path.join(__dirname, 'frontend-insights');         // owner dashboard, token from dashboard SSO
const hrFrontendPath              = path.join(__dirname, 'frontend-hr');               // HR app, token from dashboard SSO
const assetsFrontendPath          = path.join(__dirname, 'frontend-assets');           // Assets app, token from dashboard SSO

// ── Cache-Control helper ──────────────────────────────────────────────────────
// HTML files: never cache — browser must always revalidate on navigation.
// Other assets (CSS, JS, images): short cache (1 hour) with ETag for efficiency.
// This ensures users always get fresh HTML after a deployment without needing
// to manually clear cache or hard-refresh.
const staticOptions = {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    } else {
      // Assets without build-time hashes: 1 hour cache with ETag revalidation
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  }
};

// POS-only: non-HTML assets must revalidate on every request (no 1-hour window).
// Root cause of the recurring Discount-block regression (2026-08-02 fix,
// frontend-pos/css/dark-theme.css): the 1-hour Cache-Control let the browser's
// HTTP disk cache serve stale CSS bytes to the service worker's background
// "revalidation" fetch (which isn't cache-busted), silently re-persisting old
// CSS into Cache Storage after the PWA restarted. Scoped to /pos only — every
// other app (Payroll included) keeps the original staticOptions untouched.
const posStaticOptions = {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
};

// Helper: send an HTML file with no-cache headers (for named route sendFile calls)
function sendHtml(res, filePath) {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(filePath);
}

// ── Service Worker dynamic serving ───────────────────────────────────────────
// Service worker files are served with BUILD_VERSION injected.
// The __BUILD_VERSION__ placeholder in each SW file is replaced at request time
// with the running BUILD_VERSION string. This guarantees the SW file bytes change
// on every new deployment — the browser detects this and triggers the SW update
// lifecycle (install → waiting → activate), invalidating stale caches.
// These routes MUST be registered before express.static for the same path.
function serveSW(res, swPath) {
  try {
    const content = fs.readFileSync(swPath, 'utf8').replace(/__BUILD_VERSION__/g, BUILD_VERSION);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.send(content);
  } catch (err) {
    console.warn('[SW] Service worker file not found:', swPath);
    res.status(404).send('// Service worker not found');
  }
}
app.get('/pos/service-worker.js',     (req, res) => serveSW(res, path.join(posFrontendPath,     'service-worker.js')));
app.get('/payroll/service-worker.js', (req, res) => serveSW(res, path.join(payrollFrontendPath, 'service-worker.js')));
app.get('/slips/service-worker.js',   (req, res) => serveSW(res, path.join(slipsFrontendPath,   'service-worker.js')));

// ── Ecosystem frontend (dashboard, admin, login) ──────────────────────────────
app.use('/dashboard',    express.static(ecosystemFrontendPath, staticOptions));
app.get('/dashboard',    (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'dashboard.html')));
app.use('/dashboard-v2', express.static(ecosystemFrontendPath, staticOptions));
app.get('/dashboard-v2', (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'dashboard-v2.html')));

app.get('/admin',     (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'admin.html')));
app.get('/sevco',     (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'sevco.html')));
app.get('/qa-hub',    (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'ecosystem-qa-hub.html')));
app.get('/client/:id', (req, res) => sendHtml(res, path.join(ecosystemFrontendPath, 'client-detail.html')));

// ── App frontends ─────────────────────────────────────────────────────────────
app.use('/pos',        express.static(posFrontendPath,       posStaticOptions));
app.use('/payroll',    express.static(payrollFrontendPath,   staticOptions));
app.use('/sean',       express.static(seanFrontendPath,      staticOptions));
// Leo: non-HTML assets revalidate on every load (ETag → 304, cheap), like /pos.
// 2026-12-10: with the 1-hour cache a user kept the OLD js/navigation.js after a
// deploy, so the "customers & suppliers only" menu (migration 217) did not apply
// until Ctrl+F5. Scoped to /accounting only.
app.use('/accounting', express.static(accountingFrontendPath, posStaticOptions));
app.use('/coaching',   express.static(coachingFrontendPath,  staticOptions));

// Coaching: multi-page app (has login.html, index.html, admin.html, etc.)
app.get('/coaching', (req, res) => {
  sendHtml(res, path.join(coachingFrontendPath, 'login.html'));
});
app.get('/coaching/*', (req, res) => {
  const requestedFile = req.path.replace('/coaching/', '');
  const filePath = path.join(coachingFrontendPath, requestedFile);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return sendHtml(res, filePath);
  }
  if (fs.existsSync(filePath + '.html')) {
    return sendHtml(res, filePath + '.html');
  }
  sendHtml(res, path.join(coachingFrontendPath, 'index.html'));
});

// SPA / MPA fallbacks — always served with no-cache headers
app.get('/pos/*', (req, res) => {
  const indexPath = path.join(posFrontendPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    sendHtml(res, indexPath);
  } else {
    res.status(404).json({ error: 'POS frontend not found' });
  }
});

app.get('/payroll/*', (req, res) => {
  const indexPath = path.join(payrollFrontendPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    sendHtml(res, indexPath);
  } else {
    res.status(404).json({ error: 'Payroll frontend not found' });
  }
});

app.get('/sean/*', (req, res) => {
  const indexPath = path.join(seanFrontendPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    sendHtml(res, indexPath);
  } else {
    res.status(404).json({ error: 'SEAN frontend not found' });
  }
});

// Inventory frontend — frontend-inventory/ is inside backend/ so it is always
// copied regardless of whether Zeabur uses our Dockerfile or auto-generates one.
app.use('/inventory', express.static(inventoryFrontendPath, staticOptions));
app.get('/inventory',  (req, res) => {
  const filePath = path.join(__dirname, 'frontend-inventory', 'index.html');
  res.sendFile(filePath, (err) => {
    if (err) {
      console.error('[inventory] sendFile error:', err.message, '| path:', filePath);
      res.status(500).json({ error: 'Inventory frontend not found', path: filePath });
    }
  });
});
app.get('/inventory/', (req, res) => {
  const filePath = path.join(__dirname, 'frontend-inventory', 'index.html');
  res.sendFile(filePath, (err) => {
    if (err) {
      console.error('[inventory] sendFile error:', err.message, '| path:', filePath);
      res.status(500).json({ error: 'Inventory frontend not found', path: filePath });
    }
  });
});
app.get('/inventory/*', (req, res) => {
  const filePath = path.join(__dirname, 'frontend-inventory', 'index.html');
  res.sendFile(filePath, (err) => {
    if (err) {
      console.error('[inventory] sendFile error:', err.message, '| path:', filePath);
      res.status(500).json({ error: 'Inventory frontend not found', path: filePath });
    }
  });
});

// Practice frontend — multi-page app (clients.html, tasks.html, deadlines.html, etc.)
app.use('/practice', express.static(practiceFrontendPath, staticOptions));
app.get('/practice', (req, res) => {
  const indexPath = path.join(practiceFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[practice] GET /practice sendFile error:', err.message, '| path:', indexPath, '| practiceFrontendPath exists:', fs.existsSync(practiceFrontendPath));
      res.status(500).json({ error: 'Practice frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});
app.get('/practice/*', (req, res) => {
  const requestedFile = req.path.replace('/practice/', '');
  const filePath = path.join(practiceFrontendPath, requestedFile);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return sendHtml(res, filePath);
  }
  if (fs.existsSync(filePath + '.html')) {
    return sendHtml(res, filePath + '.html');
  }
  const indexPath = path.join(practiceFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[practice] GET /practice/* sendFile error:', err.message, '| path:', indexPath);
      res.status(500).json({ error: 'Practice frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});

// Commander frontend — full functional copy of Firmflow's multi-page app,
// being adapted for international companies. Same static-serving pattern.
app.use('/commander', express.static(commanderFrontendPath, staticOptions));
app.get('/commander', (req, res) => {
  const indexPath = path.join(commanderFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[commander] GET /commander sendFile error:', err.message, '| path:', indexPath, '| commanderFrontendPath exists:', fs.existsSync(commanderFrontendPath));
      res.status(500).json({ error: 'Commander frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});
app.get('/commander/*', (req, res) => {
  const requestedFile = req.path.replace('/commander/', '');
  const filePath = path.join(commanderFrontendPath, requestedFile);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return sendHtml(res, filePath);
  }
  if (fs.existsSync(filePath + '.html')) {
    return sendHtml(res, filePath + '.html');
  }
  const indexPath = path.join(commanderFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[commander] GET /commander/* sendFile error:', err.message, '| path:', indexPath);
      res.status(500).json({ error: 'Commander frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});

// Collector — staff-facing frontend (authenticated, same pattern as Practice/
// Commander above). The API underneath is auth-gated; this static layer just
// serves the HTML/JS like every other frontend-* directory in this repo.
app.use('/collector', express.static(collectorFrontendPath, staticOptions));
app.get('/collector', (req, res) => {
  const indexPath = path.join(collectorFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[collector] GET /collector sendFile error:', err.message, '| path:', indexPath);
      res.status(500).json({ error: 'Collector frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});
app.get('/collector/*', (req, res) => {
  const requestedFile = req.path.replace('/collector/', '');
  const filePath = path.join(collectorFrontendPath, requestedFile);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return sendHtml(res, filePath);
  }
  if (fs.existsSync(filePath + '.html')) {
    return sendHtml(res, filePath + '.html');
  }
  const indexPath = path.join(collectorFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[collector] GET /collector/* sendFile error:', err.message, '| path:', indexPath);
      res.status(500).json({ error: 'Collector frontend unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});

// Collector — PUBLIC client-facing upload page. Deliberately NO
// authenticateToken anywhere in this chain (auth in this codebase lives at
// the API layer, not the static layer — same as every other frontend-*
// mount above). The token itself lives only in the URL; per CLAUDE.md Part D
// the page must never persist it or any checklist/document data to
// localStorage/sessionStorage/indexedDB — see frontend-collector-public/index.html.
app.use('/collect', express.static(collectorPublicFrontendPath, staticOptions));
app.get('/collect/:token', (req, res) => {
  const indexPath = path.join(collectorPublicFrontendPath, 'index.html');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(indexPath, (err) => {
    if (err) {
      console.error('[collector-public] GET /collect/:token sendFile error:', err.message, '| path:', indexPath);
      res.status(500).json({ error: 'Upload page unavailable', detail: err.message, resolvedPath: indexPath });
    }
  });
});

// Firmflow Client Portal — PUBLIC client upload page (2026-12-04). No auth at the static
// layer (the token in the URL is checked by the API); per CLAUDE.md Part D the page keeps
// nothing in browser storage.
const portalPublicFrontendPath = path.join(__dirname, 'frontend-portal');
app.use('/portal', express.static(portalPublicFrontendPath, staticOptions));
app.get('/portal/:token', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.sendFile(path.join(portalPublicFrontendPath, 'index.html'), err => {
    if (err) { console.error('[client-portal] GET /portal/:token sendFile error:', err.message); res.status(500).end(); }
  });
});

// Slip Capture — single-page, installable PWA. Auth lives at the API layer
// (/api/slips); the page has its own login so it also works when opened
// from a phone's home screen, where the dashboard's SSO token isn't present.
app.use('/slips', express.static(slipsFrontendPath, staticOptions));
app.get(['/slips', '/slips/*'], (req, res) => sendHtml(res, path.join(slipsFrontendPath, 'index.html')));

// Insights — single-page owner dashboard. Auth at the API layer (/api/insights);
// the page picks up the 'insights_token' the Eco dashboard's SSO launch stores.
app.use('/insights', express.static(insightsFrontendPath, staticOptions));
app.get(['/insights', '/insights/*'], (req, res) => sendHtml(res, path.join(insightsFrontendPath, 'index.html')));

// HR — single-page app. Auth at the API layer (/api/hr); the page picks up the
// 'hr_token' the Eco dashboard's SSO launch stores.
app.use('/hr', express.static(hrFrontendPath, staticOptions));
app.get(['/hr', '/hr/*'], (req, res) => sendHtml(res, path.join(hrFrontendPath, 'index.html')));

// Assets — single-page app. Auth at the API layer (/api/assets); the page picks
// up the 'assets_token' the Eco dashboard's SSO launch stores.
app.use('/assets', express.static(assetsFrontendPath, staticOptions));
app.get(['/assets', '/assets/*'], (req, res) => sendHtml(res, path.join(assetsFrontendPath, 'index.html')));

// Accounting: multi-page frontend (30+ HTML pages)
app.get('/accounting', (req, res) => {
  sendHtml(res, path.join(accountingFrontendPath, 'dashboard.html'));
});
app.get('/accounting/*', (req, res) => {
  const requestedFile = req.path.replace('/accounting/', '');
  const filePath = path.join(accountingFrontendPath, requestedFile);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return sendHtml(res, filePath);
  }
  if (fs.existsSync(filePath + '.html')) {
    return sendHtml(res, filePath + '.html');
  }
  sendHtml(res, path.join(accountingFrontendPath, 'dashboard.html'));
});

// ─── Root — Ecosystem Login Page ─────────────────────────────────────────────
app.get('/', (req, res) => {
  sendHtml(res, path.join(ecosystemFrontendPath, 'login.html'));
});

// ─── 404 Handler ─────────────────────────────────────────────────────────────
app.use('/api/*', (req, res) => {
  res.status(404).json({
    error: 'Endpoint not found',
    path: req.originalUrl,
    method: req.method,
    hint: 'Check /api/health for available modules and /api/modules for module status'
  });
});

// ─── Global Error Handler ────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  // CORS error
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'CORS: Origin not allowed' });
  }

  // JWT errors
  if (err.name === 'JsonWebTokenError') {
    return res.status(401).json({ error: 'Invalid token' });
  }
  if (err.name === 'TokenExpiredError') {
    return res.status(401).json({ error: 'Token expired' });
  }

  // Log unexpected errors
  console.error('❌ Unhandled error:', {
    message: err.message,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
    path: req.originalUrl,
    method: req.method,
    userId: req.userId || 'unauthenticated'
  });

  res.status(err.status || 500).json({
    error: process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : err.message,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// ─── Graceful Shutdown ───────────────────────────────────────────────────────
function gracefulShutdown(signal) {
  console.log(`\n🛑 Received ${signal}. Shutting down gracefully...`);
  server.close(() => {
    console.log('👋 Server closed. Goodbye.');
    process.exit(0);
  });
  // Force close after 10s
  setTimeout(() => {
    console.error('⚠️  Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

// ─── Start Server ────────────────────────────────────────────────────────────
let server;

async function start() {
  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log('║        ACCOUNTING ECOSYSTEM — Starting Server           ║');
  console.log('╚══════════════════════════════════════════════════════════╝\n');

  // 0. Security guard — reject default JWT_SECRET in production
  const { JWT_SECRET } = require('./middleware/auth');
  if (process.env.NODE_ENV === 'production' && JWT_SECRET === 'change-this-secret') {
    console.error('❌ FATAL SECURITY ERROR: JWT_SECRET is set to the default value.');
    console.error('   Anyone can forge authentication tokens with this key.');
    console.error('   Set a strong JWT_SECRET environment variable before deploying.');
    process.exit(1);
  }
  if (JWT_SECRET === 'change-this-secret') {
    console.warn('⚠️  WARNING: JWT_SECRET is using the insecure default value.');
    console.warn('   Set JWT_SECRET in your .env file before deploying to production.\n');
  }

  // 0b. Open the port first (startup gate above answers /api/* with 503 until ready),
  //     so the host's port scan never times out on the slow startup work below.
  server = app.listen(PORT, () => {
    console.log(`🔓 Port ${PORT} open — finishing startup (API answers "starting" until ready)…`);
  });
  server.on('error', (err) => {
    console.error('❌ Could not open the port:', err.message);
    process.exit(1);
  });

  // 1. Test database connection (retries up to 5 times)
  console.log('🔌 Connecting to Supabase...');
  const connected = await checkConnection(5, 3000);
  if (!connected) {
    console.error('❌ Could not reach Supabase after multiple attempts.');
    console.error('   Check SUPABASE_URL and SUPABASE_SERVICE_KEY in your environment/Zeabur Variables.');
    console.error('   If running in production the server will abort to avoid running in a degraded state.');
    // In production, fail-fast so deployments do not silently run without DB connectivity.
    if (process.env.NODE_ENV === 'production') {
      console.error('❌ Production environment detected and Supabase is unreachable — aborting startup.');
      process.exit(1);
    }
    console.warn('⚠️  Starting in degraded mode (non-production). DB-dependent routes will fail until connection is restored.');
  } else {
    console.log('✅ Supabase connection verified\n');

    // 2. Ensure default company exists (Bug Fix #1)
    await ensureDefaultCompany();

    // 3. Seed master admin if no users exist; always ensure additional users exist
    const { seedMasterAdmin, seedAdditionalUsers, forceResetMasterAdmin } = require('./config/seed');
    await forceResetMasterAdmin(supabase); // no-op unless FORCE_RESET_ADMIN=true
    await seedMasterAdmin(supabase);
    await seedAdditionalUsers(supabase);

    // 4. Auto-migrate accounting tables (runs on every startup, safe — uses IF NOT EXISTS)
    if (accountingRoutes) {
      try {
        const { ensureAccountingSchema } = require('./config/accounting-schema');
        const accountingDb = require('./modules/accounting/config/database');
        await ensureAccountingSchema(accountingDb.pool);
      } catch (migErr) {
        console.warn('  ⚠️  Accounting schema migration skipped:', migErr.message);
        console.warn('     Set ACCOUNTING_DATABASE_URL (Supabase direct connection) to enable auto-migration.');
      }
    }

    // 4b. Auto-migrate payroll tables (runs on every startup, safe — uses IF NOT EXISTS)
    if (payrollRoutes) {
      try {
        const { ensurePayrollSchema } = require('./config/payroll-schema');
        const accountingDb = require('./modules/accounting/config/database');
        await ensurePayrollSchema(accountingDb.pool);
      } catch (migErr) {
        console.warn('  ⚠️  Payroll schema migration skipped:', migErr.message);
        console.warn('     Set DATABASE_URL (Supabase direct connection string, port 5432) to enable auto-migration.');
      }
    }

    // 4c. Auto-migrate POS tables (runs on every startup, safe — uses IF NOT EXISTS)
    try {
      const { ensurePosSchema } = require('./config/pos-schema');
      const accountingDb = require('./modules/accounting/config/database');
      await ensurePosSchema(accountingDb.pool);
    } catch (migErr) {
      console.warn('  ⚠️  POS schema migration skipped:', migErr.message);
      console.warn('     Set DATABASE_URL (Supabase direct connection string, port 5432) to enable auto-migration.');
    }

    // 4d. Auto-migrate feature flags table (runs on every startup, safe — uses IF NOT EXISTS)
    try {
      const { ensureFeatureFlagsSchema } = require('./config/feature-flags-schema');
      await ensureFeatureFlagsSchema(supabase);
    } catch (migErr) {
      console.warn('  ⚠️  Feature flags schema migration skipped:', migErr.message);
    }

    // 4e. Sean coaching schema probe — warns if coaching tables or has_coaching_access column missing
    try {
      const { ensureSeanSchema } = require('./config/sean-schema');
      await ensureSeanSchema(supabase);
    } catch (migErr) {
      console.warn('  ⚠️  Sean coaching schema probe failed:', migErr.message);
    }

    // 4f. Auto-migrate auth tables (password_reset_tokens, etc.)
    try {
      const { ensureAuthSchema } = require('./config/auth-schema');
      const accountingDb = require('./modules/accounting/config/database');
      await ensureAuthSchema(accountingDb.pool);
    } catch (migErr) {
      console.warn('  ⚠️  Auth schema migration skipped:', migErr.message);
      console.warn('     Set DATABASE_URL (Supabase direct connection string, port 5432) to enable auto-migration.');
    }
  }

  // 4. Display module status
  console.log('📦 Module Status:');
  // Module loading messages already printed above during route registration

  // 4f2. Configuration report — prints ✅/❌ for the accounting DB pool and
  // email into the hosting logs, so a missing/wrong variable is visible at
  // every deploy (never prints a secret).
  try {
    await require('./config/runtimeChecks').logStartupConfigReport();
  } catch (cfgErr) {
    console.warn('  ⚠️  Configuration check failed to run:', cfgErr.message);
  }

  // 4g. Ledger Leo monthly billing plans (migration 178) — hourly runner that
  // creates, posts and emails due monthly instalments. Advisory-locked, so it
  // is safe with several instances. RECURRING_INVOICES_SCHEDULER=off disables it.
  if (accountingRoutes && connected) {
    try {
      require('./modules/accounting/services/recurringInvoiceService').startRecurringInvoiceScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Recurring invoice scheduler not started:', schedErr.message);
    }
  }

  // 4h. App subscriptions (migration 179) — hourly runner that switches off
  // apps a client cancelled once their next billing date arrives. Each row is
  // claimed with a conditional update, so several instances are safe.
  // APP_SUBSCRIPTION_SCHEDULER=off disables it.
  if (connected) {
    try {
      require('./shared/services/appSubscriptions').startAppSubscriptionScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  App subscription scheduler not started:', schedErr.message);
    }
  }

  // 4i. Eco billing (migration 180) — every 15 min keeps the Leo customers in
  // Lorenco's billing company (40) in step with the Eco's company data.
  // ECO_BILLING_SYNC=off disables it.
  if (connected) {
    try {
      require('./shared/services/ecoBilling').startEcoBillingScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Eco billing sync not started:', schedErr.message);
    }
  }

  // 4j. Assets (migration 194) — hourly: post due depreciation months + pending
  // disposals to Ledger Leo (advisory-locked per company, unique run/entry
  // indexes as backstop; ASSET_DEPRECIATION_SCHEDULER=off disables it), and the
  // opt-in expiry reminder e-mails from 07:00 SAST (EXPIRY_REMINDER_SCHEDULER=off).
  // 4j-bis. Stockton → Leo (migration 212) — hourly: one DRAFT journal per finished
  // day per company that switched the link on (STOCKTON_LEO_SCHEDULER=off disables it).
  if (inventoryRoutes && connected) {
    try {
      require('./modules/inventory/services/leoLinkService').startLeoLinkScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Stockton → Leo scheduler not started:', schedErr.message);
    }
  }

  if (assetsRoutes && connected) {
    try {
      require('./modules/assets/services/depreciationRunner').startDepreciationScheduler();
      require('./modules/assets/services/reminderService').startReminderScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Asset schedulers not started:', schedErr.message);
    }
  }

  // 4k. Insights KPI alerts (migration 198) — hourly; opt-in per company, the
  // previous month is evaluated once from the company's alert day, 07:00 SAST
  // (INSIGHTS_KPI_ALERT_SCHEDULER=off disables it).
  if (connected) {
    try {
      require('./modules/insights/services/kpiAlertService').startKpiAlertScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Insights KPI alert scheduler not started:', schedErr.message);
    }
  }

  // 4l. Insights low-cash e-mail (migration 201) — hourly; opt-in per company (minimum cash set),
  // one evaluation per company per week from Monday 07:00 SAST (INSIGHTS_CASH_ALERT_SCHEDULER=off disables it).
  if (connected) {
    try {
      require('./modules/insights/services/forecastAlertService').startForecastAlertScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  Insights low-cash scheduler not started:', schedErr.message);
    }
  }

  // 4m. Paytime UIF declaration replies (migration 039) — reads the dedicated reply mailbox over
  // IMAP every UIF_IMAP_POLL_MINUTES (default 15); does nothing until UIF_IMAP_* is set.
  if (connected) {
    try {
      require('./modules/payroll/services/uifSubmission').startUifReplyScheduler();
    } catch (schedErr) {
      console.warn('  ⚠️  UIF reply mailbox scheduler not started:', schedErr.message);
    }
  }

  // 5. Startup work done — let API traffic through (the port has been open since step 0b).
  appReady = true;
  {
    console.log(`\n🚀 Server running on http://localhost:${PORT}`);
    console.log(`   ─── Ecosystem ───`);
    console.log(`   🌐 Login:      http://localhost:${PORT}/`);
    console.log(`   📊 Dashboard:  http://localhost:${PORT}/dashboard`);
    console.log(`   🛡️  Admin:      http://localhost:${PORT}/admin`);
    console.log(`   ─── APIs ───`);
    console.log(`   Health check:  http://localhost:${PORT}/api/health`);
    console.log(`   Module status: http://localhost:${PORT}/api/modules`);
    console.log(`   SSO Launch:    POST /api/auth/sso-launch`);
    console.log(`   ─── App Frontends ───`);
    if (posRoutes) {
      console.log(`   POS frontend:  http://localhost:${PORT}/pos`);
    }
    if (payrollRoutes) {
      console.log(`   Payroll frontend: http://localhost:${PORT}/payroll`);
    }
    if (seanRoutes) {
      console.log(`   SEAN AI frontend: http://localhost:${PORT}/sean`);
      console.log(`   SEAN Import API:  POST /api/sean/import/upload`);
    }
    if (interCompanyRoutes) {
      console.log(`   Inter-Company API: /api/inter-company/*`);
    }
    if (accountingRoutes) {
      console.log(`   Accounting frontend: http://localhost:${PORT}/accounting`);
    }
    if (coachingRoutes) {
      console.log(`   Coaching frontend: http://localhost:${PORT}/coaching`);
    }
    console.log(`\n   Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`   Database:    Supabase`);
    console.log('─'.repeat(58) + '\n');
  }

  // Handle graceful shutdown
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

start().catch(err => {
  console.error('❌ Failed to start server:', err);
  process.exit(1);
});

module.exports = app;
