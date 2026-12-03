'use strict';

/**
 * ============================================================================
 * Firmflow — Dividends + Dividends Tax cycle (Phase 1, migration 207)
 * ============================================================================
 * Ruan 2026-12-03. A client company declares a dividend; the practice records it,
 * Firmflow splits it over the client's shareholders (Secretarial register), works out
 * Dividends Tax per shareholder (lib/dividend-tax.js) and follows the cycle:
 *
 *   declared → resolution_signed → paid_to_shareholders → return_submitted (DTR01)
 *            → tax_paid → completed            (cancel possible until completed)
 *
 * The practice's compliance register only — NOTHING is posted in the client's books.
 * Phase 2: GET /:id/leo-recon — read-only check against the client's Ledger Leo books
 * (lib/dividend-leo-recon.js): declared, paid to shareholders, tax paid to SARS.
 *
 * Writes run in one Postgres transaction (header + lines + event together) through the
 * shared pg pool — the same database as the Supabase client used for reads.
 * Every query is scoped by the practice's company_id; the client must belong to it.
 * ============================================================================
 */

const express = require('express');
const { supabase } = require('../../config/database');
const db = require('../accounting/config/database');
const { authenticateToken, requireCompany } = require('../../middleware/auth');
const { auditFromReq } = require('../../middleware/audit');
const tax = require('./lib/dividend-tax');
const leoRecon = require('./lib/dividend-leo-recon');

const router = express.Router();
router.use(authenticateToken);
router.use(requireCompany);

const STATUSES = [...tax.STEPS, 'cancelled'];
const OPEN = ['declared', 'resolution_signed', 'paid_to_shareholders', 'return_submitted', 'tax_paid'];
const today = () => new Date().toISOString().slice(0, 10);
const ref = id => 'DIV-' + String(id).padStart(4, '0');
const num = v => (v == null ? null : Number(v));
const userId = req => (req.user && (req.user.userId || req.user.id)) || null;

function fail(res, err, what) {
  if (err && err.status) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[dividends] ${what}:`, err && err.message);
  return res.status(500).json({ error: `Failed to ${what}` });
}

async function verifyClient(cid, clientId) {
  const id = parseInt(clientId, 10);
  if (!id) return null;
  const { data } = await supabase.from('practice_clients')
    .select('id, name, client_type, eco_client_id')
    .eq('id', id).eq('company_id', cid).eq('is_active', true).maybeSingle();
  return data || null;
}

async function shareholdersFor(cid, clientId) {
  const { data, error } = await supabase.from('practice_company_shareholders')
    .select('id, shareholder_name, shareholder_type, shares, percentage, status')
    .eq('company_id', cid).eq('client_id', clientId).order('shareholder_name');
  if (error) throw new Error(error.message);
  return data || [];
}

function shape(row, lines, clientName) {
  return {
    id: row.id, reference: ref(row.id), client_id: row.client_id, client_name: clientName || null,
    description: row.description, declaration_date: row.declaration_date, payment_date: row.payment_date,
    total_amount: num(row.total_amount), standard_rate: num(row.standard_rate),
    total_tax: num(row.total_tax), total_net: num(row.total_net), due_date: row.due_date,
    status: row.status, status_label: tax.STEP_LABELS[row.status] || row.status,
    next_step: row.status === 'cancelled' ? null : tax.nextStep(row.status),
    overdue: OPEN.includes(row.status) && !['tax_paid'].includes(row.status) && row.due_date < today(),
    resolution_date: row.resolution_date, resolution_reference: row.resolution_reference,
    paid_date: row.paid_date, return_submitted_date: row.return_submitted_date, return_reference: row.return_reference,
    tax_paid_date: row.tax_paid_date, tax_paid_amount: num(row.tax_paid_amount), tax_payment_reference: row.tax_payment_reference,
    completed_at: row.completed_at, cancelled_at: row.cancelled_at, cancel_reason: row.cancel_reason, notes: row.notes,
    created_at: row.created_at, updated_at: row.updated_at,
    lines: lines ? lines.map(l => ({
      id: l.id, shareholder_id: l.shareholder_id, shareholder_name: l.shareholder_name, shareholder_type: l.shareholder_type,
      percentage: num(l.percentage), gross_amount: num(l.gross_amount), treatment: l.treatment, tax_rate: num(l.tax_rate),
      tax_amount: num(l.tax_amount), net_amount: num(l.net_amount), exemption_reason: l.exemption_reason,
      declaration_received: l.declaration_received,
    })) : undefined,
  };
}

async function loadOne(cid, id) {
  const { rows } = await db.query(
    `SELECT d.*, c.name AS client_name FROM practice_dividends d
       JOIN practice_clients c ON c.id = d.client_id AND c.company_id = d.company_id
      WHERE d.id = $1 AND d.company_id = $2`, [id, cid]);
  if (!rows.length) return null;
  const { rows: lines } = await db.query(
    `SELECT * FROM practice_dividend_lines WHERE dividend_id = $1 AND company_id = $2 ORDER BY sort_order, id`, [id, cid]);
  return { row: rows[0], lines };
}

async function writeEvent(client, cid, dividendId, eventType, fromStatus, toStatus, actor, notes, metadata) {
  await client.query(
    `INSERT INTO practice_dividend_events (company_id, dividend_id, event_type, from_status, to_status, actor_user_id, notes, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [cid, dividendId, eventType, fromStatus || null, toStatus || null, actor, notes || null, JSON.stringify(metadata || {})]);
}

async function insertLines(client, cid, dividendId, lines) {
  for (const l of lines) {
    await client.query(
      `INSERT INTO practice_dividend_lines
         (company_id, dividend_id, sort_order, shareholder_id, shareholder_name, shareholder_type, percentage,
          gross_amount, treatment, tax_rate, tax_amount, net_amount, exemption_reason, declaration_received)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [cid, dividendId, l.sort_order, l.shareholder_id, l.shareholder_name, l.shareholder_type, l.percentage,
        l.gross_amount, l.treatment, l.tax_rate, l.tax_amount, l.net_amount, l.exemption_reason, l.declaration_received]);
  }
}

/** Shareholder ids sent by the browser must be this client's own shareholders. */
async function checkShareholderIds(cid, clientId, lines) {
  const ids = lines.map(l => l.shareholder_id).filter(Boolean);
  if (!ids.length) return;
  const own = new Set((await shareholdersFor(cid, clientId)).map(s => s.id));
  for (const l of lines) if (l.shareholder_id && !own.has(l.shareholder_id)) l.shareholder_id = null;
}

function validDates(b) {
  if (!tax.isDate(b.declaration_date)) { const e = new Error('Declaration date is required (YYYY-MM-DD)'); e.status = 400; throw e; }
  if (!tax.isDate(b.payment_date)) { const e = new Error('Payment date is required (YYYY-MM-DD)'); e.status = 400; throw e; }
  if (b.payment_date < b.declaration_date) { const e = new Error('The payment date cannot be before the declaration date'); e.status = 400; throw e; }
}

// ── GET /summary ────────────────────────────────────────────────────────────
router.get('/summary', async (req, res) => {
  const cid = req.companyId;
  try {
    const { rows } = await db.query(
      `SELECT status, due_date::text AS due_date, total_tax FROM practice_dividends WHERE company_id = $1`, [cid]);
    const t = today();
    const byStatus = Object.fromEntries(STATUSES.map(s => [s, 0]));
    let overdue = 0, dueSoon = 0, taxOutstanding = 0;
    const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    for (const r of rows) {
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
      const open = OPEN.includes(r.status) && r.status !== 'tax_paid';
      if (open && r.due_date < t) overdue++;
      else if (open && r.due_date <= in30) dueSoon++;
      if (open) taxOutstanding += Number(r.total_tax) || 0;
    }
    res.json({ by_status: byStatus, overdue, due_within_30_days: dueSoon, tax_outstanding: tax.r2(taxOutstanding), total: rows.length });
  } catch (err) { fail(res, err, 'load the dividend summary'); }
});

// ── POST /preview — split + tax before saving (from the shareholder register or given lines)
router.post('/preview', async (req, res) => {
  const cid = req.companyId;
  try {
    const b = req.body || {};
    const client = await verifyClient(cid, b.client_id);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const shareholders = await shareholdersFor(cid, client.id);
    const input = Array.isArray(b.lines) && b.lines.length ? b.lines : tax.linesFromShareholders(shareholders);
    if (!input.length) {
      return res.json({ needs_shareholders: true, shareholders: [], message: 'No active shareholders with a percentage under Secretarial for this client — add them there, or type the shareholders here.' });
    }
    const calc = tax.calculate(b.total_amount, b.payment_date, input);
    res.json({ ...calc, from_register: !(Array.isArray(b.lines) && b.lines.length) });
  } catch (err) { fail(res, err, 'calculate the dividend'); }
});

// ── GET / (list) ────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const cid = req.companyId;
  try {
    const params = [cid];
    let where = 'd.company_id = $1';
    if (req.query.client_id) { params.push(parseInt(req.query.client_id, 10) || -1); where += ` AND d.client_id = $${params.length}`; }
    if (req.query.status && STATUSES.includes(req.query.status)) { params.push(req.query.status); where += ` AND d.status = $${params.length}`; }
    if (req.query.open === 'true') where += ` AND d.status NOT IN ('completed', 'cancelled')`;
    const { rows } = await db.query(
      `SELECT d.*, d.declaration_date::text AS declaration_date, d.payment_date::text AS payment_date, d.due_date::text AS due_date,
              c.name AS client_name
         FROM practice_dividends d
         JOIN practice_clients c ON c.id = d.client_id AND c.company_id = d.company_id
        WHERE ${where}
        ORDER BY (d.status IN ('completed', 'cancelled')), d.due_date, d.id DESC
        LIMIT 500`, params);
    res.json({ dividends: rows.map(r => shape(r, null, r.client_name)) });
  } catch (err) { fail(res, err, 'load dividends'); }
});

// ── GET /client/:clientId/shareholders — for the create form
router.get('/client/:clientId/shareholders', async (req, res) => {
  const cid = req.companyId;
  try {
    const client = await verifyClient(cid, req.params.clientId);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const sh = await shareholdersFor(cid, client.id);
    res.json({ client: { id: client.id, name: client.name }, shareholders: sh, suggested_lines: tax.linesFromShareholders(sh) });
  } catch (err) { fail(res, err, 'load shareholders'); }
});

// ── GET /:id ────────────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  const cid = req.companyId;
  try {
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const { rows: events } = await db.query(
      `SELECT id, event_type, from_status, to_status, actor_user_id, notes, metadata, created_at
         FROM practice_dividend_events WHERE dividend_id = $1 AND company_id = $2 ORDER BY created_at, id`, [id, cid]);
    res.json({ dividend: shape(fixDates(found.row), found.lines, found.row.client_name), events });
  } catch (err) { fail(res, err, 'load the dividend'); }
});

// ── GET /:id/leo-recon — Phase 2: check against the client's Leo books (read-only)
router.get('/:id/leo-recon', async (req, res) => {
  const cid = req.companyId;
  try {
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const row = fixDates(found.row);
    const { data: pc } = await supabase.from('practice_clients').select('eco_client_id')
      .eq('id', row.client_id).eq('company_id', cid).maybeSingle();
    const result = await leoRecon.reconcile({
      db, supabase, user: req.user, practiceId: cid, ecoClientId: pc ? pc.eco_client_id : null,
      dividend: { ...row, total_amount: Number(row.total_amount), total_tax: Number(row.total_tax), total_net: Number(row.total_net),
        tax_paid_amount: row.tax_paid_amount == null ? null : Number(row.tax_paid_amount) },
    });
    res.json(result);
  } catch (err) { fail(res, err, 'check the dividend against Ledger Leo'); }
});

// pg returns DATE as a JS Date — give the browser plain YYYY-MM-DD
function fixDates(row) {
  const out = { ...row };
  for (const k of ['declaration_date', 'payment_date', 'due_date', 'resolution_date', 'paid_date', 'return_submitted_date', 'tax_paid_date']) {
    if (out[k] instanceof Date) {
      const d = out[k];
      out[k] = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
  }
  return out;
}

// ── POST / (declare) ────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  const cid = req.companyId;
  const b = req.body || {};
  let client;
  try {
    validDates(b);
    const pc = await verifyClient(cid, b.client_id);
    if (!pc) return res.status(404).json({ error: 'Client not found' });
    const input = Array.isArray(b.lines) && b.lines.length ? b.lines : tax.linesFromShareholders(await shareholdersFor(cid, pc.id));
    const calc = tax.calculate(b.total_amount, b.payment_date, input);
    await checkShareholderIds(cid, pc.id, calc.lines);

    client = await db.getClient();
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO practice_dividends
         (company_id, client_id, description, declaration_date, payment_date, total_amount, standard_rate,
          total_tax, total_net, due_date, notes, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`,
      [cid, pc.id, (b.description || '').trim().slice(0, 300) || null, b.declaration_date, b.payment_date,
        tax.r2(b.total_amount), calc.standardRate, calc.totalTax, calc.totalNet, calc.dueDate,
        (b.notes || '').trim() || null, userId(req)]);
    const id = rows[0].id;
    await insertLines(client, cid, id, calc.lines);
    await writeEvent(client, cid, id, 'declared', null, 'declared', userId(req), null,
      { total_amount: tax.r2(b.total_amount), total_tax: calc.totalTax, shareholders: calc.lines.length });
    await client.query('COMMIT');
    await auditFromReq(req, 'CREATE', 'practice_dividend', id, { client_id: pc.id, total_amount: tax.r2(b.total_amount), total_tax: calc.totalTax });
    const found = await loadOne(cid, id);
    res.status(201).json({ dividend: shape(fixDates(found.row), found.lines, pc.name), warnings: calc.warnings });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'save the dividend');
  } finally { if (client) client.release(); }
});

// ── PUT /:id — change amount, dates, shareholders (only while 'declared') ────
router.put('/:id', async (req, res) => {
  const cid = req.companyId;
  const b = req.body || {};
  let client;
  try {
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const cur = fixDates(found.row);
    if (cur.status !== 'declared') {
      return res.status(409).json({ error: 'Only a dividend that is still "Declared" can be changed. Step back first if a figure is wrong.', code: 'LOCKED' });
    }
    const merged = {
      declaration_date: b.declaration_date || cur.declaration_date,
      payment_date: b.payment_date || cur.payment_date,
      total_amount: b.total_amount != null ? b.total_amount : cur.total_amount,
    };
    validDates(merged);
    const input = Array.isArray(b.lines) && b.lines.length ? b.lines : found.lines.map(l => ({
      shareholder_id: l.shareholder_id, shareholder_name: l.shareholder_name, shareholder_type: l.shareholder_type,
      percentage: Number(l.percentage), treatment: l.treatment, tax_rate: Number(l.tax_rate),
      exemption_reason: l.exemption_reason, declaration_received: l.declaration_received,
    }));
    const calc = tax.calculate(merged.total_amount, merged.payment_date, input);
    await checkShareholderIds(cid, cur.client_id, calc.lines);

    client = await db.getClient();
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE practice_dividends SET description = $3, declaration_date = $4, payment_date = $5, total_amount = $6,
              standard_rate = $7, total_tax = $8, total_net = $9, due_date = $10, notes = $11, updated_by = $12, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = 'declared'`,
      [id, cid, b.description !== undefined ? ((b.description || '').trim().slice(0, 300) || null) : cur.description,
        merged.declaration_date, merged.payment_date, tax.r2(merged.total_amount), calc.standardRate,
        calc.totalTax, calc.totalNet, calc.dueDate,
        b.notes !== undefined ? ((b.notes || '').trim() || null) : cur.notes, userId(req)]);
    if (!rowCount) { const e = new Error('The dividend changed in the meantime — reload and try again'); e.status = 409; throw e; }
    await client.query('DELETE FROM practice_dividend_lines WHERE dividend_id = $1 AND company_id = $2', [id, cid]);
    await insertLines(client, cid, id, calc.lines);
    await writeEvent(client, cid, id, 'updated', 'declared', 'declared', userId(req), null, {
      before: { total_amount: Number(cur.total_amount), total_tax: Number(cur.total_tax), payment_date: cur.payment_date },
      after: { total_amount: tax.r2(merged.total_amount), total_tax: calc.totalTax, payment_date: merged.payment_date },
    });
    await client.query('COMMIT');
    await auditFromReq(req, 'UPDATE', 'practice_dividend', id, { total_amount: tax.r2(merged.total_amount), total_tax: calc.totalTax });
    const again = await loadOne(cid, id);
    res.json({ dividend: shape(fixDates(again.row), again.lines, again.row.client_name), warnings: calc.warnings });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'change the dividend');
  } finally { if (client) client.release(); }
});

/**
 * What each step needs. Returns the SET fragment values; throws 400 on bad input.
 * Pure apart from the row passed in — exported for tests.
 */
function stepUpdate(to, b, row, lines) {
  const need = (k, label) => {
    if (!tax.isDate(b[k])) { const e = new Error(`${label} is required (YYYY-MM-DD)`); e.status = 400; throw e; }
    return b[k];
  };
  const text = v => (v == null ? null : String(v).trim().slice(0, 200) || null);
  switch (to) {
    case 'resolution_signed':
      return { resolution_date: need('date', 'The date the resolution was signed'), resolution_reference: text(b.reference) };
    case 'paid_to_shareholders': {
      const paid = need('date', 'The date the dividend was paid');
      if (paid < row.declaration_date) { const e = new Error('The payment date cannot be before the declaration date'); e.status = 400; throw e; }
      const missing = (lines || []).filter(l => l.treatment !== 'taxable' && !l.declaration_received);
      if (missing.length && !b.confirm_without_declarations) {
        const e = new Error(`No written declaration yet from ${missing.map(l => l.shareholder_name).join(', ')}. ` +
          'Without it the full rate must be withheld. Mark the declarations as received, or confirm to continue.');
        e.status = 409; e.code = 'DECLARATIONS_MISSING'; throw e;
      }
      if (tax.standardRate(paid) !== Number(row.standard_rate)) {
        const e = new Error('The actual payment date falls under a different Dividends Tax rate — step back to "Declared" and change the payment date first.');
        e.status = 409; throw e;
      }
      return { paid_date: paid, payment_date: paid, due_date: tax.dueDate(paid) };
    }
    case 'return_submitted':
      return { return_submitted_date: need('date', 'The date the DTR01 was submitted'), return_reference: text(b.reference) };
    case 'tax_paid': {
      const date = need('date', 'The date the tax was paid to SARS');
      const amount = b.amount == null || b.amount === '' ? Number(row.total_tax) : Number(b.amount);
      if (!(amount >= 0)) { const e = new Error('The amount paid must be R 0,00 or more'); e.status = 400; throw e; }
      if (Math.abs(amount - Number(row.total_tax)) >= 0.01 && !b.confirm_difference) {
        const e = new Error(`R ${amount.toFixed(2)} paid, but the Dividends Tax is R ${Number(row.total_tax).toFixed(2)}. Confirm to record the difference.`);
        e.status = 409; e.code = 'AMOUNT_DIFFERS'; throw e;
      }
      return { tax_paid_date: date, tax_paid_amount: tax.r2(amount), tax_payment_reference: text(b.reference) };
    }
    case 'completed':
      return { completed_at: new Date().toISOString() };
    default: { const e = new Error('Unknown step'); e.status = 400; throw e; }
  }
}

// Fields cleared again when a step is undone (so "back" really is back).
const UNDO_CLEARS = {
  resolution_signed: ['resolution_date', 'resolution_reference'],
  paid_to_shareholders: ['paid_date'],
  return_submitted: ['return_submitted_date', 'return_reference'],
  tax_paid: ['tax_paid_date', 'tax_paid_amount', 'tax_payment_reference'],
  completed: ['completed_at'],
};

// ── POST /:id/advance — next step ───────────────────────────────────────────
router.post('/:id/advance', async (req, res) => {
  const cid = req.companyId;
  const b = req.body || {};
  let client;
  try {
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const row = fixDates(found.row);
    const to = tax.nextStep(row.status);
    if (!to || row.status === 'cancelled') return res.status(409).json({ error: 'This dividend has no next step' });
    if (b.expected_status && b.expected_status !== row.status) {
      return res.status(409).json({ error: 'The dividend changed in the meantime — reload and try again' });
    }
    const set = stepUpdate(to, b, row, found.lines);
    const cols = Object.keys(set);
    client = await db.getClient();
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE practice_dividends SET status = $3, ${cols.map((c, i) => `${c} = $${i + 5}`).join(', ')},
              updated_by = $4, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = '${row.status}'`,
      [id, cid, to, userId(req), ...cols.map(c => set[c])]);
    if (!rowCount) { const e = new Error('The dividend changed in the meantime — reload and try again'); e.status = 409; throw e; }
    await writeEvent(client, cid, id, 'step', row.status, to, userId(req), (b.notes || '').trim() || null, set);
    await client.query('COMMIT');
    await auditFromReq(req, 'UPDATE', 'practice_dividend', id, { step: to, ...set });
    const again = await loadOne(cid, id);
    res.json({ dividend: shape(fixDates(again.row), again.lines, again.row.client_name) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'record the step');
  } finally { if (client) client.release(); }
});

// ── POST /:id/undo — one step back, reason required ─────────────────────────
router.post('/:id/undo', async (req, res) => {
  const cid = req.companyId;
  const reason = String((req.body || {}).reason || '').trim();
  let client;
  try {
    if (reason.length < 5) return res.status(400).json({ error: 'Give a reason (at least 5 characters)' });
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const row = fixDates(found.row);
    const back = row.status === 'cancelled' ? null : tax.prevStep(row.status);
    if (!back) return res.status(409).json({ error: 'There is no earlier step to go back to' });
    const clear = UNDO_CLEARS[row.status] || [];
    client = await db.getClient();
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE practice_dividends SET status = $3${clear.map(c => `, ${c} = NULL`).join('')}, updated_by = $4, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = '${row.status}'`, [id, cid, back, userId(req)]);
    if (!rowCount) { const e = new Error('The dividend changed in the meantime — reload and try again'); e.status = 409; throw e; }
    await writeEvent(client, cid, id, 'undo', row.status, back, userId(req), reason,
      Object.fromEntries(clear.map(c => [c, row[c] instanceof Date ? row[c].toISOString() : row[c]])));
    await client.query('COMMIT');
    await auditFromReq(req, 'UPDATE', 'practice_dividend', id, { undo: row.status, back_to: back, reason });
    const again = await loadOne(cid, id);
    res.json({ dividend: shape(fixDates(again.row), again.lines, again.row.client_name) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'step back');
  } finally { if (client) client.release(); }
});

// ── POST /:id/cancel ────────────────────────────────────────────────────────
router.post('/:id/cancel', async (req, res) => {
  const cid = req.companyId;
  const reason = String((req.body || {}).reason || '').trim();
  let client;
  try {
    if (reason.length < 5) return res.status(400).json({ error: 'Give a reason (at least 5 characters)' });
    const id = parseInt(req.params.id, 10);
    const found = id ? await loadOne(cid, id) : null;
    if (!found) return res.status(404).json({ error: 'Dividend not found' });
    const row = found.row;
    if (['completed', 'cancelled'].includes(row.status)) {
      return res.status(409).json({ error: row.status === 'completed' ? 'A completed dividend cannot be cancelled — step back first.' : 'Already cancelled' });
    }
    client = await db.getClient();
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE practice_dividends SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = $3, updated_by = $4, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = $5`, [id, cid, reason, userId(req), row.status]);
    if (!rowCount) { const e = new Error('The dividend changed in the meantime — reload and try again'); e.status = 409; throw e; }
    await writeEvent(client, cid, id, 'cancelled', row.status, 'cancelled', userId(req), reason, {});
    await client.query('COMMIT');
    await auditFromReq(req, 'UPDATE', 'practice_dividend', id, { cancelled: true, reason });
    const again = await loadOne(cid, id);
    res.json({ dividend: shape(fixDates(again.row), again.lines, again.row.client_name) });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'cancel the dividend');
  } finally { if (client) client.release(); }
});

module.exports = router;
module.exports.stepUpdate = stepUpdate;
module.exports.UNDO_CLEARS = UNDO_CLEARS;
