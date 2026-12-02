-- ============================================================================
-- Migration 205: Insights Phase 7 — finish groups
-- ============================================================================
-- Decisions (Ruan, 2026-12-02):
--   * group budget = the SUM of the member companies' own budgets (no new
--     capture → no table here);
--   * group key ratios get their OWN targets per financial year (the parent's
--     financial year) + an OPT-IN monthly "in the red" e-mail;
--   * group low-cash e-mail (Monday, week only, no amounts): recipients = an own
--     list on the group, or (empty) the PARENT company's accountants,
--     administrators and owners;
--   * group 12-month forecast and group "What changed" commentary (no new
--     tables: forecast lines/settings already allow a group; the commentary
--     rewrite table gets a group_id).
-- Integrity rules enforced HERE:
--   * one target per group + KPI + financial year;
--   * one SENT / evaluated alert per group + kind + period;
--   * the group change log stays append-only (new events only).
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

-- ── Group key-ratio settings + targets ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_group_kpi_settings (
  group_id             INTEGER PRIMARY KEY REFERENCES insights_groups(id) ON DELETE RESTRICT,
  disabled_kpis        TEXT[] NOT NULL DEFAULT '{}',
  alerts_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  alert_recipients     TEXT[] NOT NULL DEFAULT '{}',
  alert_day            SMALLINT NOT NULL DEFAULT 5 CHECK (alert_day BETWEEN 1 AND 28),
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE insights_group_kpi_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_group_kpi_targets (
  id                   SERIAL PRIMARY KEY,
  group_id             INTEGER NOT NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  kpi_key              TEXT NOT NULL CHECK (kpi_key ~ '^[a-z_]{2,40}$'),
  fy_start             DATE NOT NULL CHECK (EXTRACT(DAY FROM fy_start) = 1),
  target               NUMERIC(18,4) NOT NULL,
  warning              NUMERIC(18,4) NULL,
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_insights_group_kpi_targets UNIQUE (group_id, kpi_key, fy_start)
);
ALTER TABLE insights_group_kpi_targets ENABLE ROW LEVEL SECURITY;

-- ── Group alert log: monthly KPI e-mail + weekly low-cash e-mail ────────────
CREATE TABLE IF NOT EXISTS insights_group_alert_log (
  id            SERIAL PRIMARY KEY,
  group_id      INTEGER NOT NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  kind          TEXT NOT NULL CHECK (kind IN ('kpi', 'cash')),
  period_key    TEXT NOT NULL CHECK (period_key ~ '^\d{4}-\d{2}(-\d{2})?$'),   -- 'YYYY-MM' (kpi) or the Monday 'YYYY-MM-DD' (cash)
  status        TEXT NOT NULL CHECK (status IN ('sent', 'nothing', 'no_recipients', 'failed')),
  detail        TEXT[] NOT NULL DEFAULT '{}',                                  -- red KPI names / first low week — never amounts
  recipients    TEXT[] NOT NULL DEFAULT '{}',
  error         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_group_alert_done
  ON insights_group_alert_log (group_id, kind, period_key) WHERE status IN ('sent', 'nothing', 'no_recipients');
ALTER TABLE insights_group_alert_log ENABLE ROW LEVEL SECURITY;

-- ── Group change log: new events (still append-only — the guard trigger is unchanged) ──
ALTER TABLE insights_group_changes DROP CONSTRAINT IF EXISTS insights_group_changes_event_check;
ALTER TABLE insights_group_changes ADD CONSTRAINT insights_group_changes_event_check
  CHECK (event IN ('created','renamed','member_added','member_removed','ownership','elimination_added','elimination_cancelled',
                   'deactivated','reactivated','kpi_target','kpi_removed','kpi_settings'));

-- ── Group low-cash e-mail is now allowed (Phase 5 blocked it) ───────────────
ALTER TABLE insights_forecast_settings DROP CONSTRAINT IF EXISTS insights_forecast_settings_group_no_alert;

-- ── Group commentary rewrites ───────────────────────────────────────────────
-- company_id = the group's parent; group_id set for a group's commentary (the facts hash includes the group).
ALTER TABLE insights_commentary ADD COLUMN IF NOT EXISTS group_id INTEGER NULL REFERENCES insights_groups(id) ON DELETE RESTRICT;
