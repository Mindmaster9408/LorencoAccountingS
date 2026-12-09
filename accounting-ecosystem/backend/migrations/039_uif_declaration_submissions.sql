-- 039_uif_declaration_submissions.sql — Paytime RS-08b (Ruan 2026-12-09)
-- Paytime e-mails the monthly UIF declaration file (Dept of Labour spec E031 / E03) to the Fund and
-- reads the Fund's replies from a dedicated mailbox, so each declaration shows sent → received →
-- accepted / accepted with warnings / rejected.
-- New tables only; nothing existing changes.

CREATE TABLE IF NOT EXISTS payroll_uif_submissions (
  id               BIGSERIAL PRIMARY KEY,
  company_id       INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period_key       TEXT    NOT NULL,                       -- 'YYYY-MM'
  mode             TEXT    NOT NULL CHECK (mode IN ('LIVE', 'TEST')),
  file_name        TEXT    NOT NULL,                       -- uuuuuuuu.nnn (spec §12)
  uif_reference    TEXT    NOT NULL,                       -- 9 digits, zero-filled
  employee_count   INTEGER NOT NULL DEFAULT 0,
  total_gross      NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_uif_base   NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_uif        NUMERIC(15,2) NOT NULL DEFAULT 0,
  file_content     TEXT    NOT NULL,                       -- exactly what was sent (audit)
  sent_to          TEXT    NOT NULL,
  reply_mailbox    TEXT    NOT NULL,
  message_id       TEXT,                                    -- Message-ID of the outgoing e-mail
  status           TEXT    NOT NULL DEFAULT 'sending'
                   CHECK (status IN ('sending', 'sent', 'failed', 'received', 'accepted', 'accepted_with_warnings', 'rejected')),
  status_detail    TEXT,
  sent_by          INTEGER,
  sent_at          TIMESTAMPTZ,
  last_reply_at    TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_uif_submissions_company_period ON payroll_uif_submissions (company_id, period_key);
CREATE INDEX IF NOT EXISTS idx_uif_submissions_match ON payroll_uif_submissions (uif_reference, file_name);

CREATE TABLE IF NOT EXISTS payroll_uif_replies (
  id               BIGSERIAL PRIMARY KEY,
  submission_id    BIGINT REFERENCES payroll_uif_submissions(id) ON DELETE SET NULL,
  company_id       INTEGER REFERENCES companies(id) ON DELETE SET NULL,   -- null until matched
  message_id       TEXT    NOT NULL UNIQUE,                 -- dedupe: a reply is stored once
  from_address     TEXT,
  subject          TEXT,
  received_at      TIMESTAMPTZ,
  body_text        TEXT,                                    -- full text kept: the Fund's format is undocumented
  attachment_names TEXT[],
  classification   TEXT    NOT NULL DEFAULT 'unknown'
                   CHECK (classification IN ('receipt', 'accepted', 'warnings', 'rejected', 'unknown')),
  match_method     TEXT,                                    -- 'file_name' | 'reference_period' | 'manual' | null
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_uif_replies_submission ON payroll_uif_replies (submission_id);
CREATE INDEX IF NOT EXISTS idx_uif_replies_unmatched ON payroll_uif_replies (created_at) WHERE submission_id IS NULL;

-- Server-side access only (backend uses the service role); keep anon/auth keys out, like the other payroll tables.
ALTER TABLE payroll_uif_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_uif_replies     ENABLE ROW LEVEL SECURITY;
