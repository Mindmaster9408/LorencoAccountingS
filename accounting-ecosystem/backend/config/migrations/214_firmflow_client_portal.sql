-- 214 — Firmflow add-on "Client Portal" (2026-12-04, Ruan "bou dit")
-- Plan: docs/PLAN_COLLECTOR_NA_FIRMFLOW.md
--
-- Collector's client upload link + file storage + staff review move INTO Firmflow,
-- on top of Firmflow's existing practice_document_requests (which stay the only
-- checklist + status). Gated per practice by the add-on key 'client_portal'
-- (eco_clients.addons of the practice's own row, mirrored to companies.modules_enabled).
--
-- The collector_* tables are NOT touched here (0 rows; dropped in a later migration
-- once this path is tested — Ruan's "ja" needed).
-- Files go to the existing private bucket 'collector-documents' (already created).

BEGIN;

-- One live link per client. Sending again rotates the hash (old link stops working).
CREATE TABLE IF NOT EXISTS practice_portal_tokens (
  id            SERIAL PRIMARY KEY,
  company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  client_id     INTEGER NOT NULL REFERENCES practice_clients(id) ON DELETE CASCADE,
  token_hash    TEXT    NOT NULL UNIQUE,
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ NULL,
  last_used_at  TIMESTAMPTZ NULL,
  sent_to       TEXT    NULL,
  created_by    INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_portal_token_client UNIQUE (client_id)
);
CREATE INDEX IF NOT EXISTS idx_portal_tokens_company ON practice_portal_tokens (company_id);

CREATE TABLE IF NOT EXISTS practice_document_files (
  id                     SERIAL PRIMARY KEY,
  company_id             INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  client_id              INTEGER NOT NULL REFERENCES practice_clients(id) ON DELETE CASCADE,
  request_id             INTEGER NULL REFERENCES practice_document_requests(id) ON DELETE SET NULL,  -- NULL = not on the list
  status                 TEXT    NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','accepted','rejected')),
  original_filename      TEXT    NULL,
  mime_type              TEXT    NULL,
  size_bytes             INTEGER NULL,
  sha256                 TEXT    NULL,
  possible_duplicate     BOOLEAN NOT NULL DEFAULT false,
  storage_bucket         TEXT    NOT NULL DEFAULT 'collector-documents',
  storage_path           TEXT    NOT NULL,
  uploaded_via           TEXT    NOT NULL DEFAULT 'portal' CHECK (uploaded_via IN ('portal','staff')),
  uploaded_via_token_id  INTEGER NULL REFERENCES practice_portal_tokens(id) ON DELETE SET NULL,
  uploaded_ip            TEXT    NULL,
  uploaded_user_agent    TEXT    NULL,
  client_note            TEXT    NULL,
  uploaded_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by            INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at            TIMESTAMPTZ NULL,
  reject_reason          TEXT    NULL,
  reviewer_notes         TEXT    NULL,
  retain_until           DATE    NOT NULL DEFAULT ((CURRENT_DATE + INTERVAL '7 years')::date),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_doc_files_client   ON practice_document_files (company_id, client_id);
CREATE INDEX IF NOT EXISTS idx_doc_files_request  ON practice_document_files (request_id);
CREATE INDEX IF NOT EXISTS idx_doc_files_pending  ON practice_document_files (company_id) WHERE status = 'uploaded';

-- Server uses the service role (bypasses RLS); RLS on so the anon key reads nothing.
ALTER TABLE practice_portal_tokens  ENABLE ROW LEVEL SECURITY;
ALTER TABLE practice_document_files ENABLE ROW LEVEL SECURITY;

-- CLAUDE.md Part H2: both sandboxes get every add-on (eco_clients 44/64 → companies 51/61).
UPDATE eco_clients SET addons = array_append(COALESCE(addons, '{}'), 'client_portal')
 WHERE id IN (44, 64) AND NOT ('client_portal' = ANY(COALESCE(addons, '{}')));
UPDATE companies SET modules_enabled = array_append(COALESCE(modules_enabled, '{}'), 'client_portal')
 WHERE id IN (51, 61) AND NOT ('client_portal' = ANY(COALESCE(modules_enabled, '{}')));

COMMIT;
