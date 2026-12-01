-- ============================================================================
-- Migration 201: Insights Phase 5 — forecasting + plain-language commentary
-- ============================================================================
-- Decisions (Ruan, 2026-12-01):
--   * BOTH forecasts: a 13-week cash-flow forecast first, then a 12-month
--     3-way forecast (P&L + balance sheet + cash);
--   * the accountant/practice and the business owner (same people as budgets)
--     adjust the forecast with their own lines and best/base/worst scenarios;
--     owner_viewer reads;
--   * commentary: RULES produce the facts; the local Ollama worker (Ruan's
--     computer, local_ai_jobs) may rewrite them more naturally. A rewrite that
--     contains a number not in the facts is blocked — the rules text stays;
--   * outputs: Forecast tab, frozen in report packs + PDF, an OPT-IN low-cash
--     e-mail (no figures) and a group (consolidated) 13-week forecast.
--
-- Forecast FIGURES are never stored — they are calculated live from Leo
-- (and frozen only inside a published pack). Stored here are only the
-- people's inputs (their lines + settings), the change log, the alert log
-- and the commentary rewrites.
-- Integrity rules enforced HERE:
--   * settings / lines belong to exactly ONE company or ONE saved group;
--   * a line has a positive amount, a known kind / recurrence and at least one
--     scenario; its end date is not before its start date;
--   * the change log is append-only;
--   * one SENT low-cash e-mail per company per week.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

-- ── Settings (one row per company or per group) ─────────────────────────────
CREATE TABLE IF NOT EXISTS insights_forecast_settings (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NULL REFERENCES companies(id) ON DELETE RESTRICT,
  group_id             INTEGER NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  -- low-cash warning (company only): the minimum bank balance the owner wants to keep
  min_cash             NUMERIC(18,2) NULL CHECK (min_cash IS NULL OR (min_cash >= -1e13 AND min_cash <= 1e13)),
  alerts_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  alert_recipients     TEXT[] NOT NULL DEFAULT '{}',
  -- scenario overrides { best: {...}, worst: {...} } — validated in code (forecastService.validateScenarios)
  scenarios            JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- where the 3-way P&L comes from: auto = budget → same month last year → 3-month trend
  basis                TEXT NOT NULL DEFAULT 'auto' CHECK (basis IN ('auto', 'budget', 'last_year', 'trend')),
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT insights_forecast_settings_scope CHECK ((company_id IS NULL) <> (group_id IS NULL)),
  CONSTRAINT insights_forecast_settings_group_no_alert CHECK (group_id IS NULL OR (alerts_enabled = FALSE AND min_cash IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_forecast_settings_company ON insights_forecast_settings (company_id) WHERE company_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_forecast_settings_group ON insights_forecast_settings (group_id) WHERE group_id IS NOT NULL;
ALTER TABLE insights_forecast_settings ENABLE ROW LEVEL SECURITY;

-- ── People's own forecast lines ─────────────────────────────────────────────
-- kind decides the cash direction and, in the 3-way forecast, where it lands:
--   income (+, P&L)   expense (−, P&L)   asset_purchase (−, PPE)   asset_sale (+, PPE)
--   loan_in (+, loans)   loan_out (−, loans)   capital_in (+, equity)   drawings (−, equity)
CREATE TABLE IF NOT EXISTS insights_forecast_lines (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NULL REFERENCES companies(id) ON DELETE RESTRICT,
  group_id             INTEGER NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  label                TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  kind                 TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'asset_purchase', 'asset_sale', 'loan_in', 'loan_out', 'capital_in', 'drawings')),
  amount               NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <= 1e13),
  start_date           DATE NOT NULL,
  recurrence           TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once', 'weekly', 'monthly')),
  end_date             DATE NULL,
  scenarios            TEXT[] NOT NULL DEFAULT '{base,best,worst}',
  notes                TEXT NULL CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- removing a line keeps the row (the change log points at it)
  deleted_at           TIMESTAMPTZ NULL,
  CONSTRAINT insights_forecast_lines_scope CHECK ((company_id IS NULL) <> (group_id IS NULL)),
  CONSTRAINT insights_forecast_lines_dates CHECK (end_date IS NULL OR end_date >= start_date),
  CONSTRAINT insights_forecast_lines_once_no_end CHECK (recurrence <> 'once' OR end_date IS NULL),
  CONSTRAINT insights_forecast_lines_scenarios CHECK (
    cardinality(scenarios) BETWEEN 1 AND 3 AND scenarios <@ ARRAY['base', 'best', 'worst']::TEXT[])
);
CREATE INDEX IF NOT EXISTS idx_insights_forecast_lines_company ON insights_forecast_lines (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_insights_forecast_lines_group ON insights_forecast_lines (group_id) WHERE group_id IS NOT NULL AND deleted_at IS NULL;
ALTER TABLE insights_forecast_lines ENABLE ROW LEVEL SECURITY;

-- A removed line stays removed and never moves to another company / group.
CREATE OR REPLACE FUNCTION insights_forecast_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Forecast lines are never deleted — they are marked as removed (deleted_at)';
  END IF;
  IF NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'A forecast line cannot move to another company or group';
  END IF;
  IF OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NULL OR NEW.label <> OLD.label OR NEW.kind <> OLD.kind
       OR NEW.amount <> OLD.amount OR NEW.start_date <> OLD.start_date OR NEW.recurrence <> OLD.recurrence
       OR NEW.end_date IS DISTINCT FROM OLD.end_date OR NEW.scenarios <> OLD.scenarios) THEN
    RAISE EXCEPTION 'A removed forecast line cannot be changed';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_insights_forecast_lines_guard ON insights_forecast_lines;
CREATE TRIGGER trg_insights_forecast_lines_guard BEFORE UPDATE OR DELETE ON insights_forecast_lines
  FOR EACH ROW EXECUTE FUNCTION insights_forecast_lines_guard();

-- ── Change log (append-only) ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_forecast_changes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NULL REFERENCES companies(id) ON DELETE RESTRICT,
  group_id      INTEGER NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  event         TEXT NOT NULL CHECK (event IN ('line_added', 'line_changed', 'line_removed', 'settings')),
  line_id       INTEGER NULL REFERENCES insights_forecast_lines(id) ON DELETE RESTRICT,
  detail        TEXT NULL CHECK (detail IS NULL OR char_length(detail) <= 2000),
  user_id       INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  user_name     TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT insights_forecast_changes_scope CHECK ((company_id IS NULL) <> (group_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_insights_forecast_changes_company ON insights_forecast_changes (company_id, id DESC) WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_insights_forecast_changes_group ON insights_forecast_changes (group_id, id DESC) WHERE group_id IS NOT NULL;
ALTER TABLE insights_forecast_changes ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_forecast_changes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Only ON DELETE SET NULL of user_id may touch a row.
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id AND NEW.group_id IS NOT DISTINCT FROM OLD.group_id
     AND NEW.event = OLD.event AND NEW.line_id IS NOT DISTINCT FROM OLD.line_id AND NEW.detail IS NOT DISTINCT FROM OLD.detail
     AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR NEW.user_id IS NULL)
     AND NEW.user_name = OLD.user_name AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The forecast change log is an audit trail and cannot be changed or deleted';
END $$;
DROP TRIGGER IF EXISTS trg_insights_forecast_changes_guard ON insights_forecast_changes;
CREATE TRIGGER trg_insights_forecast_changes_guard BEFORE UPDATE OR DELETE ON insights_forecast_changes
  FOR EACH ROW EXECUTE FUNCTION insights_forecast_changes_guard();

-- ── Low-cash e-mail log (one evaluation per company per week) ───────────────
CREATE TABLE IF NOT EXISTS insights_forecast_alert_log (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  week_start    DATE NOT NULL,                       -- the Monday of the week it was evaluated
  status        TEXT NOT NULL CHECK (status IN ('sent', 'nothing_low', 'no_recipients', 'failed')),
  first_low_week DATE NULL,                          -- first forecast week below the minimum
  recipients    TEXT[] NOT NULL DEFAULT '{}',
  error         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_forecast_alert_done
  ON insights_forecast_alert_log (company_id, week_start) WHERE status IN ('sent', 'nothing_low', 'no_recipients');
ALTER TABLE insights_forecast_alert_log ENABLE ROW LEVEL SECURITY;

-- ── Commentary rewrites by the local AI worker ──────────────────────────────
-- One row per company + period + exact set of facts (facts_hash). The rules
-- text is always shown; ai_text only when ai_status = 'done' (numbers checked).
CREATE TABLE IF NOT EXISTS insights_commentary (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  period_from   DATE NOT NULL,
  period_to     DATE NOT NULL,
  facts_hash    TEXT NOT NULL CHECK (facts_hash ~ '^[0-9a-f]{64}$'),
  facts         JSONB NOT NULL,
  ai_status     TEXT NOT NULL DEFAULT 'queued' CHECK (ai_status IN ('queued', 'done', 'blocked', 'failed')),
  ai_text       TEXT NULL CHECK (ai_text IS NULL OR char_length(ai_text) <= 4000),
  ai_model      TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at       TIMESTAMPTZ NULL,
  CONSTRAINT uq_insights_commentary UNIQUE (company_id, period_from, period_to, facts_hash),
  CONSTRAINT insights_commentary_period CHECK (period_to >= period_from)
);
ALTER TABLE insights_commentary ENABLE ROW LEVEL SECURITY;

-- ── Local AI queue: allow the new job kind ──────────────────────────────────
ALTER TABLE local_ai_jobs DROP CONSTRAINT IF EXISTS local_ai_jobs_kind_check;
ALTER TABLE local_ai_jobs ADD CONSTRAINT local_ai_jobs_kind_check
  CHECK (kind IN ('slip_read', 'help_answer', 'bank_format', 'insights_commentary'));
