-- ============================================================================
-- Migration 198: Insights Phase 3b — KPI library: targets, settings, alerts
-- ============================================================================
-- Decisions (Ruan, 2026-12-01):
--   * a FIXED standard KPI library (defined in code: modules/insights/services/
--     kpiService.js); the accountant switches KPIs off per company;
--   * per company per KPI per financial year: a target + an optional warning
--     level → green / amber / red; set by the accountant/practice or the
--     business owner (same people as budgets), owner_viewer reads;
--   * packs: general + retail (hotel waits for the PMS);
--   * KPIs on the dashboard, frozen in report packs, and an OPT-IN monthly
--     e-mail when KPIs go red.
--
-- KPI values are never stored here — they are calculated live from Leo,
-- Paytime, Charlie and Assets (and frozen only inside a published pack).
-- Integrity rules enforced HERE:
--   * one target per company + KPI + financial year;
--   * the change log is append-only;
--   * at most one SENT alert per company per month.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS insights_kpi_settings (
  company_id           INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
  disabled_kpis        TEXT[] NOT NULL DEFAULT '{}',
  alerts_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  alert_recipients     TEXT[] NOT NULL DEFAULT '{}',
  -- day of the month (SA time) the alert for the PREVIOUS month is sent from
  alert_day            SMALLINT NOT NULL DEFAULT 5 CHECK (alert_day BETWEEN 1 AND 28),
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE insights_kpi_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_kpi_targets (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  kpi_key              TEXT NOT NULL CHECK (kpi_key ~ '^[a-z_]{2,40}$'),
  fy_start             DATE NOT NULL CHECK (EXTRACT(DAY FROM fy_start) = 1),
  target               NUMERIC(18,4) NOT NULL,
  warning              NUMERIC(18,4) NULL,
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_insights_kpi_targets UNIQUE (company_id, kpi_key, fy_start)
);
ALTER TABLE insights_kpi_targets ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_kpi_changes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  event         TEXT NOT NULL CHECK (event IN ('target','removed','settings')),
  kpi_key       TEXT NULL,
  fy_start      DATE NULL,
  old_target    NUMERIC(18,4) NULL,
  new_target    NUMERIC(18,4) NULL,
  old_warning   NUMERIC(18,4) NULL,
  new_warning   NUMERIC(18,4) NULL,
  detail        TEXT NULL CHECK (detail IS NULL OR char_length(detail) <= 1000),
  user_id       INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  user_name     TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_insights_kpi_changes_company ON insights_kpi_changes (company_id, id DESC);
ALTER TABLE insights_kpi_changes ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_kpi_changes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Only ON DELETE SET NULL of user_id may touch a row.
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.company_id = OLD.company_id AND NEW.event = OLD.event
     AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR NEW.user_id IS NULL)
     AND NEW.kpi_key IS NOT DISTINCT FROM OLD.kpi_key AND NEW.fy_start IS NOT DISTINCT FROM OLD.fy_start
     AND NEW.old_target IS NOT DISTINCT FROM OLD.old_target AND NEW.new_target IS NOT DISTINCT FROM OLD.new_target
     AND NEW.old_warning IS NOT DISTINCT FROM OLD.old_warning AND NEW.new_warning IS NOT DISTINCT FROM OLD.new_warning
     AND NEW.detail IS NOT DISTINCT FROM OLD.detail
     AND NEW.user_name = OLD.user_name AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The KPI change log is an audit trail and cannot be changed or deleted';
END $$;

DROP TRIGGER IF EXISTS trg_insights_kpi_changes_guard ON insights_kpi_changes;
CREATE TRIGGER trg_insights_kpi_changes_guard
  BEFORE UPDATE OR DELETE ON insights_kpi_changes
  FOR EACH ROW EXECUTE FUNCTION insights_kpi_changes_guard();

-- ── Monthly "KPIs in the red" e-mail log ────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_kpi_alert_log (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  period_month  CHAR(7) NOT NULL CHECK (period_month ~ '^\d{4}-\d{2}$'),
  recipients    TEXT[] NOT NULL DEFAULT '{}',
  red_kpis      TEXT[] NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL CHECK (status IN ('sent','failed','nothing_red','no_recipients')),
  error         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_kpi_alert_sent
  ON insights_kpi_alert_log (company_id, period_month) WHERE status IN ('sent','nothing_red','no_recipients');
CREATE INDEX IF NOT EXISTS idx_insights_kpi_alert_company ON insights_kpi_alert_log (company_id, id DESC);
ALTER TABLE insights_kpi_alert_log ENABLE ROW LEVEL SECURITY;
