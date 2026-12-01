'use strict';

/**
 * Ledger Leo sellable blockers 1–4 (2026-12-01). Fictional data only.
 *
 *   1. Files (bank attachments, OCR invoice originals) go to PRIVATE Supabase Storage,
 *      never the server disk (Render wipes it on every deploy).
 *   2. The period lock fails CLOSED on a DB error; year-end locks the whole financial
 *      year by default, and refuses a period that runs past the year.
 *   3. The bank reconciliation reads every unreconciled row (no 1000-row cap).
 *   4. No Part D leftovers: the hidden Teach Sean / Integrations code and the parallel
 *      browser "ledger" (js/ledger.js) are gone.
 */

const fs = require('fs');
const path = require('path');

// ── Supabase mock: one chainable builder whose final result each test sets ──────
let mockSupabaseResult = { data: [], error: null };
let mockStorageApi;
const mockChain = {};
for (const m of ['from', 'select', 'eq', 'lte', 'gte', 'in', 'order', 'range']) mockChain[m] = jest.fn(() => mockChain);
mockChain.limit = jest.fn(() => Promise.resolve(mockSupabaseResult));
mockChain.then = (resolve, reject) => Promise.resolve(mockSupabaseResult).then(resolve, reject);

jest.mock('../config/database', () => ({
  supabase: {
    from: (...a) => mockChain.from(...a),
    storage: {
      from: () => mockStorageApi,
      getBucket: async () => ({ data: { public: false }, error: null }),
      createBucket: async () => ({ error: null }),
    },
  },
}));
jest.mock('../modules/accounting/config/database', () => ({
  query: jest.fn(),
  getClient: async () => { throw new Error('not used in these tests'); },
}));

const JournalService = require('../modules/accounting/services/journalService');
const { planYearLock } = require('../modules/accounting/routes/yearEnd');
const { createPrivateFileStore } = require('../shared/services/privateFileStore');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ─────────────────────────────────────────────────────────────────────────────
describe('Blocker 2a — period lock fails closed', () => {
  test('DB error → throws (nothing may be written), never "open"', async () => {
    mockSupabaseResult = { data: null, error: { message: 'connection reset' } };
    await expect(JournalService.isPeriodLocked(51, '2026-03-15')).rejects.toThrow(/locked accounting period.*nothing was saved/);
  });

  test('locked row → true; no row → false', async () => {
    mockSupabaseResult = { data: [{ id: 1 }], error: null };
    await expect(JournalService.isPeriodLocked(51, '2026-03-15')).resolves.toBe(true);
    mockSupabaseResult = { data: [], error: null };
    await expect(JournalService.isPeriodLocked(51, '2026-03-15')).resolves.toBe(false);
  });

  test('GET /periods/check also fails closed', () => {
    const src = read('backend/modules/accounting/routes/accounting-periods.js');
    const check = src.slice(src.indexOf("router.get('/check'"), src.indexOf("router.post('/'"));
    expect(check).toMatch(/const \{ data, error \}/);
    expect(check).toMatch(/if \(error\) throw/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Blocker 2b — year-end locks the whole financial year', () => {
  const FY = ['2025-03-01', '2026-02-28'];
  const q = rows => async () => ({ rows });

  test('no periods → one locked period for the whole year', async () => {
    const plan = await planYearLock(q([]), 51, ...FY);
    expect(plan.straddling).toEqual([]);
    expect(plan.inside).toEqual([]);
    expect(plan.gaps).toEqual([{ from: '2025-03-01', to: '2026-02-28' }]);
  });

  test('monthly periods with holes → lock the months, create periods for the holes', async () => {
    const rows = [
      { id: 1, from_date: '2025-03-01', to_date: '2025-03-31', is_locked: true },
      { id: 2, from_date: '2025-04-01', to_date: '2025-04-30', is_locked: false },
      { id: 3, from_date: '2025-07-01', to_date: '2025-07-31', is_locked: false },
    ];
    const plan = await planYearLock(q(rows), 51, ...FY);
    expect(plan.straddling).toEqual([]);
    expect(plan.inside.map(p => p.id)).toEqual([1, 2, 3]);
    expect(plan.gaps).toEqual([
      { from: '2025-05-01', to: '2025-06-30' },
      { from: '2025-08-01', to: '2026-02-28' },
    ]);
  });

  test('periods covering every day → no gaps', async () => {
    const rows = [
      { id: 1, from_date: '2025-03-01', to_date: '2025-08-31', is_locked: false },
      { id: 2, from_date: '2025-09-01', to_date: '2026-02-28', is_locked: false },
    ];
    expect((await planYearLock(q(rows), 51, ...FY)).gaps).toEqual([]);
  });

  test('leap year end date handled (Feb 29)', async () => {
    const rows = [{ id: 1, from_date: '2027-03-01', to_date: '2027-12-31', is_locked: false }];
    const plan = await planYearLock(q(rows), 51, '2027-03-01', '2028-02-29');
    expect(plan.gaps).toEqual([{ from: '2028-01-01', to: '2028-02-29' }]);
  });

  test('a period running past the year (e.g. 6 years) is refused, never locked', async () => {
    const rows = [{ id: 9, from_date: '2020-03-01', to_date: '2026-04-30', is_locked: false }];
    const plan = await planYearLock(q(rows), 51, ...FY);
    expect(plan.straddling.map(p => p.id)).toEqual([9]);
  });

  test('lockPeriod defaults to TRUE; lock is inside the close transaction', () => {
    const src = read('backend/modules/accounting/routes/yearEnd.js');
    expect(src).not.toMatch(/lockPeriod = false \}/); // the old destructuring default
    expect(src).toMatch(/const lockPeriod = !\(req\.body\.lockPeriod === false/);
    const tx = src.slice(src.indexOf("await client.query('BEGIN')"), src.indexOf("await client.query('COMMIT')"));
    expect(tx).toMatch(/UPDATE accounting_periods SET is_locked = true/);
    expect(tx).toMatch(/INSERT INTO accounting_periods/);
    expect(src).toMatch(/leftOpenOnPurpose/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Blocker 1 — files in private storage, never on disk', () => {
  test('privateFileStore.download returns the bytes; remove calls storage', async () => {
    const removed = [];
    mockStorageApi = {
      download: async () => ({ data: { arrayBuffer: async () => Buffer.from('PDF-BYTES') }, error: null }),
      remove: async (paths) => { removed.push(...paths); return { error: null }; },
    };
    const store = createPrivateFileStore('leo-test-bucket');
    expect((await store.download('51/7/x.pdf')).toString()).toBe('PDF-BYTES');
    await store.remove('51/7/x.pdf');
    expect(removed).toEqual(['51/7/x.pdf']);
  });

  test('privateFileStore.download throws when the file is missing', async () => {
    mockStorageApi = { download: async () => ({ data: null, error: { message: 'Object not found' } }) };
    await expect(createPrivateFileStore('leo-test-bucket').download('nope')).rejects.toThrow(/Object not found/);
  });

  test.each([
    ['backend/modules/accounting/routes/bank.js', 'leo-bank-attachments'],
    ['backend/modules/accounting/routes/supplierOcrDrafts.js', 'leo-supplier-invoices'],
  ])('%s uses memory upload + private bucket, no disk', (file, bucket) => {
    const src = read(file);
    expect(src).toContain(`createPrivateFileStore('${bucket}')`);
    expect(src).not.toMatch(/diskStorage|uploads\/accounting|require\('fs'\)|sendFile\(|res\.download\(/);
  });

  test('bank.html attachments call the real API (no demo / simulated upload)', () => {
    const html = read('frontend-accounting/bank.html');
    expect(html).not.toMatch(/demoAttachments|In production, this would|Click OK to simulate|transactionFiles/);
    expect(html).toMatch(/\/bank\/transactions\/\$\{encodeURIComponent\(transactionId\)\}\/attachments/);
    expect(html).toMatch(/\/bank\/attachments\/\$\{attachmentId\}\/download/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Blocker 3 — bank reconciliation reads every unreconciled row', () => {
  test('uses fetchAllRows and checks the error', () => {
    const src = read('backend/modules/accounting/routes/reports.js');
    const route = src.slice(src.indexOf("router.get('/bank-reconciliation'"));
    const block = route.slice(0, route.indexOf('unreconciledTransactions ='));
    expect(block).toMatch(/fetchAllRows\(/);
    expect(block).toMatch(/if \(unreconErr\) throw/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Blocker 4 — no Part D leftovers in Leo', () => {
  test('js/ledger.js (parallel browser ledger) is gone and no page loads it', () => {
    expect(fs.existsSync(path.join(ROOT, 'frontend-accounting/js/ledger.js'))).toBe(false);
    for (const f of ['bank.html', 'vat.html', 'company.html']) {
      expect(read(`frontend-accounting/${f}`)).not.toMatch(/js\/ledger\.js|LedgerSystem/);
    }
  });

  test('company.html no longer writes Sean knowledge / integrations to browser-KV storage', () => {
    const html = read('frontend-accounting/company.html');
    expect(html).not.toMatch(/safeLocalStorage\.setItem/);
    expect(html).not.toMatch(/seanKnowledge_|integrations_\$\{|LorencoIntegrations/);
  });

  test('navigation has no dead "Teach Sean" link', () => {
    expect(read('frontend-accounting/js/navigation.js')).not.toMatch(/#teach-sean/);
  });
});
