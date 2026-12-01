-- ============================================================================
-- Migration 199: Insights Phase 4 — saved groups, consolidation eliminations,
--                group report packs
-- ============================================================================
-- Decisions (Ruan, 2026-12-01):
--   * SAVED groups: the accountant/practice (or a super admin) creates a named
--     group = parent company + member companies + ownership %; anyone with
--     Insights access to ALL members sees it. The ad-hoc "my companies" view stays.
--   * FULL consolidation + a minority (non-controlling interest) line.
--   * Eliminations: AUTOMATIC from Leo invoices between group companies
--     (customers/suppliers linked to another member) + MANUAL elimination
--     journals by the accountant (loans, management fees, investment …).
--   * Output: consolidated P&L + balance sheet, a group dashboard, and group
--     report packs (frozen, PDF, e-mail, comments) — re-using the pack tables.
--
-- Integrity rules enforced HERE:
--   * one membership per company per group; ownership 0 < % ≤ 100;
--   * a manual elimination is a BALANCED journal (Σ debit = Σ credit, ≥ 2
--     lines), checked at COMMIT; its lines use accounts of member companies
--     of the right kind (P&L elimination → income/expense; balance-sheet
--     elimination → asset/liability/equity);
--   * eliminations and their lines are never changed or deleted — only
--     cancelled (with who/when/why); correct = cancel + new;
--   * the group change log is append-only;
--   * a pack's group_id is frozen like the rest of the pack.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS insights_groups (
  id                   SERIAL PRIMARY KEY,
  name                 TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  parent_company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  notes                TEXT NULL CHECK (notes IS NULL OR char_length(notes) <= 2000),
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE insights_groups ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_group_members (
  id              SERIAL PRIMARY KEY,
  group_id        INTEGER NOT NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  company_id      INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  ownership_pct   NUMERIC(7,4) NOT NULL CHECK (ownership_pct > 0 AND ownership_pct <= 100),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_insights_group_member UNIQUE (group_id, company_id)
);
CREATE INDEX IF NOT EXISTS idx_insights_group_members_company ON insights_group_members (company_id);
ALTER TABLE insights_group_members ENABLE ROW LEVEL SECURITY;

-- ── Manual eliminations (balanced consolidation journals) ───────────────────
CREATE TABLE IF NOT EXISTS insights_group_eliminations (
  id                     SERIAL PRIMARY KEY,
  group_id               INTEGER NOT NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  -- 'pl': applies to P&L periods containing its month;
  -- 'bs': a standing balance-sheet elimination for balance dates from date_from
  --       to the end of date_to's month (open-ended when date_to is null)
  kind                   TEXT NOT NULL CHECK (kind IN ('pl','bs')),
  description            TEXT NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 300),
  date_from              DATE NOT NULL CHECK (EXTRACT(DAY FROM date_from) = 1),
  date_to                DATE NULL CHECK (date_to IS NULL OR EXTRACT(DAY FROM date_to) = 1),
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  cancelled_at           TIMESTAMPTZ NULL,
  cancelled_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason          TEXT NULL CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 1000),
  created_by_user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_by_name        TEXT NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT insights_elim_dates_chk CHECK (
    (kind = 'pl' AND date_to IS NULL) OR (kind = 'bs' AND (date_to IS NULL OR date_to >= date_from))),
  CONSTRAINT insights_elim_cancel_chk CHECK (
    status = 'active' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_insights_group_elims_group ON insights_group_eliminations (group_id, status, date_from);
ALTER TABLE insights_group_eliminations ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_group_elimination_lines (
  id               SERIAL PRIMARY KEY,
  elimination_id   INTEGER NOT NULL REFERENCES insights_group_eliminations(id) ON DELETE RESTRICT,
  company_id       INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  account_id       INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  debit            NUMERIC(15,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit           NUMERIC(15,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  description      TEXT NULL CHECK (description IS NULL OR char_length(description) <= 300),
  CONSTRAINT insights_elim_line_side_chk CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);
CREATE INDEX IF NOT EXISTS idx_insights_group_elim_lines ON insights_group_elimination_lines (elimination_id);
ALTER TABLE insights_group_elimination_lines ENABLE ROW LEVEL SECURITY;

-- Header: only active -> cancelled (with who/when/why); nothing else changes; never deleted.
CREATE OR REPLACE FUNCTION insights_group_elims_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A group elimination cannot be deleted — cancel it instead (elimination %)', OLD.id;
  END IF;
  IF OLD.status = 'cancelled' THEN
    -- only ON DELETE SET NULL of the user columns
    IF NEW.status = OLD.status AND NEW.kind = OLD.kind AND NEW.description = OLD.description
       AND NEW.date_from = OLD.date_from AND NEW.date_to IS NOT DISTINCT FROM OLD.date_to
       AND NEW.group_id = OLD.group_id AND NEW.cancel_reason IS NOT DISTINCT FROM OLD.cancel_reason
       AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A cancelled group elimination is final (elimination %)', OLD.id;
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.description <> OLD.description OR NEW.date_from <> OLD.date_from
     OR NEW.date_to IS DISTINCT FROM OLD.date_to OR NEW.group_id <> OLD.group_id
     OR NEW.created_by_name <> OLD.created_by_name OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'A group elimination cannot be changed — cancel it and enter a new one (elimination %)', OLD.id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_insights_group_elims_guard ON insights_group_eliminations;
CREATE TRIGGER trg_insights_group_elims_guard
  BEFORE UPDATE OR DELETE ON insights_group_eliminations
  FOR EACH ROW EXECUTE FUNCTION insights_group_elims_guard();

-- Lines: right company/account/kind on insert; never changed or deleted.
CREATE OR REPLACE FUNCTION insights_group_elim_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_kind TEXT; v_group INTEGER; v_type TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Group elimination lines cannot be changed or deleted — cancel the elimination instead';
  END IF;
  SELECT kind, group_id INTO v_kind, v_group FROM insights_group_eliminations WHERE id = NEW.elimination_id;
  IF NOT EXISTS (SELECT 1 FROM insights_group_members WHERE group_id = v_group AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'Elimination line company % is not a member of the group', NEW.company_id;
  END IF;
  SELECT type INTO v_type FROM accounts WHERE id = NEW.account_id AND company_id = NEW.company_id;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'Elimination line account % does not belong to company %', NEW.account_id, NEW.company_id;
  END IF;
  IF (v_kind = 'pl' AND v_type NOT IN ('income','expense'))
     OR (v_kind = 'bs' AND v_type NOT IN ('asset','liability','equity')) THEN
    RAISE EXCEPTION 'A % elimination cannot use a % account', CASE v_kind WHEN 'pl' THEN 'P&L' ELSE 'balance-sheet' END, v_type;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_insights_group_elim_lines_guard ON insights_group_elimination_lines;
CREATE TRIGGER trg_insights_group_elim_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON insights_group_elimination_lines
  FOR EACH ROW EXECUTE FUNCTION insights_group_elim_lines_guard();

-- Balanced at COMMIT: Σ debit = Σ credit and at least 2 lines per elimination.
CREATE OR REPLACE FUNCTION insights_group_elims_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_d NUMERIC; v_c NUMERIC; v_n INTEGER;
BEGIN
  SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0), COUNT(*) INTO v_d, v_c, v_n
    FROM insights_group_elimination_lines WHERE elimination_id = NEW.elimination_id;
  IF v_n < 2 OR v_d <> v_c THEN
    RAISE EXCEPTION 'Group elimination % does not balance (debit %, credit %, % lines)', NEW.elimination_id, v_d, v_c, v_n;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_insights_group_elims_balanced ON insights_group_elimination_lines;
CREATE CONSTRAINT TRIGGER trg_insights_group_elims_balanced
  AFTER INSERT ON insights_group_elimination_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION insights_group_elims_balanced();

-- ── Group change log (append-only) ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_group_changes (
  id          SERIAL PRIMARY KEY,
  group_id    INTEGER NOT NULL REFERENCES insights_groups(id) ON DELETE RESTRICT,
  event       TEXT NOT NULL CHECK (event IN ('created','renamed','member_added','member_removed','ownership','elimination_added','elimination_cancelled','deactivated','reactivated')),
  company_id  INTEGER NULL,
  detail      TEXT NULL CHECK (detail IS NULL OR char_length(detail) <= 1000),
  user_id     INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  user_name   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_insights_group_changes ON insights_group_changes (group_id, id DESC);
ALTER TABLE insights_group_changes ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_group_changes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.group_id = OLD.group_id AND NEW.event = OLD.event
     AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id AND NEW.detail IS NOT DISTINCT FROM OLD.detail
     AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR NEW.user_id IS NULL)
     AND NEW.user_name = OLD.user_name AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The group change log is an audit trail and cannot be changed or deleted';
END $$;

DROP TRIGGER IF EXISTS trg_insights_group_changes_guard ON insights_group_changes;
CREATE TRIGGER trg_insights_group_changes_guard
  BEFORE UPDATE OR DELETE ON insights_group_changes
  FOR EACH ROW EXECUTE FUNCTION insights_group_changes_guard();

-- ── Group report packs: the existing pack tables + group_id ─────────────────
ALTER TABLE insights_report_packs ADD COLUMN IF NOT EXISTS group_id INTEGER NULL REFERENCES insights_groups(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_insights_packs_group ON insights_report_packs (group_id, period_to DESC, id DESC) WHERE group_id IS NOT NULL;

-- Same guard as migration 196, plus: group_id can never change.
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
  IF NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'A report pack cannot move to another group (pack %)', OLD.id;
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
