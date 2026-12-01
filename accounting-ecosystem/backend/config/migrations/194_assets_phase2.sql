-- ============================================================================
-- Migration 194: Assets Phase 2 — Leo depreciation + disposal, Stockton parts,
-- expiry reminder e-mails
-- ============================================================================
-- Decisions (Ruan, 2026-12-01): depreciation journals are POSTED automatically
-- to Ledger Leo; only depreciation + disposal are posted (purchases and running
-- costs already reach Leo via bank / supplier invoices); straight-line with
-- SARS wear-and-tear periods as editable defaults, reducing balance optional.
--
-- Double-posting protection (DB-enforced):
--   * asset_depreciation_runs: one live run per company per month
--   * asset_depreciation_entries: one live entry per asset per month
--   * the runner also holds a Postgres advisory lock
-- Journals reversed in Leo are detected; their entries become 'reversed' and
-- that month can be run again.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

-- ── Asset: depreciation settings + Leo links + disposal posting state ───────
ALTER TABLE assets ADD COLUMN IF NOT EXISTS depreciation_method TEXT NOT NULL DEFAULT 'none';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS useful_life_months INTEGER NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS reducing_rate_pct NUMERIC(6,2) NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS residual_value NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS depreciation_start_date DATE NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS opening_accumulated_depreciation NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS opening_as_of_date DATE NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS leo_asset_account_id INTEGER NULL REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS leo_accum_account_id INTEGER NULL REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS leo_expense_account_id INTEGER NULL REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS disposal_status TEXT NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS disposal_journal_id INTEGER NULL REFERENCES journals(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS disposal_error TEXT NULL;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS disposal_posted_at TIMESTAMPTZ NULL;

DO $$ BEGIN
  ALTER TABLE assets ADD CONSTRAINT assets_depreciation_method_chk
    CHECK (depreciation_method IN ('none','straight_line','reducing_balance'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE assets ADD CONSTRAINT assets_depreciation_values_chk CHECK (
    (useful_life_months IS NULL OR useful_life_months BETWEEN 1 AND 1200)
    AND (reducing_rate_pct IS NULL OR (reducing_rate_pct > 0 AND reducing_rate_pct <= 100))
    AND residual_value >= 0 AND opening_accumulated_depreciation >= 0
    AND (depreciation_method <> 'straight_line' OR useful_life_months IS NOT NULL)
    AND (depreciation_method <> 'reducing_balance' OR reducing_rate_pct IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE assets ADD CONSTRAINT assets_disposal_status_chk
    CHECK (disposal_status IS NULL OR disposal_status IN ('pending','posted','failed','not_linked'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── Per-company settings ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS asset_settings (
  company_id                     INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  auto_depreciation              BOOLEAN NOT NULL DEFAULT TRUE,
  disposal_clearing_account_id   INTEGER NULL REFERENCES accounts(id) ON DELETE SET NULL,
  disposal_gain_loss_account_id  INTEGER NULL REFERENCES accounts(id) ON DELETE SET NULL,
  -- Expiry reminder e-mails are OPT-IN (no surprise e-mails to clients on deploy)
  reminders_enabled              BOOLEAN NOT NULL DEFAULT FALSE,
  reminder_recipients            TEXT[] NULL,     -- NULL = the company's owners/administrators
  updated_by_user_id             INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE asset_settings ENABLE ROW LEVEL SECURITY;

-- ── Depreciation runs (one journal per company per month) ───────────────────
CREATE TABLE IF NOT EXISTS asset_depreciation_runs (
  id                  SERIAL PRIMARY KEY,
  company_id          INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  period_key          TEXT NOT NULL CHECK (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status              TEXT NOT NULL CHECK (status IN ('running','posted','failed','cancelled','reversed','empty')),
  journal_id          INTEGER NULL REFERENCES journals(id) ON DELETE SET NULL,
  total               NUMERIC(14,2) NOT NULL DEFAULT 0,
  asset_count         INTEGER NOT NULL DEFAULT 0,
  error               TEXT NULL,
  triggered_by        TEXT NOT NULL DEFAULT 'manual' CHECK (triggered_by IN ('manual','scheduler')),
  created_by_user_id  INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- (No unique index per company+month: an asset added after a month was posted needs a
--  supplementary run for that month. See migration 195.)
CREATE INDEX IF NOT EXISTS idx_asset_dep_runs_company ON asset_depreciation_runs (company_id, period_key DESC);
ALTER TABLE asset_depreciation_runs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS asset_depreciation_entries (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_id      INTEGER NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  run_id        INTEGER NOT NULL REFERENCES asset_depreciation_runs(id) ON DELETE RESTRICT,
  period_key    TEXT NOT NULL CHECK (period_key ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  status        TEXT NOT NULL CHECK (status IN ('pending','posted','reversed','cancelled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_dep_entries_live
  ON asset_depreciation_entries (asset_id, period_key) WHERE status IN ('pending','posted');
CREATE INDEX IF NOT EXISTS idx_asset_dep_entries_asset ON asset_depreciation_entries (company_id, asset_id, period_key);
ALTER TABLE asset_depreciation_entries ENABLE ROW LEVEL SECURITY;

-- ── Stockton parts used on a service ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS asset_service_parts (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_id             INTEGER NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  service_log_id       INTEGER NOT NULL REFERENCES asset_service_logs(id) ON DELETE RESTRICT,
  inventory_item_id    INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  item_name            TEXT NOT NULL,
  quantity             NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
  unit_cost            NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  total_cost           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_cost >= 0),
  status               TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','returned')),
  issue_movement_id    INTEGER NULL,
  return_movement_id   INTEGER NULL,
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  returned_at          TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_service_parts_service ON asset_service_parts (company_id, service_log_id);
CREATE INDEX IF NOT EXISTS idx_asset_service_parts_asset   ON asset_service_parts (company_id, asset_id, status);
ALTER TABLE asset_service_parts ENABLE ROW LEVEL SECURITY;

-- ── Reminder e-mail log (one per company per day) ──────────────────────────
CREATE TABLE IF NOT EXISTS expiry_reminder_log (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sent_on       DATE NOT NULL,
  recipients    TEXT[] NOT NULL,
  item_count    INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('sent','failed')),
  error         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_expiry_reminder_once_a_day
  ON expiry_reminder_log (company_id, sent_on) WHERE status = 'sent';
ALTER TABLE expiry_reminder_log ENABLE ROW LEVEL SECURITY;
