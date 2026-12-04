-- 210 — Ledger Leo: "send me a copy of every invoice email" (2026-12-04, Ruan)
--
-- When ON, emailing an invoice to a customer also sends a SEPARATE email (not
-- cc/bcc) with the same PDF to the company's own contact email. Default OFF, so
-- no company's behaviour changes until it is switched on (Company → Contact).
-- Read by services/customerInvoiceCore.js → emailCustomerInvoice; a missing
-- column is treated as OFF, so code may deploy before this migration runs.

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS invoice_copy_to_self BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN companies.invoice_copy_to_self IS
  'Leo: when true, every invoice emailed to a customer is also emailed (separately, not cc/bcc) to companies.contact_email.';
