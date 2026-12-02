-- ============================================================================
-- Migration 206: Insights Phase 8 — owner experience: pack automation
-- ============================================================================
-- Decisions (Ruan, 2026-12-02):
--   * on a chosen day a DRAFT report pack for last month is made for the
--     accountant (sections + "What changed" as the summary) — the accountant
--     still checks and publishes; nothing is published automatically;
--   * an opt-in monthly owner e-mail "your figures are ready" — NO figures
--     (amount-free headlines + a link), like every Insights e-mail;
--   * drill-down and the mobile view need no tables.
-- Integrity rules enforced HERE:
--   * one automation row per company; days 1–28;
--   * one draft / one owner e-mail evaluated per company per month (log).
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS insights_pack_automation (
  company_id             INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
  auto_draft_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  auto_draft_day         SMALLINT NOT NULL DEFAULT 3 CHECK (auto_draft_day BETWEEN 1 AND 28),
  -- which pack sections the draft gets (same keys as insights_report_packs.sections)
  draft_sections         JSONB NOT NULL DEFAULT '{"finance": true, "sales": true, "people": true, "fleet": true, "forecast": true}'::jsonb,
  owner_summary_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  owner_summary_day      SMALLINT NOT NULL DEFAULT 7 CHECK (owner_summary_day BETWEEN 1 AND 28),
  owner_recipients       TEXT[] NOT NULL DEFAULT '{}',   -- empty = the company's owners (business_owner / owner_viewer)
  updated_by_user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE insights_pack_automation ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_pack_automation_log (
  id             SERIAL PRIMARY KEY,
  company_id     INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  kind           TEXT NOT NULL CHECK (kind IN ('draft', 'owner_summary')),
  period_month   TEXT NOT NULL CHECK (period_month ~ '^\d{4}-\d{2}$'),
  status         TEXT NOT NULL CHECK (status IN ('created', 'exists', 'sent', 'nothing', 'no_recipients', 'failed')),
  pack_id        INTEGER NULL REFERENCES insights_report_packs(id) ON DELETE SET NULL,
  recipients     TEXT[] NOT NULL DEFAULT '{}',
  error          TEXT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_pack_automation_done
  ON insights_pack_automation_log (company_id, kind, period_month) WHERE status IN ('created', 'exists', 'sent', 'nothing', 'no_recipients');
ALTER TABLE insights_pack_automation_log ENABLE ROW LEVEL SECURITY;

-- A draft made by the automation is marked, so the accountant sees it was written by the system.
ALTER TABLE insights_report_packs ADD COLUMN IF NOT EXISTS auto_drafted BOOLEAN NOT NULL DEFAULT FALSE;
