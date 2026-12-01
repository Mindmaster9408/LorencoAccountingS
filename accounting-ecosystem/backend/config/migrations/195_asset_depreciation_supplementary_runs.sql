-- ============================================================================
-- Migration 195: Assets — allow supplementary depreciation runs per month
-- ============================================================================
-- 194 allowed only one live run per company per month. Then an asset added
-- AFTER a month was posted (e.g. bought in September, captured in October)
-- could never be depreciated for that month. Found by the Phase 2 E2E on
-- 2026-12-01 in test company 51.
--
-- Double posting stays impossible: uq_asset_dep_entries_live (one live entry
-- per ASSET per month) + the per-company advisory lock in the runner.
-- New rule: at most one run per company may be open (running / failed) at a
-- time — a failed run must be retried or cleared before the next one.
-- Idempotent (CI applies every file on push).
-- ============================================================================
DROP INDEX IF EXISTS uq_asset_dep_runs_live;
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_dep_runs_one_open
  ON asset_depreciation_runs (company_id) WHERE status IN ('running','failed');
