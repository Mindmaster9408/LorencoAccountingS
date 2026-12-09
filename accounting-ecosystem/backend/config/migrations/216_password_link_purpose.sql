-- ============================================================================
-- Migration 216 — password links: invite vs reset (2026-12-09, Ruan)
-- ============================================================================
-- password_reset_tokens (migration 090) now carries two kinds of one-time link:
--   reset  — "Forgot password?" on the login page, valid 1 hour (existing rows)
--   invite — a new or existing user chooses their own password, valid 7 days
-- Both are emailed (shared/services/passwordLinks.js); only the SHA-256 hash is
-- stored. An invite that was never used is what the ECO Hub shows as
-- "Invite pending" / "Invite expired".
-- ============================================================================

ALTER TABLE password_reset_tokens
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'reset';

ALTER TABLE password_reset_tokens DROP CONSTRAINT IF EXISTS prt_purpose_chk;
ALTER TABLE password_reset_tokens
  ADD CONSTRAINT prt_purpose_chk CHECK (purpose IN ('reset', 'invite'));

CREATE INDEX IF NOT EXISTS idx_pw_link_user_purpose
  ON password_reset_tokens (user_id, purpose, created_at DESC);
