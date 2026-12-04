'use strict';

/**
 * ============================================================================
 * Historical customer / supplier documents (migration 209)
 * ============================================================================
 * Sub-ledger HISTORY for a client that moved to Leo: old invoices, receipts /
 * payments, credit notes and adjustments per customer and supplier, so a
 * statement can go back years. The TB opening (opening_balance_batches) already
 * carries the control-account totals, so these documents NEVER create a journal
 * and can never touch the TB, VAT, P&L or sales reports.
 *
 * Read by (and only by):
 *   - services/partyStatement.js        → statements (all documents, own lines)
 *   - customer-invoices.js /aging       → aged debtors (open items, see below)
 *   - suppliers.js /aging               → aged creditors
 *   - reports.js control-account recon  → sub-ledger side
 *
 * Open items (aging + recon) — computeOpenItems():
 *   Historical receipts / credit notes are applied to the OLDEST historical invoice
 *   first (FIFO). After the cutover, the UNALLOCATED part of a live Leo receipt /
 *   payment (not allocated to a live invoice) also settles the oldest historical
 *   open invoice. A live receipt that IS allocated to a live invoice leaves the
 *   history untouched, as the user intended.
 *
 * Sign convention (both party types): + = the party's balance goes up (customer
 * owes us more / we owe the supplier more), − = it goes down.
 *
 * No historical batch for a company → every read helper returns an empty result
 * after one indexed query, so aging / recon / statements are unchanged for them.
 * The helpers also return empty if migration 209 has not been run yet.
 * ============================================================================
 */

const crypto = require('crypto');
const XLSX = require('xlsx');
const db = require('../config/database');
const { getRoleAccount } = require('./accountRoles');
const AuditLogger = require('./auditLogger');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PARTY_TYPES = ['customer', 'supplier'];
const MAX_ROWS_PER_SHEET = 50000;
const EPS = 0.005;

const PARTY = {
  customer: {
    label: 'Customers', table: 'customers', codeColumn: 'customer_number', idColumn: 'customer_id',
    controlRole: 'ar_control',
    liveDocsSql: `
      SELECT customer_id AS party_id, COUNT(*)::int AS n FROM (
        SELECT customer_id FROM customer_invoices WHERE company_id = $1 AND date <= $2 AND status NOT IN ('draft','void','cancelled')
        UNION ALL SELECT customer_id FROM customer_payments WHERE company_id = $1 AND payment_date <= $2 AND is_reversed IS NOT TRUE
        UNION ALL SELECT customer_id FROM customer_credit_notes WHERE company_id = $1 AND credit_note_date <= $2 AND status = 'posted'
      ) x WHERE customer_id IS NOT NULL GROUP BY customer_id`,
    unallocatedSql: `
      SELECT p.customer_id AS party_id, to_char(p.payment_date, 'YYYY-MM-DD') AS date, p.id,
             p.amount - COALESCE((SELECT SUM(a.amount_applied) FROM customer_payment_allocations a WHERE a.payment_id = p.id), 0) AS unallocated
        FROM customer_payments p
       WHERE p.company_id = $1 AND p.is_reversed IS NOT TRUE
         AND p.payment_date > $2 AND p.payment_date <= $3 AND p.customer_id = ANY($4::int[])`,
  },
  supplier: {
    label: 'Suppliers', table: 'suppliers', codeColumn: 'supplier_code', idColumn: 'supplier_id',
    controlRole: 'ap_control',
    liveDocsSql: `
      SELECT supplier_id AS party_id, COUNT(*)::int AS n FROM (
        SELECT supplier_id FROM supplier_invoices WHERE company_id = $1 AND date <= $2 AND status NOT IN ('draft','void','cancelled')
        UNION ALL SELECT supplier_id FROM supplier_payments WHERE company_id = $1 AND payment_date <= $2 AND is_reversed IS NOT TRUE
        UNION ALL SELECT supplier_id FROM supplier_credit_notes WHERE company_id = $1 AND credit_note_date <= $2 AND status = 'posted'
      ) x WHERE supplier_id IS NOT NULL GROUP BY supplier_id`,
    unallocatedSql: `
      SELECT p.supplier_id AS party_id, to_char(p.payment_date, 'YYYY-MM-DD') AS date, p.id,
             p.amount - COALESCE((SELECT SUM(a.amount) FROM supplier_payment_allocations a WHERE a.payment_id = p.id), 0) AS unallocated
        FROM supplier_payments p
       WHERE p.company_id = $1 AND p.is_reversed IS NOT TRUE
         AND p.payment_date > $2 AND p.payment_date <= $3 AND p.supplier_id = ANY($4::int[])`,
  },
};

const isMissingTable = (err) => err && (err.code === '42P01' || /historical_party_(batches|documents)" does not exist/.test(err.message || ''));

// ─── Parsing (pure) ───────────────────────────────────────────────────────────

const SHEET_ALIASES = {
  customer: ['customers', 'customer', 'klante', 'klant', 'debtors', 'debiteure'],
  supplier: ['suppliers', 'supplier', 'verskaffers', 'verskaffer', 'creditors', 'krediteure'],
};

const HEADER_ALIASES = {
  code:        ['code', 'account', 'account code', 'customer code', 'supplier code', 'acc no', 'kode', 'rekening'],
  name:        ['name', 'customer', 'supplier', 'customer name', 'supplier name', 'naam'],
  date:        ['date', 'document date', 'doc date', 'datum'],
  type:        ['type', 'document type', 'doc type', 'tipe'],
  reference:   ['reference', 'ref', 'document number', 'doc no', 'number', 'verwysing'],
  description: ['description', 'details', 'narration', 'beskrywing'],
  amount:      ['amount', 'value', 'bedrag'],
  due_date:    ['due date', 'due', 'vervaldatum'],
};

const TYPE_ALIASES = {
  invoice:     ['invoice', 'inv', 'tax invoice', 'faktuur', 'belastingfaktuur'],
  receipt:     ['receipt', 'payment', 'pmt', 'rec', 'ontvangste', 'betaling'],
  credit_note: ['credit note', 'credit_note', 'creditnote', 'cn', 'kredietnota', 'krediet nota'],
  adjustment:  ['adjustment', 'journal', 'jnl', 'aanpassing', 'joernaal'],
};

const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/\(.*?\)/g, '').replace(/[*:]/g, '').replace(/\s+/g, ' ').trim();

function matchAlias(value, aliases) {
  const v = norm(value);
  for (const [key, list] of Object.entries(aliases)) if (list.includes(v)) return key;
  return null;
}

function normaliseType(value) { return matchAlias(value, TYPE_ALIASES); }

function isoDate(y, m, d) {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Excel serial number, Date, 'YYYY-MM-DD' / 'YYYY/MM/DD' or SA day-first 'DD/MM/YYYY' → 'YYYY-MM-DD' | null. */
function parseDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1 || value > 2958465) return null;
    const p = XLSX.SSF.parse_date_code(value);
    return p ? isoDate(p.y, p.m, p.d) : null;
  }
  if (value instanceof Date) return isNaN(value) ? null : isoDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
  const s = String(value).trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return isoDate(+m[3], +m[2], +m[1]);
  return null;
}

/** 1234.5 | '1 234,50' | 'R1,234.50' | '(500.00)' → number | null. */
function parseAmount(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? round2(value) : null;
  let s = String(value).replace(/[\s ]/g, '').replace(/^R/i, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('R') || s.startsWith('r')) s = s.slice(1);
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma > -1) {
    const decimals = s.length - lastComma - 1;
    s = (decimals <= 2 && s.indexOf(',') === lastComma) ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = parseFloat(s);
  return round2(neg ? -n : n);
}

const cleanText = (v, max) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

/**
 * Read the workbook: one sheet per party type (Customers / Suppliers, Afrikaans
 * names accepted), header row 1. Returns { customer: {rows, errors} | null, supplier: … , errors }.
 */
function parseWorkbook(buffer) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch (e) {
    return { customer: null, supplier: null, errors: ['The file could not be read as an Excel workbook (.xlsx / .xls / .csv).'] };
  }
  const out = { customer: null, supplier: null, errors: [] };
  for (const sheetName of wb.SheetNames) {
    const kind = matchAlias(sheetName, SHEET_ALIASES);
    if (!kind) continue;
    if (out[kind]) { out.errors.push(`More than one ${PARTY[kind].label} sheet — keep one.`); continue; }
    const ws = wb.Sheets[sheetName];
    // blankrows: true keeps row positions, so error messages name the real Excel row
    // (the sheet's used range may start below row 1 → firstRow).
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true });
    const firstRow = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']).s.r + 1 : 1;
    const sheet = { sheetName, rows: [], errors: [] };
    out[kind] = sheet;
    const isBlank = (r) => !r || r.every(c => c == null || String(c).trim() === '');
    let h = 0;
    while (h < aoa.length && isBlank(aoa[h])) h++;
    if (h >= aoa.length) continue;
    const header = aoa[h].map(x => matchAlias(x, HEADER_ALIASES));
    const col = {};
    header.forEach((key, i) => { if (key && col[key] == null) col[key] = i; });
    const missing = ['date', 'type', 'amount'].filter(k => col[k] == null);
    if (col.code == null && col.name == null) missing.unshift('code or name');
    const headerRow = firstRow + h;
    if (missing.length) { sheet.errors.push({ row: headerRow, message: `Missing column(s): ${missing.join(', ')}` }); continue; }
    const body = aoa.slice(h + 1);
    if (body.filter(r => !isBlank(r)).length > MAX_ROWS_PER_SHEET) { sheet.errors.push({ row: headerRow, message: `Too many rows; the limit is ${MAX_ROWS_PER_SHEET} per sheet.` }); continue; }
    body.forEach((r, i) => {
      const get = (k) => (col[k] == null ? null : r[col[k]]);
      if (isBlank(r)) return;
      sheet.rows.push({
        row: headerRow + 1 + i,
        code: get('code'), name: get('name'), date: get('date'), type: get('type'),
        reference: get('reference'), description: get('description'), amount: get('amount'), due_date: get('due_date'),
      });
    });
  }
  if (!out.customer && !out.supplier) out.errors.push('No "Customers" or "Suppliers" sheet found. Use the template.');
  return out;
}

/**
 * Validate + normalise raw sheet rows. Pure.
 * @returns {{ docs: object[], errors: {row,message}[], warnings: string[] }}
 */
function validateRows(rows, cutoverDate) {
  const docs = [], errors = [], warnings = [];
  const seen = new Map(), nameByCode = new Map();
  for (const r of rows) {
    const rowErrors = [];
    const code = cleanText(r.code, 50);
    const name = cleanText(r.name, 255);
    if (!code && !name) rowErrors.push('code or name is required');
    const date = parseDate(r.date);
    if (!date) rowErrors.push(`date "${r.date ?? ''}" is not a valid date (use YYYY-MM-DD or DD/MM/YYYY)`);
    else if (cutoverDate && date > cutoverDate) rowErrors.push(`date ${date} is after the cutover date ${cutoverDate} — capture it in Leo instead`);
    const type = normaliseType(r.type);
    if (!type) rowErrors.push(`type "${r.type ?? ''}" is not one of Invoice, Receipt, Credit note, Adjustment`);
    const raw = parseAmount(r.amount);
    let amount = null;
    if (raw == null) rowErrors.push(`amount "${r.amount ?? ''}" is not a number`);
    else if (Math.abs(raw) < EPS) rowErrors.push('amount may not be zero');
    else if (type === 'invoice') {
      if (raw < 0) rowErrors.push('an invoice amount must be positive (use Credit note or Adjustment for a credit)');
      else amount = raw;
    } else if (type === 'receipt' || type === 'credit_note') amount = -Math.abs(raw);
    else if (type === 'adjustment') amount = raw;
    let dueDate = null;
    if (r.due_date != null && String(r.due_date).trim() !== '') {
      dueDate = parseDate(r.due_date);
      if (!dueDate) rowErrors.push(`due date "${r.due_date}" is not a valid date`);
    }
    if (rowErrors.length) { errors.push({ row: r.row, message: rowErrors.join('; ') }); continue; }

    const partyKey = code ? `c:${code.toLowerCase()}` : `n:${name.toLowerCase()}`;
    if (code && name) {
      const prev = nameByCode.get(code.toLowerCase());
      if (prev && prev.toLowerCase() !== name.toLowerCase()) warnings.push(`Row ${r.row}: code ${code} also appears with the name "${prev}" — the code is used.`);
      else if (!prev) nameByCode.set(code.toLowerCase(), name);
    }
    const reference = cleanText(r.reference, 120);
    const dupKey = [partyKey, date, type, (reference || '').toLowerCase(), amount].join('|');
    if (seen.has(dupKey)) warnings.push(`Row ${r.row} looks like a duplicate of row ${seen.get(dupKey)} (same party, date, type, reference and amount).`);
    else seen.set(dupKey, r.row);
    docs.push({ row: r.row, code, name, partyKey, date, type, reference, description: cleanText(r.description, 500), amount, dueDate });
  }
  return { docs, errors, warnings };
}

// ─── Open items (pure) ────────────────────────────────────────────────────────

const TYPE_ORDER = { invoice: 0, adjustment: 1, credit_note: 2, receipt: 3 };

/**
 * FIFO open items for ONE party.
 * @param docs        historical docs [{ date, type, amount(signed), id|row, dueDate?, reference? }]
 * @param liveCredits live unallocated receipts / payments after cutover [{ date, amount(>0) }]
 * @returns {{ open: object[], unappliedCredit: number, balance: number, consumedByLive: number, liveCreditLeft: number }}
 *   open[i].remaining > 0; unappliedCredit ≥ 0 (historical overpayment);
 *   balance = Σ remaining − unappliedCredit = Σ amounts − consumedByLive.
 */
function computeOpenItems(docs, liveCredits = []) {
  const sorted = [...docs].sort((a, b) =>
    a.date.localeCompare(b.date) || (TYPE_ORDER[a.type] - TYPE_ORDER[b.type]) || ((a.id || a.row || 0) - (b.id || b.row || 0)));
  const open = [];
  let credit = 0;
  const consume = (amt) => {
    for (const item of open) {
      if (amt <= EPS) break;
      if (item.remaining <= EPS) continue;
      const take = Math.min(item.remaining, amt);
      item.remaining = round2(item.remaining - take);
      amt = round2(amt - take);
    }
    return amt;
  };
  for (const d of sorted) {
    const amount = round2(d.amount);
    if (amount > 0) {
      let remaining = amount;
      if (credit > EPS) {
        const take = Math.min(credit, remaining);
        remaining = round2(remaining - take);
        credit = round2(credit - take);
      }
      open.push({ ...d, amount, remaining });
    } else {
      credit = round2(credit + consume(-amount));
    }
  }
  let consumedByLive = 0, liveCreditLeft = 0;
  for (const lc of [...liveCredits].sort((a, b) => a.date.localeCompare(b.date))) {
    const amt = round2(lc.amount);
    if (amt <= EPS) continue;
    const left = consume(amt);
    consumedByLive = round2(consumedByLive + amt - left);
    liveCreditLeft = round2(liveCreditLeft + left);
  }
  const openItems = open.filter(i => i.remaining > EPS);
  const openTotal = round2(openItems.reduce((s, i) => s + i.remaining, 0));
  return { open: openItems, unappliedCredit: credit, balance: round2(openTotal - credit), consumedByLive, liveCreditLeft };
}

/** Age bucket for an item, same buckets as the live aged reports. */
function ageBucket(dueOrDocDate, asAt) {
  const days = Math.floor((Date.parse(asAt + 'T00:00:00Z') - Date.parse(dueOrDocDate + 'T00:00:00Z')) / 86400000);
  if (days <= 0) return 'current';
  if (days <= 30) return 'days30';
  if (days <= 60) return 'days60';
  if (days <= 90) return 'days90';
  return 'days90plus';
}

// ─── Template ────────────────────────────────────────────────────────────────

const TEMPLATE_HEADERS = ['Code', 'Name', 'Date', 'Type', 'Reference', 'Description', 'Amount', 'Due date (optional)'];

function buildTemplate() {
  const wb = XLSX.utils.book_new();
  const instructions = [
    ['Ledger Leo — historical customer & supplier documents'],
    [],
    ['What this is for'],
    ['Old invoices, receipts / payments, credit notes and adjustments, so a customer or supplier statement can go back years.'],
    ['These documents NEVER post to the general ledger or trial balance — your opening TB already carries the totals.'],
    [],
    ['How to fill it in'],
    ['1. Put customer documents on the "Customers" sheet and supplier documents on the "Suppliers" sheet. Leave a sheet empty if you have nothing for it.'],
    ['2. One row per document. Keep row 1 (the headings) as it is.'],
    ['3. Code = the customer / supplier code in Leo (preferred). Name is used when there is no code. Unknown codes / names can be created during the import.'],
    ['4. Date = document date, on or BEFORE the cutover date (the date of your opening trial balance). Use a real Excel date, YYYY-MM-DD or DD/MM/YYYY.'],
    ['5. Type = Invoice, Receipt (customers) / Payment (suppliers), Credit note or Adjustment.'],
    ['6. Amount = the full amount INCLUDING VAT, as a positive number. Receipts / payments and credit notes are subtracted automatically.'],
    ['   Adjustment: positive = the balance goes up, negative = the balance goes down (e.g. a bad debt written off = negative).'],
    ['7. Due date is optional; without it the document date is used for the age analysis.'],
    [],
    ['The check before anything is saved'],
    ['Each customer / supplier balance on the cutover date (sum of its rows) should equal its balance in the age analysis behind your opening TB,'],
    ['and the total must equal the debtors / creditors control account in Leo on the cutover date. Leo shows the difference before you confirm.'],
    [],
    ['Example (Customers sheet)'],
    TEMPLATE_HEADERS,
    ['C001', 'Example Trading', '2024-03-15', 'Invoice', 'INV1001', 'Goods sold', 11500, '2024-04-14'],
    ['C001', 'Example Trading', '2024-04-10', 'Receipt', 'EFT', 'Payment received', 11500, null],
    ['C001', 'Example Trading', '2025-01-20', 'Invoice', 'INV1088', 'Services', 2300, null],
    ['C001', 'Example Trading', '2025-02-05', 'Credit note', 'CN014', 'Discount', 300, null],
    ['C001', 'Example Trading', '2025-02-28', 'Adjustment', 'JNL22', 'Interest charged', 45.5, null],
    ['', '', '', '', '', 'Balance of C001 on cutover:', 2045.5, ''],
  ];
  const ws0 = XLSX.utils.aoa_to_sheet(instructions);
  ws0['!cols'] = [{ wch: 14 }, { wch: 20 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 28 }, { wch: 12 }, { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, ws0, 'Instructions');
  for (const name of ['Customers', 'Suppliers']) {
    const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_HEADERS]);
    ws['!cols'] = [{ wch: 12 }, { wch: 30 }, { wch: 12 }, { wch: 14 }, { wch: 16 }, { wch: 36 }, { wch: 14 }, { wch: 18 }];
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// ─── DB reads (used by statements, aging, recon) ─────────────────────────────

/** Active historical documents for a company + party type (optionally one party). */
async function loadActiveDocs(companyId, partyType, partyId = null) {
  const cfg = PARTY[partyType];
  const params = [companyId, partyType];
  let partyClause = '';
  if (partyId) { params.push(partyId); partyClause = ` AND d.${cfg.idColumn} = $3`; }
  try {
    const { rows } = await db.query(
      `SELECT d.id, d.${cfg.idColumn} AS party_id, to_char(d.doc_date, 'YYYY-MM-DD') AS date, d.doc_type AS type,
              d.reference, d.description, d.amount, to_char(d.due_date, 'YYYY-MM-DD') AS due_date,
              to_char(b.cutover_date, 'YYYY-MM-DD') AS cutover_date
         FROM historical_party_documents d
         JOIN historical_party_batches b ON b.id = d.batch_id
        WHERE d.company_id = $1 AND d.party_type = $2 AND b.status = 'active'${partyClause}
        ORDER BY d.doc_date, d.id`, params);
    return rows.map(r => ({ ...r, party_id: parseInt(r.party_id), amount: parseFloat(r.amount), dueDate: r.due_date }));
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

/**
 * Historical open items per party as at asAt (aging + recon).
 * @returns {Promise<Map<number, ReturnType<typeof computeOpenItems>>>} empty Map when there is no history.
 */
async function historicalOpenItemsByParty(companyId, partyType, asAt, partyId = null) {
  const docs = await loadActiveDocs(companyId, partyType, partyId);
  const result = new Map();
  if (!docs.length) return result;
  const cutover = docs[0].cutover_date; // one active batch per company + party type
  const byParty = new Map();
  for (const d of docs) {
    if (d.date > asAt) continue;
    if (!byParty.has(d.party_id)) byParty.set(d.party_id, []);
    byParty.get(d.party_id).push(d);
  }
  if (!byParty.size) return result;
  const liveByParty = new Map();
  if (asAt > cutover) {
    const { rows } = await db.query(PARTY[partyType].unallocatedSql, [companyId, cutover, asAt, [...byParty.keys()]]);
    for (const r of rows) {
      const amt = round2(r.unallocated);
      if (amt <= EPS) continue;
      const pid = parseInt(r.party_id);
      if (!liveByParty.has(pid)) liveByParty.set(pid, []);
      liveByParty.get(pid).push({ date: r.date, amount: amt, paymentId: r.id });
    }
  }
  for (const [pid, list] of byParty) result.set(pid, computeOpenItems(list, liveByParty.get(pid) || []));
  return result;
}

/** GL balance of the party type's control account as at a date (AR: d−c, AP: c−d). */
async function controlBalanceAt(companyId, partyType, date) {
  const acct = await getRoleAccount(companyId, PARTY[partyType].controlRole);
  if (!acct) return { account: null, balance: null };
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
      WHERE j.company_id = $1 AND j.status IN ('posted', 'reversed') AND j.date <= $2 AND jl.account_id = $3`,
    [companyId, date, acct.id]);
  const d = parseFloat(rows[0].d), c = parseFloat(rows[0].c);
  return { account: { id: acct.id, code: acct.code, name: acct.name }, balance: round2(partyType === 'customer' ? d - c : c - d) };
}

// ─── Batches ─────────────────────────────────────────────────────────────────

async function listBatches(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT b.id, b.party_type, to_char(b.cutover_date, 'YYYY-MM-DD') AS cutover_date, b.source_file_name, b.source_file_sha256,
              b.document_count, b.party_count, b.total_balance, b.control_balance_at_cutover, b.control_difference,
              b.difference_acknowledged, b.status, b.created_at, b.rolled_back_at, b.rollback_reason,
              cu.full_name AS created_by_name, ru.full_name AS rolled_back_by_name
         FROM historical_party_batches b
         LEFT JOIN users cu ON cu.id = b.created_by_user_id
         LEFT JOIN users ru ON ru.id = b.rolled_back_by_user_id
        WHERE b.company_id = $1
        ORDER BY b.created_at DESC`, [companyId]);
    return rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

async function getContext(companyId) {
  const { rows } = await db.query(
    `SELECT to_char(effective_date, 'YYYY-MM-DD') AS effective_date, source_name
       FROM opening_balance_batches WHERE company_id = $1 AND status = 'finalized'
      ORDER BY effective_date DESC LIMIT 1`, [companyId]);
  const batches = await listBatches(companyId);
  return {
    suggestedCutoverDate: rows[0]?.effective_date || null,
    openingBalanceSource: rows[0]?.source_name || null,
    activeBatches: batches.filter(b => b.status === 'active'),
    batches,
  };
}

async function batchDocuments(companyId, batchId) {
  const { rows: b } = await db.query('SELECT id, party_type FROM historical_party_batches WHERE id = $1 AND company_id = $2', [batchId, companyId]);
  if (!b.length) return null;
  const cfg = PARTY[b[0].party_type];
  const { rows } = await db.query(
    `SELECT d.id, d.source_row, to_char(d.doc_date, 'YYYY-MM-DD') AS date, d.doc_type AS type, d.reference, d.description,
            d.amount, to_char(d.due_date, 'YYYY-MM-DD') AS due_date, p.id AS party_id, p.${cfg.codeColumn} AS party_code, p.name AS party_name
       FROM historical_party_documents d JOIN ${cfg.table} p ON p.id = d.${cfg.idColumn}
      WHERE d.batch_id = $1 AND d.company_id = $2
      ORDER BY p.name, d.doc_date, d.id`, [batchId, companyId]);
  return { partyType: b[0].party_type, documents: rows };
}

// ─── Preview / confirm / rollback ────────────────────────────────────────────

async function loadParties(companyId, partyType) {
  const cfg = PARTY[partyType];
  const { rows } = await db.query(`SELECT id, ${cfg.codeColumn} AS code, name FROM ${cfg.table} WHERE company_id = $1`, [companyId]);
  const byCode = new Map(), byName = new Map();
  for (const p of rows) {
    if (p.code && String(p.code).trim()) {
      const k = String(p.code).trim().toLowerCase();
      if (!byCode.has(k)) byCode.set(k, []);
      byCode.get(k).push(p);
    }
    if (p.name) {
      const k = String(p.name).replace(/\s+/g, ' ').trim().toLowerCase();
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(p);
    }
  }
  return { byCode, byName };
}

/** Analyse one party type's rows against the company. No writes. */
async function analysePartyType(companyId, partyType, sheet, cutoverDate, createMissing) {
  const cfg = PARTY[partyType];
  const res = {
    present: !!(sheet && (sheet.rows.length || sheet.errors.length)),
    rowCount: sheet ? sheet.rows.length : 0,
    errors: sheet ? [...sheet.errors] : [], warnings: [], blocking: [],
    documentCount: 0, partyCount: 0, totalBalance: 0,
    controlAccount: null, controlBalance: null, controlDifference: null, needsAcknowledgement: false,
    unknownParties: [], parties: [], existingActiveBatch: null, canConfirm: false,
    _docs: [],
  };
  if (!res.present) return res;

  const v = validateRows(sheet.rows, cutoverDate);
  res.errors.push(...v.errors);
  res.warnings.push(...v.warnings);

  const { rows: active } = await db.query(
    `SELECT id, source_file_name, created_at FROM historical_party_batches WHERE company_id = $1 AND party_type = $2 AND status = 'active'`,
    [companyId, partyType]);
  if (active.length) {
    res.existingActiveBatch = active[0];
    res.blocking.push(`${cfg.label}: an active import already exists ("${active[0].source_file_name}"). Roll it back first, then import the full file again.`);
  }

  // Match parties
  const { byCode, byName } = await loadParties(companyId, partyType);
  const groups = new Map();
  for (const d of v.docs) {
    if (!groups.has(d.partyKey)) groups.set(d.partyKey, { key: d.partyKey, code: d.code, name: d.name, docs: [] });
    const g = groups.get(d.partyKey);
    if (!g.name && d.name) g.name = d.name;
    g.docs.push(d);
  }
  for (const g of groups.values()) {
    let matches = [];
    if (g.code) matches = byCode.get(g.code.toLowerCase()) || [];
    if (!matches.length && g.name) matches = byName.get(g.name.replace(/\s+/g, ' ').toLowerCase()) || [];
    if (matches.length > 1) {
      res.blocking.push(`${g.code || g.name}: matches ${matches.length} ${partyType}s in Leo — give each a unique code and use the code in the file.`);
    }
    g.partyId = matches.length === 1 ? matches[0].id : null;
    if (matches.length === 1) { g.matchedName = matches[0].name; g.matchedCode = matches[0].code; }
    if (!matches.length) {
      if (!g.name) res.errors.push({ row: g.docs[0].row, message: `code ${g.code} is not in Leo and the row has no name to create it with` });
      res.unknownParties.push({ key: g.key, code: g.code, name: g.name, documents: g.docs.length });
    }
  }
  if (res.unknownParties.length && !createMissing) {
    res.blocking.push(`${res.unknownParties.length} ${partyType}(s) are not in Leo yet — tick "create missing" or add them first.`);
  }

  // Live Leo documents dated on/before cutover would be counted twice on the statement.
  const { rows: live } = await db.query(cfg.liveDocsSql, [companyId, cutoverDate]);
  const liveByParty = new Map(live.map(r => [parseInt(r.party_id), r.n]));

  let total = 0;
  for (const g of groups.values()) {
    const balance = round2(g.docs.reduce((s, d) => s + d.amount, 0));
    const fifo = computeOpenItems(g.docs);
    const liveCount = g.partyId ? (liveByParty.get(g.partyId) || 0) : 0;
    if (liveCount) {
      res.blocking.push(`${g.matchedName || g.name || g.code}: already has ${liveCount} Leo document(s) dated on or before ${cutoverDate} — those would be counted twice. Remove that history from the file.`);
    }
    total += balance;
    res.parties.push({
      key: g.key, code: g.matchedCode || g.code, name: g.matchedName || g.name, partyId: g.partyId, isNew: !g.partyId,
      documents: g.docs.length, balance, openInvoices: fifo.open.length, unappliedCredit: fifo.unappliedCredit,
      firstDate: g.docs.reduce((m, d) => (d.date < m ? d.date : m), g.docs[0].date),
      liveDocsOnOrBeforeCutover: liveCount,
    });
  }
  res.parties.sort((a, b) => String(a.name || a.code).localeCompare(String(b.name || b.code)));
  res.documentCount = v.docs.length;
  res.partyCount = groups.size;
  res.totalBalance = round2(total);

  const ctl = await controlBalanceAt(companyId, partyType, cutoverDate);
  res.controlAccount = ctl.account;
  res.controlBalance = ctl.balance;
  if (ctl.balance != null) res.controlDifference = round2(ctl.balance - res.totalBalance);
  res.needsAcknowledgement = ctl.balance == null || Math.abs(res.controlDifference) >= 0.01;
  if (ctl.balance == null) res.warnings.push(`${cfg.label}: the control account role is not set, so the total cannot be checked against the GL.`);

  if (!v.docs.length && !res.errors.length) res.blocking.push(`${cfg.label}: the sheet has no document rows.`);
  res.canConfirm = !res.errors.length && !res.blocking.length && v.docs.length > 0;
  res._docs = [...groups.values()];
  return res;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function assertCutover(cutoverDate) {
  if (!cutoverDate || !/^\d{4}-\d{2}-\d{2}$/.test(cutoverDate) || !parseDate(cutoverDate)) {
    const e = new Error('A valid cutover date (YYYY-MM-DD) is required — normally the date of the opening trial balance.');
    e.status = 400; throw e;
  }
}

async function preview(companyId, { buffer, fileName, cutoverDate, createMissing }) {
  assertCutover(cutoverDate);
  const parsed = parseWorkbook(buffer);
  const out = { fileName, sha256: sha256(buffer), cutoverDate, createMissing: !!createMissing, fileErrors: parsed.errors, parties: {} };
  for (const t of PARTY_TYPES) {
    const a = await analysePartyType(companyId, t, parsed[t], cutoverDate, !!createMissing);
    out.parties[t] = a;
  }
  return out;
}

const stripInternal = (p) => {
  const parties = {};
  for (const [t, a] of Object.entries(p.parties)) { const { _docs, ...rest } = a; parties[t] = rest; }
  return { ...p, parties };
};

async function nextSupplierCode(client, companyId, used) {
  const { rows } = await client.query(`SELECT supplier_code FROM suppliers WHERE company_id = $1 AND supplier_code LIKE 'SUP%'`, [companyId]);
  let max = 0;
  for (const r of rows) { const m = /^SUP(\d+)$/.exec(String(r.supplier_code || '')); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  for (const c of used) { const m = /^SUP(\d+)$/.exec(c); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  const code = `SUP${String(max + 1).padStart(3, '0')}`;
  used.add(code);
  return code;
}

/**
 * Confirm = run the same analysis again on the same file (sha256 must match the
 * preview the user saw), then write everything for the chosen party types in ONE
 * transaction. Returns { batches: [...] }.
 */
async function confirm(companyId, userId, { buffer, fileName, cutoverDate, createMissing, acknowledgeDifference, expectedSha256, partyTypes }) {
  const p = await preview(companyId, { buffer, fileName, cutoverDate, createMissing });
  const fail = (status, message, extra) => { const e = new Error(message); e.status = status; e.details = extra; throw e; };
  if (expectedSha256 && expectedSha256 !== p.sha256) fail(409, 'This is not the file that was previewed. Preview it again.');
  if (p.fileErrors.length) fail(422, p.fileErrors.join(' '));
  const types = (partyTypes && partyTypes.length ? partyTypes : PARTY_TYPES).filter(t => PARTY_TYPES.includes(t) && p.parties[t].present);
  if (!types.length) fail(422, 'Nothing to import — the Customers and Suppliers sheets are empty.');
  for (const t of types) {
    const a = p.parties[t];
    if (!a.canConfirm) fail(422, `${PARTY[t].label}: fix the errors first (${[...a.blocking, ...a.errors.map(e => `row ${e.row}: ${e.message}`)].slice(0, 5).join(' | ')}).`, stripInternal(p));
    if (a.needsAcknowledgement && !acknowledgeDifference) {
      fail(409, `${PARTY[t].label}: the total (${a.totalBalance.toFixed(2)}) differs from the control account (${a.controlBalance == null ? 'not set' : a.controlBalance.toFixed(2)}). Tick "I accept the difference" to continue.`, stripInternal(p));
    }
  }

  const client = await db.getClient();
  const created = [];
  try {
    await client.query('BEGIN');
    for (const t of types) {
      const cfg = PARTY[t];
      const a = p.parties[t];
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`historical_party:${companyId}:${t}`]);
      const { rows: act } = await client.query(
        'SELECT id FROM historical_party_batches WHERE company_id = $1 AND party_type = $2 AND status = $3', [companyId, t, 'active']);
      if (act.length) fail(409, `${cfg.label}: another import was confirmed meanwhile. Refresh.`);

      // Create missing parties
      const usedCodes = new Set();
      let newParties = 0;
      for (const g of a._docs) {
        if (g.partyId) continue;
        if (t === 'customer') {
          const { rows } = await client.query(
            `INSERT INTO customers (company_id, name, customer_number, is_active) VALUES ($1, $2, $3, true) RETURNING id`,
            [companyId, g.name, g.code || null]);
          g.partyId = rows[0].id;
        } else {
          const code = g.code || await nextSupplierCode(client, companyId, usedCodes);
          const { rows } = await client.query(
            `INSERT INTO suppliers (company_id, supplier_code, name, supplier_name, type, payment_terms, is_active)
             VALUES ($1, $2, $3, $3, 'company', 30, true) RETURNING id`,
            [companyId, code, g.name]);
          g.partyId = rows[0].id;
        }
        newParties++;
      }

      const { rows: b } = await client.query(
        `INSERT INTO historical_party_batches
           (company_id, party_type, cutover_date, source_file_name, source_file_sha256, document_count, party_count,
            total_balance, control_balance_at_cutover, control_difference, difference_acknowledged, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [companyId, t, cutoverDate, String(fileName || 'import.xlsx').slice(0, 255), p.sha256, a.documentCount, a.partyCount,
         a.totalBalance, a.controlBalance, a.controlDifference, !!(a.needsAcknowledgement && acknowledgeDifference), userId || null]);
      const batchId = b[0].id;

      const all = [];
      for (const g of a._docs) for (const d of g.docs) all.push([g.partyId, d]);
      for (let i = 0; i < all.length; i += 500) {
        const chunk = all.slice(i, i + 500);
        const values = [], params = [];
        chunk.forEach(([pid, d], j) => {
          const o = j * 11;
          values.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9},$${o + 10},$${o + 11})`);
          params.push(batchId, companyId, t, pid, d.date, d.type, d.reference, d.description, d.amount, d.dueDate, d.row);
        });
        await client.query(
          `INSERT INTO historical_party_documents
             (batch_id, company_id, party_type, ${cfg.idColumn}, doc_date, doc_type, reference, description, amount, due_date, source_row)
           VALUES ${values.join(',')}`, params);
      }
      created.push({ id: batchId, partyType: t, documentCount: a.documentCount, partyCount: a.partyCount, newParties,
        totalBalance: a.totalBalance, controlBalance: a.controlBalance, controlDifference: a.controlDifference });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') { const e = new Error('Another import was confirmed meanwhile. Refresh.'); e.status = 409; throw e; }
    throw err;
  } finally {
    client.release();
  }

  for (const c of created) {
    await AuditLogger.log({
      companyId, actorType: 'USER', actorId: userId, actionType: 'HISTORICAL_DOCS_IMPORTED', entityType: 'historical_party_batch',
      entityId: String(c.id), afterJson: { ...c, cutoverDate, fileName, sha256: p.sha256 },
      reason: c.controlDifference ? `Control difference ${c.controlDifference} acknowledged` : null,
    });
  }
  return { batches: created };
}

async function rollback(companyId, userId, batchId, reason) {
  const why = String(reason || '').trim();
  if (why.length < 3) { const e = new Error('A reason (at least 3 characters) is required to roll back.'); e.status = 400; throw e; }
  const { rows } = await db.query(
    `UPDATE historical_party_batches
        SET status = 'rolled_back', rolled_back_at = NOW(), rolled_back_by_user_id = $3, rollback_reason = $4
      WHERE id = $1 AND company_id = $2 AND status = 'active'
      RETURNING id, party_type, document_count, total_balance`, [batchId, companyId, userId || null, why.slice(0, 1000)]);
  if (!rows.length) { const e = new Error('Active batch not found.'); e.status = 404; throw e; }
  await AuditLogger.log({
    companyId, actorType: 'USER', actorId: userId, actionType: 'HISTORICAL_DOCS_ROLLED_BACK', entityType: 'historical_party_batch',
    entityId: String(batchId), beforeJson: { status: 'active', ...rows[0] }, afterJson: { status: 'rolled_back' }, reason: why,
  });
  return rows[0];
}

module.exports = {
  // pure (exported for tests)
  parseDate, parseAmount, normaliseType, parseWorkbook, validateRows, computeOpenItems, ageBucket, buildTemplate,
  // DB
  loadActiveDocs, historicalOpenItemsByParty, controlBalanceAt, listBatches, getContext, batchDocuments,
  preview, confirm, rollback, stripInternal,
  PARTY_TYPES,
};
