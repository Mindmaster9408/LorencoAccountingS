'use strict';

/**
 * Leo follow-ups (2026-12-02): apply supplier credit, purchase analysis net of credit
 * notes, re-open a closed year, company logo. Fictional data only.
 */

const fs = require('fs');
const path = require('path');

const { parseLogoDataUri, logoBufferFromDataUri } = require('../modules/accounting/services/companyLogo');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 1×1 PNG and a tiny JPEG header — fictional test images
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
const uri = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`;

describe('company logo', () => {
  test('PNG and JPEG accepted; type taken from the bytes', () => {
    expect(parseLogoDataUri(uri('image/png', PNG)).mime).toBe('image/png');
    expect(parseLogoDataUri(uri('image/jpeg', JPG)).mime).toBe('image/jpeg');
    expect(parseLogoDataUri(uri('image/png', JPG)).dataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  test('other formats, fake bytes and > 500 KB are refused', () => {
    expect(() => parseLogoDataUri('data:image/svg+xml;base64,PHN2Zz4=')).toThrow(/PNG or JPG/);
    expect(() => parseLogoDataUri(uri('image/png', Buffer.from('not an image')))).toThrow(/not a valid/);
    const big = Buffer.concat([PNG, Buffer.alloc(501 * 1024)]);
    expect(() => parseLogoDataUri(uri('image/png', big))).toThrow(/under 500 KB/);
    expect(() => parseLogoDataUri('javascript:alert(1)')).toThrow();
  });

  test('a bad stored logo never breaks a PDF (null, not a throw)', () => {
    expect(logoBufferFromDataUri(null)).toBeNull();
    expect(logoBufferFromDataUri('garbage')).toBeNull();
    expect(Buffer.isBuffer(logoBufferFromDataUri(uri('image/png', PNG)))).toBe(true);
  });

  test('PDFs read companies.logo_data; every PDF caller selects it; Leo page saves it', () => {
    expect(read('backend/modules/accounting/services/invoicePdfService.js')).toMatch(/logoBufferFromDataUri\(company\.logo_data\)/);
    for (const f of ['services/customerInvoiceCore.js', 'routes/quotes.js', 'routes/customer-statements.js']) {
      expect(read('backend/modules/accounting/' + f)).toMatch(/logo_url, logo_data, bank_name/);
    }
    const route = read('backend/modules/accounting/routes/company.js');
    expect(route).toMatch(/updates\.logo_data = parseLogoDataUri\(d\.logoData\)\.dataUri/);
    expect(route).toMatch(/router\.get\('\/:id\/logo'/);
    expect(route).toMatch(/hasLogo:\s+!!row\.logo_data/);
    const html = read('frontend-accounting/company.html');
    expect(html).not.toMatch(/previewLogo/);
    expect(html).toMatch(/putLogo\(\{ logoData:/);
    expect(html).not.toMatch(/localStorage\.setItem\([^)]*logo/i);
  });
});

describe('supplier credit allocations', () => {
  test('apply route + service; void takes every allocation off', () => {
    const svc = read('backend/modules/accounting/services/supplierCreditNoteService.js');
    expect(svc).toMatch(/async function applyCredit\(/);
    expect(svc).toMatch(/FROM supplier_credit_note_allocations\s+WHERE credit_note_id = \$1 AND company_id = \$2 ORDER BY id/);
    expect(svc).toMatch(/DELETE FROM supplier_credit_note_allocations WHERE credit_note_id/);
    expect(read('backend/modules/accounting/routes/supplier-credit-notes.js'))
      .toMatch(/router\.post\('\/:id\/apply', authenticate, hasPermission\('ap\.credit_note\.post'\)/);
  });

  test('migration 204: allocations table + backfill + same-supplier trigger', () => {
    const sql = read('backend/config/migrations/204_leo_reopen_year_and_credit_allocations.sql');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS supplier_credit_note_allocations/);
    expect(sql).toMatch(/amount\s+NUMERIC\(14,2\) NOT NULL CHECK \(amount > 0\)/);
    expect(sql).toMatch(/supplier_credit_allocation_check/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM supplier_credit_note_allocations a WHERE a\.credit_note_id = n\.id\)/);
  });
});

describe('purchase analysis', () => {
  test('one computation for JSON + PDF, net of posted credit notes', () => {
    const src = read('backend/modules/accounting/routes/suppliers.js');
    expect((src.match(/await computePurchaseAnalysis\(/g) || []).length).toBe(2);
    const fn = src.slice(src.indexOf('async function computePurchaseAnalysis'), src.indexOf("router.get('/purchase-analysis'"));
    expect(fn).toMatch(/from\('supplier_credit_notes'\)/);
    expect(fn).toMatch(/\.eq\('status', 'posted'\)/);
    expect(fn).toMatch(/e\.spend = r2\(e\.spend - credit\)/);
    expect(fn).toMatch(/from\('supplier_credit_note_lines'\)/);
  });
});

describe('re-open a closed year', () => {
  test('admin only, reason required, newest year first, counter-journal on the year-end', () => {
    const src = read('backend/modules/accounting/routes/yearEnd.js');
    const route = src.slice(src.indexOf("router.post('/records/:id/reopen'"));
    expect(src).toMatch(/router\.post\('\/records\/:id\/reopen', authenticate, requireYearEndAdmin/);
    expect(route).toMatch(/reason\.length < 5/);
    expect(route).toMatch(/LATER_YEAR_CLOSED/);
    expect(route).toMatch(/VALUES \(\$1, \$2, \$3, \$4, 'posted', 'year_end_close'/);
    expect(route).toMatch(/l\.credit \|\| 0, l\.debit \|\| 0/); // lines swapped
    expect(route).toMatch(/UPDATE accounting_periods SET is_locked = false/);
    expect(route).toMatch(/SET status = 'reopened'/);
  });

  test('only LIVE closes count everywhere', () => {
    const src = read('backend/modules/accounting/routes/yearEnd.js');
    expect(src).toMatch(/WHERE company_id = \$1 AND status = 'closed' AND from_date <= \$3/);
    expect(src).toMatch(/r\.status = 'closed' AND j\.date BETWEEN/);
    expect(src).toMatch(/\.eq\('status', 'closed'\)\s+\/\/ a re-opened year/);
    const js = read('backend/modules/accounting/services/journalService.js');
    expect(js).toMatch(/FROM year_end_close_records\s+WHERE company_id = \$1 AND status = 'closed' AND to_date >= \$2/);
    expect(js).toMatch(/originalJournal\.source_type === 'year_end_close'/);
    expect(read('backend/modules/accounting/services/diagnosticsService.js')).toMatch(/AND yec\.status = 'closed'/);
  });

  test('migration 204: status values, live-only unique, reopen columns', () => {
    const sql = read('backend/config/migrations/204_leo_reopen_year_and_credit_allocations.sql');
    expect(sql).toMatch(/CHECK \(status IN \('closed', 'reopened'\)\)/);
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS year_end_close_unique/);
    expect(sql).toMatch(/uq_year_end_close_live[\s\S]*WHERE status = 'closed'/);
    for (const c of ['reopened_at', 'reopened_by_user_id', 'reopen_reason', 'reopen_journal_id']) expect(sql).toContain(c);
  });

  test('screen has the Re-open button', () => {
    expect(read('frontend-accounting/year-end.html')).toMatch(/data-reopen=/);
  });
});

describe('supplier code', () => {
  test('next code = highest SUPnnn + 1 (not count + 1), retried on a race', () => {
    const src = read('backend/modules/accounting/routes/suppliers.js');
    expect(src).toMatch(/const nextSupplierCode = async \(\) =>/);
    expect(src).toContain('/^SUP(\\d+)$/');
    expect(src).toMatch(/insErr\.code === '23505' && \/supplier_code\//);
    expect(src).not.toMatch(/const n = \(count \|\| 0\) \+ 1;\s+supplierCode = `SUP/);
  });
});
