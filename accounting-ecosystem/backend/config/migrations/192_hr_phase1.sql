-- ============================================================================
-- Migration 192: HR app (`hr`) — Phase 1 schema
-- ============================================================================
-- New module `hr` (2026-12-01). HR sits NEXT TO Paytime, not inside it:
--   * The employee master stays Paytime's `employees` table. HR only READS it
--     and hangs its own records off employees.id. No column is added to
--     `employees`, so Paytime (stability-locked, CLAUDE.md Part E) is untouched.
--   * Leave stays in Paytime (`leave_records` / `leave_balances`). HR shows it
--     read-only in Phase 1.
--
-- Tables:
--   hr_employee_profiles  — HR-only extras per employee (emergency contact,
--                           manager, probation end, notes). One row per employee.
--   hr_documents          — employee files (ID copy, contract, permit, licence,
--                           certificates…) in the PRIVATE bucket `hr-files`,
--                           with optional expiry date. Soft delete only.
--   hr_contracts          — employment contracts (type, start/end, hours, notice).
--   hr_disciplinary       — incidents, warnings, hearings and outcomes
--                           (restricted to owner/admin roles in the API).
--   hr_training           — courses / certificates with optional expiry.
--
-- Every row carries company_id and the API checks the employee belongs to that
-- company (multi-tenant). RLS on with NO policies: only the backend's service
-- role can read/write; the anon key gets nothing via PostgREST.
--
-- Idempotent throughout (CI applies every file in this directory on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS hr_employee_profiles (
  id                          SERIAL PRIMARY KEY,
  company_id                  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id                 INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  emergency_contact_name      TEXT NULL,
  emergency_contact_phone     TEXT NULL,
  emergency_contact_relation  TEXT NULL,
  manager_employee_id         INTEGER NULL REFERENCES employees(id) ON DELETE SET NULL,
  probation_end_date          DATE NULL,
  notes                       TEXT NULL,
  updated_by_user_id          INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hr_employee_profiles_one_per_employee UNIQUE (employee_id),
  CONSTRAINT hr_employee_profiles_not_own_manager CHECK (manager_employee_id IS NULL OR manager_employee_id <> employee_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_profiles_company ON hr_employee_profiles (company_id);
ALTER TABLE hr_employee_profiles ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS hr_documents (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  employee_id           INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  category              TEXT NOT NULL CHECK (category IN (
                          'id_document','contract','work_permit','drivers_licence','prdp',
                          'qualification','certificate','medical','disciplinary','other')),
  title                 TEXT NOT NULL CHECK (length(trim(title)) > 0),
  issue_date            DATE NULL,
  expiry_date           DATE NULL,
  note                  TEXT NULL,
  -- stored original (never changes after insert — see trigger)
  original_filename     TEXT NULL,
  content_type          TEXT NOT NULL,
  file_size_bytes       INTEGER NOT NULL CHECK (file_size_bytes > 0),
  sha256                TEXT NOT NULL,
  storage_bucket        TEXT NOT NULL,
  storage_path          TEXT NOT NULL UNIQUE,
  uploaded_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  -- soft delete (reversible); rows are never hard-deleted by the app
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  removed_at            TIMESTAMPTZ NULL,
  removed_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hr_documents_dates CHECK (expiry_date IS NULL OR issue_date IS NULL OR expiry_date >= issue_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_documents_company_employee ON hr_documents (company_id, employee_id, status);
CREATE INDEX IF NOT EXISTS idx_hr_documents_company_expiry   ON hr_documents (company_id, expiry_date) WHERE status = 'active';
ALTER TABLE hr_documents ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION hr_documents_guard_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id        IS DISTINCT FROM OLD.company_id
  OR NEW.employee_id       IS DISTINCT FROM OLD.employee_id
  OR NEW.storage_bucket    IS DISTINCT FROM OLD.storage_bucket
  OR NEW.storage_path      IS DISTINCT FROM OLD.storage_path
  OR NEW.sha256            IS DISTINCT FROM OLD.sha256
  OR NEW.original_filename IS DISTINCT FROM OLD.original_filename
  OR NEW.content_type      IS DISTINCT FROM OLD.content_type
  OR NEW.file_size_bytes   IS DISTINCT FROM OLD.file_size_bytes THEN
    RAISE EXCEPTION 'hr_documents: the stored file and its owner cannot be changed';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_hr_documents_guard_update ON hr_documents;
CREATE TRIGGER trg_hr_documents_guard_update BEFORE UPDATE ON hr_documents
  FOR EACH ROW EXECUTE FUNCTION hr_documents_guard_update();

CREATE TABLE IF NOT EXISTS hr_contracts (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id           INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  contract_type         TEXT NOT NULL CHECK (contract_type IN (
                          'permanent','fixed_term','part_time','temporary','internship','contractor')),
  job_title             TEXT NULL,
  start_date            DATE NOT NULL,
  end_date              DATE NULL,
  hours_per_week        NUMERIC(5,2) NULL CHECK (hours_per_week IS NULL OR (hours_per_week > 0 AND hours_per_week <= 168)),
  notice_period_days    INTEGER NULL CHECK (notice_period_days IS NULL OR notice_period_days >= 0),
  document_id           INTEGER NULL REFERENCES hr_documents(id) ON DELETE SET NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','ended')),
  note                  TEXT NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hr_contracts_dates CHECK (end_date IS NULL OR end_date >= start_date),
  -- a fixed-term contract must say when it ends
  CONSTRAINT hr_contracts_fixed_term_end CHECK (contract_type <> 'fixed_term' OR end_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_hr_contracts_company_employee ON hr_contracts (company_id, employee_id);
CREATE INDEX IF NOT EXISTS idx_hr_contracts_company_end      ON hr_contracts (company_id, end_date) WHERE status = 'active';
ALTER TABLE hr_contracts ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS hr_disciplinary (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id           INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  incident_date         DATE NOT NULL,
  category              TEXT NOT NULL CHECK (category IN (
                          'misconduct','poor_performance','absenteeism','late_coming',
                          'insubordination','dishonesty','safety','other')),
  description           TEXT NOT NULL CHECK (length(trim(description)) > 0),
  action                TEXT NOT NULL CHECK (action IN (
                          'counselling','verbal_warning','written_warning','final_written_warning',
                          'suspension','dismissal','no_action','pending')),
  hearing_date          DATE NULL,
  chairperson           TEXT NULL,
  outcome               TEXT NULL,
  -- when a warning stops counting (typically 6 months; final written 12)
  valid_until           DATE NULL,
  document_id           INTEGER NULL REFERENCES hr_documents(id) ON DELETE SET NULL,
  status                TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','withdrawn')),
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hr_disciplinary_valid_until CHECK (valid_until IS NULL OR valid_until >= incident_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_disciplinary_company_employee ON hr_disciplinary (company_id, employee_id);
ALTER TABLE hr_disciplinary ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS hr_training (
  id                    SERIAL PRIMARY KEY,
  company_id            INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id           INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  course_name           TEXT NOT NULL CHECK (length(trim(course_name)) > 0),
  provider              TEXT NULL,
  completed_date        DATE NULL,
  expiry_date           DATE NULL,
  cost                  NUMERIC(14,2) NULL CHECK (cost IS NULL OR cost >= 0),
  document_id           INTEGER NULL REFERENCES hr_documents(id) ON DELETE SET NULL,
  note                  TEXT NULL,
  created_by_user_id    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hr_training_dates CHECK (expiry_date IS NULL OR completed_date IS NULL OR expiry_date >= completed_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_training_company_employee ON hr_training (company_id, employee_id);
CREATE INDEX IF NOT EXISTS idx_hr_training_company_expiry   ON hr_training (company_id, expiry_date);
ALTER TABLE hr_training ENABLE ROW LEVEL SECURITY;
