-- ============================================================================
-- Migration 197: Insights Phase 3 — budgets (budget vs actual)
-- ============================================================================
-- Decisions (Ruan, 2026-12-01):
--   * the accountant / practice AND the client's own business owner capture
--     budgets; owner_viewer only reads (enforced in code);
--   * one amount per Ledger Leo income/expense account per month; a budget
--     covers one financial year (12 months) and optionally one segment
--     (branch / department, coa_segment_values) — NULL = the whole company;
--   * captured in a grid in the app, optionally started from last year's
--     actuals + a growth %.
--
-- Amounts use the P&L sign convention of Leo's profitLossService: income and
-- expense amounts are both POSITIVE in their normal direction (an expense
-- budget of 1000 = R1000 of expense), exactly like classifyAccountBalance().
--
-- Integrity rules enforced HERE (not only in code):
--   * one budget per company + financial year + segment;
--   * a budget line belongs to the same company as its budget;
--   * the change log is an audit trail: no update (except budget_id being
--     nulled when a budget is deleted), no delete.
-- Idempotent throughout (CI applies every file on push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS insights_budgets (
  id                   SERIAL PRIMARY KEY,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  name                 TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  -- first day of the financial year's first month; the budget runs 12 months from here
  fy_start             DATE NOT NULL CHECK (EXTRACT(DAY FROM fy_start) = 1),
  -- NULL = whole company; otherwise one Leo segment value (branch / department)
  segment_value_id     INTEGER NULL REFERENCES coa_segment_values(id) ON DELETE RESTRICT,
  notes                TEXT NULL CHECK (notes IS NULL OR char_length(notes) <= 2000),
  created_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_insights_budgets_year
  ON insights_budgets (company_id, fy_start, COALESCE(segment_value_id, 0));
ALTER TABLE insights_budgets ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS insights_budget_lines (
  id                   SERIAL PRIMARY KEY,
  budget_id            INTEGER NOT NULL REFERENCES insights_budgets(id) ON DELETE CASCADE,
  company_id           INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  account_id           INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  month_index          SMALLINT NOT NULL CHECK (month_index BETWEEN 0 AND 11),
  amount               NUMERIC(15,2) NOT NULL CHECK (abs(amount) < 10000000000000),
  updated_by_user_id   INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_insights_budget_lines_cell UNIQUE (budget_id, account_id, month_index)
);
CREATE INDEX IF NOT EXISTS idx_insights_budget_lines_company ON insights_budget_lines (company_id, budget_id);
ALTER TABLE insights_budget_lines ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_budget_lines_company_chk() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM insights_budgets b WHERE b.id = NEW.budget_id AND b.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'Budget line company does not match its budget (budget %)', NEW.budget_id;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = NEW.account_id AND a.company_id = NEW.company_id
                 AND a.type IN ('income','expense')) THEN
    RAISE EXCEPTION 'Budget lines must use an income or expense account of the same company (account %)', NEW.account_id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_insights_budget_lines_company_chk ON insights_budget_lines;
CREATE TRIGGER trg_insights_budget_lines_company_chk
  BEFORE INSERT OR UPDATE ON insights_budget_lines
  FOR EACH ROW EXECUTE FUNCTION insights_budget_lines_company_chk();

-- ── Change log (audit trail) ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_budget_changes (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  -- nulled when the budget is deleted, so its history survives the budget
  budget_id     INTEGER NULL REFERENCES insights_budgets(id) ON DELETE SET NULL,
  budget_name   TEXT NOT NULL,
  event         TEXT NOT NULL CHECK (event IN ('created','line','renamed','deleted')),
  account_id    INTEGER NULL,
  month_index   SMALLINT NULL CHECK (month_index IS NULL OR month_index BETWEEN 0 AND 11),
  old_amount    NUMERIC(15,2) NULL,
  new_amount    NUMERIC(15,2) NULL,
  detail        TEXT NULL CHECK (detail IS NULL OR char_length(detail) <= 500),
  user_id       INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  user_name     TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_insights_budget_changes_budget ON insights_budget_changes (company_id, budget_id, id DESC);
ALTER TABLE insights_budget_changes ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION insights_budget_changes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Only ON DELETE SET NULL of budget_id / user_id may touch a row; nothing else may change.
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.company_id = OLD.company_id
     AND (NEW.budget_id IS NOT DISTINCT FROM OLD.budget_id OR NEW.budget_id IS NULL)
     AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR NEW.user_id IS NULL)
     AND NEW.budget_name = OLD.budget_name AND NEW.event = OLD.event
     AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id
     AND NEW.month_index IS NOT DISTINCT FROM OLD.month_index
     AND NEW.old_amount IS NOT DISTINCT FROM OLD.old_amount
     AND NEW.new_amount IS NOT DISTINCT FROM OLD.new_amount
     AND NEW.detail IS NOT DISTINCT FROM OLD.detail
     AND NEW.user_name = OLD.user_name AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The budget change log is an audit trail and cannot be changed or deleted';
END $$;

DROP TRIGGER IF EXISTS trg_insights_budget_changes_guard ON insights_budget_changes;
CREATE TRIGGER trg_insights_budget_changes_guard
  BEFORE UPDATE OR DELETE ON insights_budget_changes
  FOR EACH ROW EXECUTE FUNCTION insights_budget_changes_guard();
