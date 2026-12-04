-- ============================================================================
-- 212 — Stockton → Ledger Leo link (2026-12-04, Ruan: daily journal, drafts)
-- ============================================================================
-- Stockton's stock value never reached the general ledger (QA 2026-09-01 #2).
-- From now on a company can switch the link on: once a day Stockton's movements
-- (stock_valuation_movements, the immutable cost ledger) become ONE DRAFT journal
-- per day in Leo, which the accountant posts there.
--   receipt  : Dr Inventory        / Cr Goods Received Not Invoiced (GRNI)
--   sale     : Dr Cost of sales    / Cr Inventory
--   produce  : issue Dr Cost of sales / Cr Inventory, completion the reverse
--   count / manual / parts : Dr|Cr Stock adjustments / Cr|Dr Inventory
--   transfer between warehouses : no journal (same company, same account)
-- OFF for every company until switched on; only movements after the switch-on
-- moment are posted. Code is in modules/inventory/services/leoLinkService.js.
-- Safe to re-run.
-- ============================================================================

-- 1. Four more account roles (optional — a company without Stockton gets no warning).
ALTER TABLE account_roles DROP CONSTRAINT IF EXISTS account_roles_role_check;
ALTER TABLE account_roles ADD CONSTRAINT account_roles_role_check CHECK (role IN (
  'ar_control', 'ap_control', 'vat_input', 'vat_output', 'retained_earnings',
  'dividends_payable', 'dividends_tax_payable',
  'inventory', 'grni', 'cogs', 'stock_adjustment'
));

-- 2. The switch, per company.
CREATE TABLE IF NOT EXISTS inventory_gl_settings (
  company_id         INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  enabled            BOOLEAN     NOT NULL DEFAULT false,
  start_at           TIMESTAMPTZ,              -- movements at/after this moment are posted
  opening_value      NUMERIC(18,2),            -- Stockton's stock value at start_at (for the opening journal)
  opening_journal_id INTEGER REFERENCES journals(id) ON DELETE SET NULL,
  updated_by         INTEGER REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. One row per journal Stockton created (or tried to).
CREATE TABLE IF NOT EXISTS inventory_gl_runs (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  journal_date   DATE    NOT NULL,
  journal_id     INTEGER REFERENCES journals(id) ON DELETE SET NULL,
  status         TEXT    NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'draft', 'posted', 'reversed', 'cancelled', 'failed', 'no_value')),
  movement_count INTEGER NOT NULL DEFAULT 0,
  total_value    NUMERIC(18,2) NOT NULL DEFAULT 0,
  error          TEXT,
  created_by     INTEGER REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inventory_gl_runs_company ON inventory_gl_runs (company_id, journal_date DESC);

-- 4. Which valuation movement sits in which run. A movement may be in at most ONE
--    live run (the backstop against double posting); a released row (draft deleted
--    or journal reversed in Leo) frees the movement for the next run.
CREATE TABLE IF NOT EXISTS inventory_gl_postings (
  id          SERIAL PRIMARY KEY,
  company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  svm_id      INTEGER NOT NULL REFERENCES stock_valuation_movements(id),
  run_id      INTEGER NOT NULL REFERENCES inventory_gl_runs(id) ON DELETE CASCADE,
  status      TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_gl_postings_live ON inventory_gl_postings (svm_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_inventory_gl_postings_run ON inventory_gl_postings (run_id);
CREATE INDEX IF NOT EXISTS idx_svm_company_created ON stock_valuation_movements (company_id, created_at);
