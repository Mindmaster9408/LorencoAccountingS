-- ============================================================================
-- Migration 193: Assets app (`assets`) — Phase 1 schema
-- ============================================================================
-- New module `assets` (2026-12-01): asset register for vehicles, trailers,
-- equipment and machinery, with renewals (licence disc, roadworthy,
-- insurance…), service schedules + service log, odometer/hours readings,
-- fuel log and documents.
--
-- Deliberately NOT in Phase 1 (follow-ups, see SESSION_HANDOFF_2026-12-01-assets.md):
--   * posting costs / depreciation to Ledger Leo (fixed-asset register)
--   * drawing service parts from Stockton stock
--   * reading Paytime's employee_company_cars fringe benefit
-- The purchase_* fields are kept so the Leo link can be added without a
-- data migration.
--
-- Odometer: asset_meter_readings is the ONE source of truth for the current
-- odometer/hours (view asset_current_meter = latest reading). Fuel and
-- service entries that carry a reading write it there too (app code).
--
-- Multi-tenant: every row has company_id; the API checks the asset belongs to
-- req.companyId. RLS on with NO policies (backend service role only).
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS assets (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_type            TEXT NOT NULL CHECK (asset_type IN (
                          'vehicle','truck','trailer','motorcycle','forklift','machinery',
                          'equipment','generator','it','furniture','other')),
  name                  TEXT NOT NULL CHECK (length(trim(name)) > 0),
  asset_code            TEXT NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','in_repair','out_of_service','disposed','sold')),
  make                  TEXT NULL,
  model                 TEXT NULL,
  model_year            INTEGER NULL CHECK (model_year IS NULL OR (model_year BETWEEN 1900 AND 2100)),
  colour                TEXT NULL,
  serial_number         TEXT NULL,
  registration_number   TEXT NULL,
  vin                   TEXT NULL,
  engine_number         TEXT NULL,
  fuel_type             TEXT NULL CHECK (fuel_type IS NULL OR fuel_type IN ('petrol','diesel','electric','hybrid','lpg','none')),
  meter_unit            TEXT NOT NULL DEFAULT 'km' CHECK (meter_unit IN ('km','hours','none')),
  assigned_employee_id  INTEGER NULL REFERENCES employees(id) ON DELETE SET NULL,
  location              TEXT NULL,
  purchase_date         DATE NULL,
  purchase_cost         NUMERIC(14,2) NULL CHECK (purchase_cost IS NULL OR purchase_cost >= 0),
  supplier_name         TEXT NULL,
  disposed_date         DATE NULL,
  disposal_amount       NUMERIC(14,2) NULL CHECK (disposal_amount IS NULL OR disposal_amount >= 0),
  notes                 TEXT NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT assets_disposed_needs_date CHECK (status NOT IN ('disposed','sold') OR disposed_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_assets_company_status ON assets (company_id, status);
-- One live asset per registration / asset code per company (a sold vehicle's
-- registration may come back on a new asset).
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_company_registration
  ON assets (company_id, upper(registration_number))
  WHERE registration_number IS NOT NULL AND status NOT IN ('disposed','sold');
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_company_code
  ON assets (company_id, upper(asset_code))
  WHERE asset_code IS NOT NULL;
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;

-- ── Documents (same guarantees as hr_documents) ────────────────────────────
CREATE TABLE IF NOT EXISTS asset_documents (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  category              TEXT NOT NULL CHECK (category IN (
                          'registration','licence_disc','roadworthy','insurance','invoice',
                          'service_record','warranty','manual','photo','other')),
  title                 TEXT NOT NULL CHECK (length(trim(title)) > 0),
  note                  TEXT NULL,
  original_filename     TEXT NULL,
  content_type          TEXT NOT NULL,
  file_size_bytes       INTEGER NOT NULL CHECK (file_size_bytes > 0),
  sha256                TEXT NOT NULL,
  storage_bucket        TEXT NOT NULL,
  storage_path          TEXT NOT NULL UNIQUE,
  uploaded_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  removed_at            TIMESTAMPTZ NULL,
  removed_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_documents_asset ON asset_documents (company_id, asset_id, status);
ALTER TABLE asset_documents ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION asset_documents_guard_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id        IS DISTINCT FROM OLD.company_id
  OR NEW.asset_id          IS DISTINCT FROM OLD.asset_id
  OR NEW.storage_bucket    IS DISTINCT FROM OLD.storage_bucket
  OR NEW.storage_path      IS DISTINCT FROM OLD.storage_path
  OR NEW.sha256            IS DISTINCT FROM OLD.sha256
  OR NEW.original_filename IS DISTINCT FROM OLD.original_filename
  OR NEW.content_type      IS DISTINCT FROM OLD.content_type
  OR NEW.file_size_bytes   IS DISTINCT FROM OLD.file_size_bytes THEN
    RAISE EXCEPTION 'asset_documents: the stored file and its owner cannot be changed';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_asset_documents_guard_update ON asset_documents;
CREATE TRIGGER trg_asset_documents_guard_update BEFORE UPDATE ON asset_documents
  FOR EACH ROW EXECUTE FUNCTION asset_documents_guard_update();

-- ── Renewals (licence disc, roadworthy, insurance, permits…) ──────────────
-- Renewing = a new row; the API marks the previous active row of the same
-- type 'replaced', so history is kept and only the latest counts.
CREATE TABLE IF NOT EXISTS asset_renewals (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  renewal_type          TEXT NOT NULL CHECK (renewal_type IN (
                          'licence_disc','roadworthy','insurance','operating_permit','cross_border_permit',
                          'warranty','service_plan','tracker','inspection','calibration','other')),
  reference             TEXT NULL,
  provider              TEXT NULL,
  issue_date            DATE NULL,
  expiry_date           DATE NOT NULL,
  cost                  NUMERIC(14,2) NULL CHECK (cost IS NULL OR cost >= 0),
  document_id           INTEGER NULL REFERENCES asset_documents(id) ON DELETE SET NULL,
  note                  TEXT NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced')),
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT asset_renewals_dates CHECK (issue_date IS NULL OR expiry_date >= issue_date)
);
CREATE INDEX IF NOT EXISTS idx_asset_renewals_asset  ON asset_renewals (company_id, asset_id);
CREATE INDEX IF NOT EXISTS idx_asset_renewals_expiry ON asset_renewals (company_id, expiry_date) WHERE status = 'active';
ALTER TABLE asset_renewals ENABLE ROW LEVEL SECURITY;

-- ── Service schedules (every N months and/or every N km/hours) ────────────
CREATE TABLE IF NOT EXISTS asset_service_schedules (
  id                     SERIAL PRIMARY KEY,
  company_id             INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id               INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name                   TEXT NOT NULL CHECK (length(trim(name)) > 0),
  interval_months        INTEGER NULL CHECK (interval_months IS NULL OR interval_months BETWEEN 1 AND 120),
  interval_meter         NUMERIC(12,1) NULL CHECK (interval_meter IS NULL OR interval_meter > 0),
  last_service_date      DATE NULL,
  last_service_meter     NUMERIC(12,1) NULL CHECK (last_service_meter IS NULL OR last_service_meter >= 0),
  is_active              BOOLEAN NOT NULL DEFAULT TRUE,
  note                   TEXT NULL,
  created_by_user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT asset_service_schedules_interval CHECK (interval_months IS NOT NULL OR interval_meter IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_asset_schedules_asset ON asset_service_schedules (company_id, asset_id);
ALTER TABLE asset_service_schedules ENABLE ROW LEVEL SECURITY;

-- ── Service / repair log ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS asset_service_logs (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  schedule_id           INTEGER NULL REFERENCES asset_service_schedules(id) ON DELETE SET NULL,
  service_date          DATE NOT NULL,
  meter_reading         NUMERIC(12,1) NULL CHECK (meter_reading IS NULL OR meter_reading >= 0),
  service_type          TEXT NOT NULL CHECK (service_type IN ('scheduled','repair','tyres','breakdown','inspection','accident','other')),
  description           TEXT NOT NULL CHECK (length(trim(description)) > 0),
  supplier_name         TEXT NULL,
  invoice_reference     TEXT NULL,
  cost                  NUMERIC(14,2) NULL CHECK (cost IS NULL OR cost >= 0),
  document_id           INTEGER NULL REFERENCES asset_documents(id) ON DELETE SET NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_service_logs_asset ON asset_service_logs (company_id, asset_id, service_date DESC);
CREATE INDEX IF NOT EXISTS idx_asset_service_logs_date  ON asset_service_logs (company_id, service_date);
ALTER TABLE asset_service_logs ENABLE ROW LEVEL SECURITY;

-- ── Odometer / hour-meter readings (single source of truth) ───────────────
CREATE TABLE IF NOT EXISTS asset_meter_readings (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  reading_date          DATE NOT NULL,
  reading               NUMERIC(12,1) NOT NULL CHECK (reading >= 0),
  source                TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','fuel','service')),
  source_id             INTEGER NULL,
  note                  TEXT NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_meter_asset ON asset_meter_readings (company_id, asset_id, reading_date DESC, reading DESC);
ALTER TABLE asset_meter_readings ENABLE ROW LEVEL SECURITY;

-- security_invoker: the view obeys the caller's RLS (a plain view would run as
-- its owner and leak readings to the anon key through PostgREST).
CREATE OR REPLACE VIEW asset_current_meter WITH (security_invoker = true) AS
SELECT DISTINCT ON (asset_id)
  asset_id, company_id, reading, reading_date
FROM asset_meter_readings
ORDER BY asset_id, reading_date DESC, reading DESC, id DESC;
REVOKE ALL ON asset_current_meter FROM anon, authenticated;

-- ── Fuel log ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS asset_fuel_logs (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id              INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  fill_date             DATE NOT NULL,
  litres                NUMERIC(10,2) NOT NULL CHECK (litres > 0),
  cost                  NUMERIC(14,2) NOT NULL CHECK (cost >= 0),
  meter_reading         NUMERIC(12,1) NULL CHECK (meter_reading IS NULL OR meter_reading >= 0),
  full_tank             BOOLEAN NOT NULL DEFAULT TRUE,
  station               TEXT NULL,
  driver_employee_id    INTEGER NULL REFERENCES employees(id) ON DELETE SET NULL,
  note                  TEXT NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_fuel_asset ON asset_fuel_logs (company_id, asset_id, fill_date DESC);
CREATE INDEX IF NOT EXISTS idx_asset_fuel_date  ON asset_fuel_logs (company_id, fill_date);
ALTER TABLE asset_fuel_logs ENABLE ROW LEVEL SECURITY;
