-- ============================================================================
-- Migration 196: Insights Phase 2 — monthly report packs, comments, e-mail log
-- ============================================================================
-- Decisions (Ruan, 2026-12-01):
--   * only the accountant / practice builds and publishes packs; owners read
--     and comment (new read-only role 'owner_viewer', enforced in code);
--   * on publish the owner gets an e-mail with a link (no figures in the mail);
--   * packs can be downloaded as PDF; owners and accountants comment on a pack.
--
-- Integrity rules enforced HERE (not only in code):
--   * a published pack's figures (snapshot), text and period are FROZEN; the
--     only change allowed is published -> withdrawn (with who/when/why);
--   * a withdrawn pack is final; published/withdrawn packs cannot be deleted;
--   * comments are an audit trail: no update, no delete.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS insights_report_packs (
  id                     SERIAL PRIMARY KEY,
  company_id             INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  title                  TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  period_from            DATE NOT NULL,
  period_to              DATE NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','withdrawn')),
  summary                TEXT NULL CHECK (summary IS NULL OR char_length(summary) <= 20000),
  -- { "finance": "...", "sales": "...", "people": "...", "fleet": "..." }
  section_notes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- { "finance": true, "sales": true, "people": true, "fleet": true }
  sections               JSONB NOT NULL DEFAULT '{"finance":true,"sales":true,"people":true,"fleet":true}'::jsonb,
  -- The dashboard figures frozen at the moment of publishing (same shape as GET /api/insights/overview)
  snapshot               JSONB NULL,
  snapshot_format        INTEGER NOT NULL DEFAULT 1,
  published_at           TIMESTAMPTZ NULL,
  published_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  published_by_name      TEXT NULL,
  withdrawn_at           TIMESTAMPTZ NULL,
  withdrawn_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  withdraw_reason        TEXT NULL CHECK (withdraw_reason IS NULL OR char_length(withdraw_reason) <= 2000),
  created_by_user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by_user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT insights_packs_period_chk CHECK (period_from <= period_to),
  CONSTRAINT insights_packs_published_chk CHECK (
    status = 'draft' OR (snapshot IS NOT NULL AND published_at IS NOT NULL)),
  CONSTRAINT insights_packs_withdrawn_chk CHECK (
    status <> 'withdrawn' OR (withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_insights_packs_company ON insights_report_packs (company_id, period_to DESC, id DESC);
ALTER TABLE insights_report_packs ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_report_packs_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'A published or withdrawn report pack cannot be deleted (pack %)', OLD.id;
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'A report pack cannot move to another company (pack %)', OLD.id;
  END IF;

  IF OLD.status = 'draft' THEN
    IF NEW.status = 'withdrawn' THEN
      RAISE EXCEPTION 'A draft report pack cannot be withdrawn — delete it instead (pack %)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'A withdrawn report pack is final (pack %)', OLD.id;
  END IF;

  -- OLD.status = 'published': only published -> withdrawn, nothing else may change
  IF NEW.status <> 'withdrawn'
     OR NEW.snapshot        IS DISTINCT FROM OLD.snapshot
     OR NEW.title           IS DISTINCT FROM OLD.title
     OR NEW.summary         IS DISTINCT FROM OLD.summary
     OR NEW.section_notes   IS DISTINCT FROM OLD.section_notes
     OR NEW.sections        IS DISTINCT FROM OLD.sections
     OR NEW.period_from     IS DISTINCT FROM OLD.period_from
     OR NEW.period_to       IS DISTINCT FROM OLD.period_to
     OR NEW.published_at    IS DISTINCT FROM OLD.published_at
     OR NEW.published_by_user_id IS DISTINCT FROM OLD.published_by_user_id
     OR NEW.published_by_name    IS DISTINCT FROM OLD.published_by_name
     OR NEW.snapshot_format IS DISTINCT FROM OLD.snapshot_format THEN
    RAISE EXCEPTION 'A published report pack is frozen; it can only be withdrawn (pack %)', OLD.id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_insights_report_packs_guard ON insights_report_packs;
CREATE TRIGGER trg_insights_report_packs_guard
  BEFORE UPDATE OR DELETE ON insights_report_packs
  FOR EACH ROW EXECUTE FUNCTION insights_report_packs_guard();

-- ── Comments / questions on a published pack ───────────────────────────────
CREATE TABLE IF NOT EXISTS insights_pack_comments (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  pack_id       INTEGER NOT NULL REFERENCES insights_report_packs(id) ON DELETE RESTRICT,
  parent_id     INTEGER NULL REFERENCES insights_pack_comments(id) ON DELETE RESTRICT,
  -- optional anchor: which part of the pack the question is about
  section       TEXT NULL CHECK (section IS NULL OR section IN ('summary','finance','sales','people','fleet')),
  user_id       INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  user_name     TEXT NOT NULL,
  user_role     TEXT NULL,
  body          TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_insights_pack_comments_pack ON insights_pack_comments (company_id, pack_id, id);
ALTER TABLE insights_pack_comments ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_pack_comments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- user_id may be nulled by ON DELETE SET NULL when a user is removed; nothing else may change
  IF TG_OP = 'UPDATE'
     AND NEW.user_id IS NULL AND OLD.user_id IS NOT NULL
     AND NEW.body = OLD.body AND NEW.pack_id = OLD.pack_id AND NEW.company_id = OLD.company_id
     AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id AND NEW.section IS NOT DISTINCT FROM OLD.section
     AND NEW.user_name = OLD.user_name AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Report pack comments are an audit trail and cannot be changed or deleted';
END $$;

DROP TRIGGER IF EXISTS trg_insights_pack_comments_guard ON insights_pack_comments;
CREATE TRIGGER trg_insights_pack_comments_guard
  BEFORE UPDATE OR DELETE ON insights_pack_comments
  FOR EACH ROW EXECUTE FUNCTION insights_pack_comments_guard();

-- ── E-mail notifications sent when a pack is published ──────────────────────
CREATE TABLE IF NOT EXISTS insights_pack_notifications (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  pack_id              INTEGER NOT NULL REFERENCES insights_report_packs(id) ON DELETE RESTRICT,
  recipient_user_ids   INTEGER[] NOT NULL,
  recipients           TEXT[] NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('sent','failed','not_configured')),
  error                TEXT NULL,
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_insights_pack_notifications_pack ON insights_pack_notifications (company_id, pack_id);
ALTER TABLE insights_pack_notifications ENABLE ROW LEVEL SECURITY;
