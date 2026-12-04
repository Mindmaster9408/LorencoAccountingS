/**
 * Firmflow add-on "Client Portal" (2026-12-04, migration 214) — pure rules.
 * DB + HTTP path: scripts/e2e/firmflow_client_portal_e2e.js (company 51).
 */
const C = require('../modules/practice/client-portal/core');

describe('token', () => {
  test('raw is 64 hex, only the hash is stored, 45 days valid', () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    const t = C.newToken(now);
    expect(t.raw).toMatch(/^[0-9a-f]{64}$/);
    expect(t.hash).toBe(C.hashToken(t.raw));
    expect(t.hash).not.toBe(t.raw);
    expect(Date.parse(t.expiresAt) - now).toBe(45 * 86400000);
  });
  test('shape check refuses anything that is not 64 hex before touching the database', () => {
    expect(C.looksLikeToken('a'.repeat(64))).toBe(true);
    expect(C.looksLikeToken('A'.repeat(64))).toBe(false);
    expect(C.looksLikeToken('a'.repeat(63))).toBe(false);
    expect(C.looksLikeToken("x' OR 1=1 --")).toBe(false);
    expect(C.looksLikeToken(undefined)).toBe(false);
  });
  test('usable = not revoked and not expired', () => {
    const now = new Date('2026-12-04T10:00:00Z');
    expect(C.tokenUsable({ expires_at: '2026-12-05T00:00:00Z' }, now)).toBe(true);
    expect(C.tokenUsable({ expires_at: '2026-12-03T00:00:00Z' }, now)).toBe(false);
    expect(C.tokenUsable({ expires_at: '2026-12-05T00:00:00Z', revoked_at: '2026-12-04T09:00:00Z' }, now)).toBe(false);
    expect(C.tokenUsable(null, now)).toBe(false);
  });
});

describe('add-on + files', () => {
  test('add-on key in modules_enabled', () => {
    expect(C.hasAddon(['practice', 'client_portal'])).toBe(true);
    expect(C.hasAddon(['practice'])).toBe(false);
    expect(C.hasAddon(null)).toBe(false);
  });
  test('only PDF / images, MIME and extension must both match', () => {
    expect(C.fileAllowed('application/pdf', 'bank.pdf')).toBe(true);
    expect(C.fileAllowed('image/jpeg', 'slip.JPG')).toBe(true);
    expect(C.fileAllowed('application/pdf', 'virus.exe')).toBe(false);
    expect(C.fileAllowed('application/x-msdownload', 'bank.pdf')).toBe(false);
    expect(C.fileAllowed('text/html', 'page.html')).toBe(false);
  });
  test('storage path: company/client/id, safe extension', () => {
    expect(C.storagePath({ companyId: 51, clientId: 7, fileId: 9, sha256: 'abcdef0123456789', originalFilename: 'June Bank.PDF' }))
      .toBe('portal/51/7/9_abcdef012345.pdf');
    expect(C.storagePath({ companyId: 51, clientId: 7, fileId: 9, sha256: 'ab', originalFilename: 'x.p"df' })).toBe('portal/51/7/9_ab.pdf');
  });
});

describe('request status follows the files', () => {
  test('upload: requested / reminder_sent → partially_received; others unchanged', () => {
    expect(C.statusAfterUpload('requested')).toBe('partially_received');
    expect(C.statusAfterUpload('reminder_sent')).toBe('partially_received');
    expect(C.statusAfterUpload('partially_received')).toBe('partially_received');
    expect(C.statusAfterUpload('received')).toBe('received');
  });
  test('accept → received, unless waived/cancelled', () => {
    expect(C.statusAfterAccept('partially_received')).toBe('received');
    expect(C.statusAfterAccept('waived')).toBe('waived');
    expect(C.statusAfterAccept('cancelled')).toBe('cancelled');
  });
  test('reject: back to open only when nothing else is left on the request', () => {
    expect(C.statusAfterReject({ request_status: 'partially_received', reminder_count: 0 }, 0)).toBe('requested');
    expect(C.statusAfterReject({ request_status: 'partially_received', reminder_count: 2 }, 0)).toBe('reminder_sent');
    expect(C.statusAfterReject({ request_status: 'partially_received', reminder_count: 0 }, 1)).toBe('partially_received');
    expect(C.statusAfterReject({ request_status: 'received', reminder_count: 0 }, 0)).toBe('received');
  });
});

describe('email', () => {
  test('lists the outstanding items, carries the link, escapes HTML', () => {
    const m = C.renderPortalEmail({ clientName: 'Acme <b>', firmName: 'Test Practice', url: 'https://x/portal/abc',
      requests: [{ request_title: 'Bank statements — Nov', required_by_date: '2026-12-10' }] });
    expect(m.subject).toBe('Test Practice — documents needed for Acme <b>');
    expect(m.text).toContain('- Bank statements — Nov (by 2026-12-10)');
    expect(m.text).toContain('https://x/portal/abc');
    expect(m.html).toContain('Acme &lt;b&gt;');
    expect(m.html).not.toContain('Acme <b>');
  });
  test('reminder wording + empty list', () => {
    const m = C.renderPortalEmail({ clientName: 'Acme', firmName: 'P', url: 'u', requests: [], reminder: true });
    expect(m.subject).toMatch(/^Reminder: 0 documents/);
    expect(m.text).toMatch(/nothing outstanding/);
  });
  test('portal URL from APP_URL without double slash', () => {
    expect(C.portalUrl('abc', 'https://app.example.com/')).toBe('https://app.example.com/portal/abc');
  });
});
