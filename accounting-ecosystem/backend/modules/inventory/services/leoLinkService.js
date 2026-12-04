'use strict';

/**
 * ============================================================================
 * Stockton → Ledger Leo link (2026-12-04, migration 212)
 * ============================================================================
 * Decision (Ruan 2026-12-04): ONE journal per day, created as a DRAFT that the
 * accountant posts in Leo. Off for every company until switched on.
 *
 * Source: stock_valuation_movements — the immutable cost ledger the stock RPC
 * writes for every stock change (qty is stored unsigned; the direction is
 * running_qty vs previous_stock). Mapping (in = stock goes up):
 *
 *   receipt     (po_receive, quick_receive)   in : Dr Inventory  / Cr GRNI
 *   sale        (sales_order)                 out: Dr Cost of sales / Cr Inventory
 *   production  (wo_issue, wo_complete, …)    out: Dr Cost of sales / Cr Inventory
 *                                             in : Dr Inventory  / Cr Cost of sales
 *               → net effect on cost of sales = issued − completed (wastage,
 *                 labour absorbed).
 *               WITH a "Work in Progress" account role (2026-12-04, migration 213)
 *               production goes to WIP instead of cost of sales; when a work order
 *               is completed / closed / cancelled and all its movements are in a
 *               journal, its remaining WIP balance (wastage, or materials of a
 *               cancelled order) is closed out to cost of sales in a draft journal.
 *   adjustment  (stock counts, manual, asset parts, anything else)
 *                                             Dr|Cr Stock adjustments / Cr|Dr Inventory
 *   transfer    (warehouse_transfer)          no journal — same company, same account
 *
 * Safety:
 *   - posting goes ONLY through Leo's JournalService.createDraftJournal (balanced,
 *     accounts belong to the company and are postable, locked periods refused);
 *   - a movement can be in at most one live run (unique partial index on
 *     inventory_gl_postings.svm_id) + a per-company advisory lock;
 *   - only movements at/after settings.start_at (the switch-on moment) are posted,
 *     so the opening journal (Stockton's value at switch-on) never double-counts;
 *   - a draft deleted in Leo, or a journal reversed in Leo, frees its movements
 *     for the next run (same pattern as the Assets depreciation runner).
 * ============================================================================
 */

// Lazy: the pure helpers must load without a database (tests).
const db = () => require('../../../config/database').supabase;
const { fetchAllRows } = require('../../payroll/services/fetchAllRows');

const LOCK_NAMESPACE = 212001;            // pg_advisory_lock(namespace, companyId)
const RUN_INTERVAL_MS = 60 * 60 * 1000;   // hourly tick; only finished days are posted by the scheduler
const FIRST_RUN_DELAY_MS = 4 * 60 * 1000;
const STALE_RUN_MS = 30 * 60 * 1000;

const journals = () => require('../../accounting/services/journalService');
const pg = () => require('../../accounting/config/database');
const roles = () => require('../../accounting/services/accountRoles');

const ROLE_FOR = Object.freeze({ inventory: 'inventory', grni: 'grni', cogs: 'cogs', adjustment: 'stock_adjustment', wip: 'inventory_wip' });
const NEEDED_ROLES = ['inventory', 'grni', 'cogs', 'stock_adjustment'];
const OPTIONAL_ROLES = ['inventory_wip'];
const WO_FINAL = ['completed', 'closed', 'cancelled'];

const RECEIPT = new Set(['po_receive', 'quick_receive', 'receipt']);
const SALE = new Set(['sales_order']);
const PRODUCTION = new Set(['wo_issue', 'wo_complete', 'work_order', 'production']);
const TRANSFER = new Set(['warehouse_transfer']);

// ─── Pure helpers (exported for tests) ──────────────────────────────────────

const cents = v => Math.round((parseFloat(v) || 0) * 100);
const fromCents = c => Math.round(c) / 100;

/** SA calendar date (YYYY-MM-DD) of a timestamp. */
function saDate(ts) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(new Date(ts));
}

/** in / out for one valuation row, or null when it cannot be told (→ treated as no value). */
function directionOf(m) {
  const prev = m.previous_stock == null ? null : parseFloat(m.previous_stock);
  const next = m.running_qty == null ? null : parseFloat(m.running_qty);
  if (prev !== null && next !== null && !Number.isNaN(prev) && !Number.isNaN(next) && prev !== next) {
    return next > prev ? 'in' : 'out';
  }
  if (['in', 'return', 'count_adjustment_in'].includes(m.movement_type)) return 'in';
  if (['out', 'count_adjustment_out'].includes(m.movement_type)) return 'out';
  return null;
}

/** Category for one valuation row: receipt | sale | production | adjustment | transfer. */
function categoryOf(m) {
  const src = m.source_type || '';
  if (TRANSFER.has(src) || m.movement_type === 'transfer') return 'transfer';
  if (RECEIPT.has(src)) return 'receipt';
  if (SALE.has(src)) return 'sale';
  if (PRODUCTION.has(src)) return 'production';
  return 'adjustment';
}

const CONTRA = { receipt: 'grni', sale: 'cogs', production: 'cogs', adjustment: 'adjustment' };
const LABEL = {
  'receipt:in':     'Stock received (GRNI)',
  'receipt:out':    'Stock receipts reversed',
  'sale:out':       'Stock sold — cost of sales',
  'sale:in':        'Sales returned to stock',
  'production:out': 'Materials issued to production',
  'production:in':  'Production completed into stock',
  'adjustment:in':  'Stock adjustments — gains (counts, manual)',
  'adjustment:out': 'Stock adjustments — losses (counts, manual, parts used)',
};
const ORDER = Object.keys(LABEL);

/**
 * Build the journal lines for one day's movements.
 * @param {Array} movements stock_valuation_movements rows
 * @param {{inventory:number, grni:number, cogs:number, adjustment:number}} acc account ids
 * @returns {{ lines: Array, totalValue: number, groups: Object }}
 */
function buildJournalLines(movements, acc) {
  const useWip = !!acc.wip;
  const groups = {};
  for (const m of movements) {
    const cat = categoryOf(m);
    if (cat === 'transfer') continue;
    const dir = directionOf(m);
    const value = Math.abs(cents(m.total_cost));
    if (!dir || value === 0) continue;
    const key = `${cat}:${dir}`;
    if (!groups[key]) groups[key] = { count: 0, cents: 0 };
    groups[key].count++;
    groups[key].cents += value;
  }
  const lines = [];
  let total = 0;
  for (const key of ORDER) {
    const g = groups[key];
    if (!g || !g.cents) continue;
    const [cat, dir] = key.split(':');
    const amount = fromCents(g.cents);
    const viaWip = useWip && cat === 'production';
    const contra = viaWip ? acc.wip : acc[CONTRA[cat]];
    const desc = `${LABEL[key]}${viaWip ? ' (WIP)' : ''} — ${g.count} movement${g.count === 1 ? '' : 's'}`;
    if (dir === 'in') {
      lines.push({ accountId: acc.inventory, debit: amount, credit: 0, description: desc });
      lines.push({ accountId: contra, debit: 0, credit: amount, description: desc });
    } else {
      lines.push({ accountId: contra, debit: amount, credit: 0, description: desc });
      lines.push({ accountId: acc.inventory, debit: 0, credit: amount, description: desc });
    }
    total += g.cents;
  }
  return { lines, totalValue: fromCents(total), groups };
}

/**
 * WIP effect of one valuation row: + into WIP (materials issued), − out of WIP
 * (finished goods completed), null when it is not a production row with value.
 */
function wipEffect(m) {
  if (categoryOf(m) !== 'production') return null;
  const dir = directionOf(m);
  const value = Math.abs(cents(m.total_cost));
  if (!dir || !value || m.source_id == null || m.source_id === '') return null;
  return { wo_ref: String(m.source_id), amount: fromCents(dir === 'out' ? value : -value) };
}

/**
 * Close-out lines for finished work orders with WIP left.
 * @param {Array<{wo_ref:string, amount:number}>} items amount + = WIP has a debit balance
 * @param {{wip:number, cogs:number}} acc
 */
function buildCloseoutLines(items, acc) {
  const lines = [];
  let total = 0;
  for (const it of items) {
    const c = cents(it.amount);
    if (!c) continue;
    const amt = fromCents(Math.abs(c));
    const desc = `Work order ${it.wo_ref} finished — WIP left closed to cost of sales`;
    if (c > 0) {
      lines.push({ accountId: acc.cogs, debit: amt, credit: 0, description: desc });
      lines.push({ accountId: acc.wip, debit: 0, credit: amt, description: desc });
    } else {
      lines.push({ accountId: acc.wip, debit: amt, credit: 0, description: desc });
      lines.push({ accountId: acc.cogs, debit: 0, credit: amt, description: desc });
    }
    total += Math.abs(c);
  }
  return { lines, totalValue: fromCents(total) };
}

// ─── Settings / accounts ────────────────────────────────────────────────────

async function getSettings(companyId) {
  const { data, error } = await db().from('inventory_gl_settings').select('*').eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  return data || { company_id: companyId, enabled: false, start_at: null, opening_value: null, opening_journal_id: null };
}

/** The four accounts the link needs, plus which are missing (as role keys). */
async function resolveAccounts(companyId) {
  const { roles: r } = await roles().getAccountRoles(companyId);
  const accounts = {};
  const missing = [];
  for (const key of Object.keys(ROLE_FOR)) {
    const role = ROLE_FOR[key];
    if (r[role]) accounts[key] = r[role].id;
    else if (!OPTIONAL_ROLES.includes(role)) missing.push(role);
  }
  const detail = {};
  for (const role of [...NEEDED_ROLES, ...OPTIONAL_ROLES]) detail[role] = r[role] || null;
  return { accounts, missing, detail };
}

function missingAccountsMessage(missing) {
  const R = roles().ROLES;
  return 'Choose these accounts in Ledger Leo first (Chart of Accounts → Account roles): ' +
    missing.map(k => `${R[k].label} (standard ${R[k].code})`).join('; ') + '.';
}

async function companyHasLeo(companyId) {
  const { data, error } = await db().from('companies').select('modules_enabled').eq('id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  const mods = (data && data.modules_enabled) || [];
  return Array.isArray(mods) ? mods.includes('accounting') : !!mods.accounting;
}

/** Stockton's stock value right now: Σ on hand × average cost (active items). */
async function stocktonValue(companyId) {
  const { data, error } = await fetchAllRows(() => db().from('inventory_items')
    .select('id, current_stock, average_cost').eq('company_id', companyId).eq('is_active', true));
  if (error) throw new Error(error.message);
  let c = 0;
  for (const i of data || []) c += cents((parseFloat(i.current_stock) || 0) * (parseFloat(i.average_cost) || 0));
  return fromCents(c);
}

// ─── Locking ────────────────────────────────────────────────────────────────

async function withCompanyLock(companyId, fn) {
  const client = await pg().getClient();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1, $2) AS got', [LOCK_NAMESPACE, companyId]);
    if (!rows[0] || !rows[0].got) {
      const e = new Error('A Stockton → Leo run for this company is already in progress. Try again in a minute.');
      e.code = 'LOCKED'; e.statusCode = 409;
      throw e;
    }
    try { return await fn(); } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, companyId]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

// ─── Switch on / off ────────────────────────────────────────────────────────

/**
 * Switch the link on. The first time, start_at = now and opening_value = Stockton's
 * value now; switching on again later keeps the original start_at, so movements made
 * while it was off are still posted (no gap, no double count).
 */
async function enable(companyId, userId) {
  if (!(await companyHasLeo(companyId))) {
    const e = new Error('Ledger Leo is not switched on for this company — the stock journals have nowhere to go.');
    e.statusCode = 422; throw e;
  }
  const { missing } = await resolveAccounts(companyId);
  if (missing.length) { const e = new Error(missingAccountsMessage(missing)); e.statusCode = 422; e.missing = missing; throw e; }
  const s = await getSettings(companyId);
  const now = new Date().toISOString();
  const row = { company_id: companyId, enabled: true, updated_by: userId || null, updated_at: now };
  if (!s.start_at) { row.start_at = now; row.opening_value = await stocktonValue(companyId); }
  const { data, error } = await db().from('inventory_gl_settings').upsert(row, { onConflict: 'company_id' }).select().single();
  if (error) throw new Error(error.message);
  return data;
}

async function disable(companyId, userId) {
  const { data, error } = await db().from('inventory_gl_settings')
    .upsert({ company_id: companyId, enabled: false, updated_by: userId || null, updated_at: new Date().toISOString() }, { onConflict: 'company_id' })
    .select().single();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Draft opening journal: Dr Inventory / Cr <contra> for Stockton's value at switch-on.
 * Once only (again only if the earlier draft was deleted in Leo).
 */
async function createOpeningJournal(companyId, userId, contraAccountId) {
  const s = await getSettings(companyId);
  if (!s.start_at) { const e = new Error('Switch the link on first.'); e.statusCode = 422; throw e; }
  if (s.opening_journal_id) {
    const { data: j } = await db().from('journals').select('id, status').eq('id', s.opening_journal_id).eq('company_id', companyId).maybeSingle();
    if (j) { const e = new Error(`The opening journal already exists in Leo (journal ${j.id}, ${j.status}).`); e.statusCode = 409; throw e; }
  }
  const value = parseFloat(s.opening_value) || 0;
  if (value <= 0) { const e = new Error('Stockton had no stock value when the link was switched on — no opening journal is needed.'); e.statusCode = 422; throw e; }
  const { accounts, missing } = await resolveAccounts(companyId);
  if (missing.includes('inventory')) { const e = new Error(missingAccountsMessage(['inventory'])); e.statusCode = 422; throw e; }
  const contraId = parseInt(contraAccountId, 10);
  if (!Number.isInteger(contraId)) { const e = new Error('Choose the account the opening stock value comes from.'); e.statusCode = 400; throw e; }
  if (contraId === accounts.inventory) { const e = new Error('The other side cannot be the Inventory account itself.'); e.statusCode = 400; throw e; }
  const { data: contra, error: cErr } = await db().from('accounts').select('id, code, name, is_active')
    .eq('id', contraId).eq('company_id', companyId).maybeSingle();
  if (cErr) throw new Error(cErr.message);
  if (!contra || contra.is_active === false) { const e = new Error('That account is not an active account of this company.'); e.statusCode = 400; throw e; }

  const date = saDate(s.start_at);
  const desc = `Opening stock value from Stockton at ${date}`;
  const journal = await journals().createDraftJournal({
    companyId, date, reference: `STK-OPEN-${date}`, description: desc, sourceType: 'inventory_opening',
    createdByUserId: userId || null, metadata: { stockton: 'opening', opening_value: value },
    lines: [
      { accountId: accounts.inventory, debit: value, credit: 0, description: desc },
      { accountId: contraId, debit: 0, credit: value, description: desc },
    ],
  });
  const { error } = await db().from('inventory_gl_settings')
    .update({ opening_journal_id: journal.id, updated_by: userId || null, updated_at: new Date().toISOString() }).eq('company_id', companyId);
  if (error) throw new Error(error.message);
  return journal;
}

// ─── Keep runs in step with Leo ─────────────────────────────────────────────

async function releaseRun(runId) {
  const { error } = await db().from('inventory_gl_postings').update({ status: 'released' }).eq('run_id', runId).eq('status', 'active');
  if (error) throw new Error(error.message);
  const { error: cErr } = await db().from('inventory_gl_wip_closeouts').update({ status: 'released' }).eq('run_id', runId).eq('status', 'active');
  if (cErr) throw new Error(cErr.message);
}

async function setRun(runId, fields) {
  const { error } = await db().from('inventory_gl_runs').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', runId);
  if (error) throw new Error(error.message);
}

/**
 * draft deleted in Leo → cancelled (movements free again); draft posted → posted;
 * posted then reversed → reversed (movements free again); a run left 'running'
 * by a crash → linked to its journal if Leo has it, else cancelled.
 */
async function syncRuns(companyId) {
  const stale = new Date(Date.now() - STALE_RUN_MS).toISOString();
  const { data: stuck, error: sErr } = await db().from('inventory_gl_runs').select('id, journal_date')
    .eq('company_id', companyId).eq('status', 'running').lt('updated_at', stale);
  if (sErr) throw new Error(sErr.message);
  for (const r of stuck || []) {
    const { data: j } = await db().from('journals').select('id, status').eq('company_id', companyId)
      .eq('reference', `STK-${r.journal_date}-${r.id}`).maybeSingle();
    if (j) await setRun(r.id, { status: j.status === 'posted' ? 'posted' : 'draft', journal_id: j.id, error: null });
    else { await setRun(r.id, { status: 'cancelled', error: 'interrupted (server restart?) — movements freed for the next run' }); await releaseRun(r.id); }
  }

  const { data: runs, error } = await db().from('inventory_gl_runs').select('id, status, journal_id')
    .eq('company_id', companyId).in('status', ['draft', 'posted']);
  if (error) throw new Error(error.message);
  const ids = (runs || []).map(r => r.journal_id).filter(Boolean);
  const statusById = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data: js, error: jErr } = await db().from('journals').select('id, status').eq('company_id', companyId).in('id', ids.slice(i, i + 200));
    if (jErr) throw new Error(jErr.message);
    for (const j of js || []) statusById.set(j.id, j.status);
  }
  let changed = 0;
  for (const run of runs || []) {
    const js = run.journal_id ? statusById.get(run.journal_id) : undefined;
    if (!js) { await setRun(run.id, { status: 'cancelled', journal_id: null, error: 'draft deleted in Leo — movements freed for the next run' }); await releaseRun(run.id); changed++; }
    else if (js === 'reversed') { await setRun(run.id, { status: 'reversed' }); await releaseRun(run.id); changed++; }
    else if (js === 'posted' && run.status === 'draft') { await setRun(run.id, { status: 'posted' }); changed++; }
  }
  return { changed };
}

// ─── Pending movements ──────────────────────────────────────────────────────

/** Valuation rows at/after start_at (optionally before a SA date) not yet in a live run. */
async function pendingMovements(companyId, startAt, beforeDate) {
  const { data: rows, error } = await fetchAllRows(() => {
    let q = db().from('stock_valuation_movements')
      .select('id, item_id, movement_type, qty, total_cost, previous_stock, running_qty, source_type, source_id, created_at')
      .eq('company_id', companyId).gte('created_at', startAt);
    return q;
  });
  if (error) throw new Error(error.message);
  if (!rows.length) return [];
  const { data: live, error: lErr } = await fetchAllRows(() => db().from('inventory_gl_postings')
    .select('id, svm_id').eq('company_id', companyId).eq('status', 'active'));
  if (lErr) throw new Error(lErr.message);
  const taken = new Set((live || []).map(p => p.svm_id));
  return rows.filter(m => !taken.has(m.id) && (!beforeDate || saDate(m.created_at) < beforeDate));
}

/** WIP left per work order: Σ active postings' wip_amount − Σ active close-outs. */
async function wipBalances(companyId) {
  const { data: posts, error } = await fetchAllRows(() => db().from('inventory_gl_postings')
    .select('id, wo_ref, wip_amount').eq('company_id', companyId).eq('status', 'active').not('wo_ref', 'is', null));
  if (error) throw new Error(error.message);
  const { data: closes, error: cErr } = await fetchAllRows(() => db().from('inventory_gl_wip_closeouts')
    .select('id, wo_ref, amount').eq('company_id', companyId).eq('status', 'active'));
  if (cErr) throw new Error(cErr.message);
  const bal = new Map();
  for (const p of posts || []) bal.set(p.wo_ref, (bal.get(p.wo_ref) || 0) + cents(p.wip_amount));
  for (const c of closes || []) bal.set(c.wo_ref, (bal.get(c.wo_ref) || 0) - cents(c.amount));
  return bal;   // wo_ref → cents
}

/**
 * Close out finished work orders: status completed/closed/cancelled, WIP left ≠ 0,
 * and no production movement of that order still waiting for a journal (otherwise
 * the balance is not final yet — the next run picks it up).
 */
async function closeoutFinishedWorkOrders(companyId, userId, accounts, unclaimedRows) {
  const bal = await wipBalances(companyId);
  const waiting = new Set(unclaimedRows.map(wipEffect).filter(Boolean).map(w => w.wo_ref));
  const refs = [...bal.keys()].filter(ref => bal.get(ref) !== 0 && !waiting.has(ref));
  if (!refs.length) return null;
  const ids = refs.map(r => parseInt(r, 10)).filter(Number.isInteger);
  const finished = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db().from('work_orders').select('id, status')
      .eq('company_id', companyId).in('id', ids.slice(i, i + 200)).in('status', WO_FINAL);
    if (error) throw new Error(error.message);
    for (const w of data || []) finished.add(String(w.id));
  }
  const items = refs.filter(r => finished.has(r)).map(r => ({ wo_ref: r, amount: fromCents(bal.get(r)) }));
  if (!items.length) return null;

  const day = saDate(new Date());
  const { lines, totalValue } = buildCloseoutLines(items, accounts);
  const { data: run, error: rErr } = await db().from('inventory_gl_runs').insert({
    company_id: companyId, journal_date: day, status: 'running',
    movement_count: 0, total_value: totalValue, created_by: userId || null,
  }).select().single();
  if (rErr) throw new Error(rErr.message);
  const { error: iErr } = await db().from('inventory_gl_wip_closeouts')
    .insert(items.map(it => ({ company_id: companyId, wo_ref: it.wo_ref, run_id: run.id, amount: it.amount, status: 'active' })));
  if (iErr) { await setRun(run.id, { status: 'failed', error: iErr.message }); return { day, status: 'failed', error: iErr.message }; }
  try {
    const journal = await journals().createDraftJournal({
      companyId, date: day, reference: `STK-${day}-${run.id}`,
      description: `Stockton WIP close-out — ${items.length} finished work order${items.length === 1 ? '' : 's'}`,
      sourceType: 'inventory', createdByUserId: userId || null,
      metadata: { stockton_run_id: run.id, wip_closeout: items },
      lines,
    });
    await setRun(run.id, { status: 'draft', journal_id: journal.id, error: null });
    return { day, status: 'draft', journal_id: journal.id, value: totalValue, closeout: items.length };
  } catch (err) {
    await releaseRun(run.id);
    await setRun(run.id, { status: 'failed', error: err.message });
    return { day, status: 'failed', error: err.message };
  }
}

// ─── The run ────────────────────────────────────────────────────────────────

/**
 * Create the draft journals for every day with unposted movements.
 * @param {{ includeToday?: boolean }} opts the scheduler posts finished days only;
 *        "Run now" in the screen may include today (later movements today simply go
 *        into a second journal for the same day).
 */
async function runCompany(companyId, userId = null, { includeToday = false } = {}) {
  return withCompanyLock(companyId, async () => {
    const s = await getSettings(companyId);
    if (!s.enabled || !s.start_at) { const e = new Error('The Stockton → Leo link is switched off for this company.'); e.statusCode = 422; throw e; }
    await syncRuns(companyId);

    const today = saDate(new Date());
    const allPending = await pendingMovements(companyId, s.start_at, null);
    const movements = includeToday ? allPending : allPending.filter(m => saDate(m.created_at) < today);
    const { accounts, missing } = await resolveAccounts(companyId);
    if (!movements.length && !accounts.wip) return { created: 0, failed: 0, days: [] };
    if (missing.length) { const e = new Error(missingAccountsMessage(missing)); e.statusCode = 422; throw e; }

    const byDay = new Map();
    for (const m of movements) {
      const d = saDate(m.created_at);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(m);
    }

    const out = { created: 0, failed: 0, days: [] };
    for (const day of [...byDay.keys()].sort()) {
      const dayRows = byDay.get(day);
      const { lines, totalValue } = buildJournalLines(dayRows, accounts);
      const { data: run, error: rErr } = await db().from('inventory_gl_runs').insert({
        company_id: companyId, journal_date: day, status: 'running',
        movement_count: dayRows.length, total_value: totalValue, created_by: userId || null,
      }).select().single();
      if (rErr) throw new Error(rErr.message);

      // Claim the movements first — the unique index refuses a movement already in a live run.
      const claim = dayRows.map(m => {
        const w = accounts.wip ? wipEffect(m) : null;   // remember each work order's WIP share
        return { company_id: companyId, svm_id: m.id, run_id: run.id, status: 'active',
          wo_ref: w ? w.wo_ref : null, wip_amount: w ? w.amount : null };
      });
      let claimErr = null;
      for (let i = 0; i < claim.length && !claimErr; i += 500) {
        const { error } = await db().from('inventory_gl_postings').insert(claim.slice(i, i + 500));
        claimErr = error;
      }
      if (claimErr) {
        await releaseRun(run.id);
        await setRun(run.id, { status: 'cancelled', error: 'movements already taken by another run: ' + claimErr.message });
        out.failed++; out.days.push({ day, status: 'cancelled', error: claimErr.message });
        continue;
      }

      if (!lines.length) {                    // only transfers / zero-cost movements that day
        await setRun(run.id, { status: 'no_value' });
        out.days.push({ day, status: 'no_value', movements: dayRows.length });
        continue;
      }

      try {
        const journal = await journals().createDraftJournal({
          companyId, date: day, reference: `STK-${day}-${run.id}`,
          description: `Stockton stock movements ${day} (${dayRows.length} movement${dayRows.length === 1 ? '' : 's'})`,
          sourceType: 'inventory', createdByUserId: userId || null,
          metadata: { stockton_run_id: run.id, movement_count: dayRows.length },
          lines,
        });
        await setRun(run.id, { status: 'draft', journal_id: journal.id, error: null });
        out.created++; out.days.push({ day, status: 'draft', journal_id: journal.id, value: totalValue, movements: dayRows.length });
      } catch (err) {
        await releaseRun(run.id);
        await setRun(run.id, { status: 'failed', error: err.message });
        out.failed++; out.days.push({ day, status: 'failed', error: err.message });
      }
    }

    if (accounts.wip) {
      const posted = new Set();
      for (const d of out.days) if (d.status === 'draft' || d.status === 'no_value') posted.add(d.day);
      const stillWaiting = allPending.filter(m => !posted.has(saDate(m.created_at)));
      const c = await closeoutFinishedWorkOrders(companyId, userId, accounts, stillWaiting);
      if (c) { out.days.push(c); if (c.status === 'draft') out.created++; else out.failed++; }
    }
    return out;
  });
}

// ─── Status for the screen ──────────────────────────────────────────────────

/** Leo balances (posted + reversed journals, same rule as Leo's reports) for some accounts. */
async function leoBalances(companyId, accountIds) {
  const ids = accountIds.filter(Boolean);
  if (!ids.length) return {};
  const { rows } = await pg().query(
    `SELECT jl.account_id, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
      WHERE j.company_id = $1 AND j.status IN ('posted','reversed') AND jl.account_id = ANY($2::int[])
      GROUP BY jl.account_id`, [companyId, ids]);
  const out = {};
  for (const r of rows) out[r.account_id] = fromCents(cents(r.d) - cents(r.c));   // debit − credit
  return out;
}

async function status(companyId) {
  const s = await getSettings(companyId);
  const [{ accounts, missing, detail }, value, hasLeo] = await Promise.all([
    resolveAccounts(companyId), stocktonValue(companyId), companyHasLeo(companyId),
  ]);
  const { data: runs, error } = await db().from('inventory_gl_runs')
    .select('id, journal_date, journal_id, status, movement_count, total_value, error, created_at')
    .eq('company_id', companyId).order('id', { ascending: false }).limit(30);
  if (error) throw new Error(error.message);

  let pending = { count: 0, value: 0 };
  if (s.start_at) {
    const rows = await pendingMovements(companyId, s.start_at, null);
    const { totalValue } = buildJournalLines(rows, { inventory: 1, grni: 2, cogs: 3, adjustment: 4 });
    pending = { count: rows.length, value: totalValue };
  }
  const bal = await leoBalances(companyId, [accounts.inventory, accounts.grni, accounts.wip]);
  let wipOpen = 0;
  if (accounts.wip) for (const c of (await wipBalances(companyId)).values()) wipOpen += c;
  const inventoryInLeo = accounts.inventory ? (bal[accounts.inventory] || 0) : null;
  const grniInLeo = accounts.grni ? -(bal[accounts.grni] || 0) : null;   // credit balance shown positive
  return {
    settings: s, hasLeo, accounts: detail, missing,
    missingMessage: missing.length ? missingAccountsMessage(missing) : null,
    stocktonValue: value,
    leo: { inventory: inventoryInLeo, grni: grniInLeo, difference: inventoryInLeo === null ? null : fromCents(cents(value) - cents(inventoryInLeo)),
           wip: accounts.wip ? (bal[accounts.wip] || 0) : null },
    wipOpenInRuns: accounts.wip ? fromCents(wipOpen) : null,   // WIP in journals (draft or posted) of unfinished work orders
    pending, runs: runs || [],
  };
}

// ─── Scheduler ──────────────────────────────────────────────────────────────

async function runScheduled() {
  const { data, error } = await db().from('inventory_gl_settings').select('company_id').eq('enabled', true);
  if (error) throw new Error(error.message);
  const summary = { companies: 0, created: 0, failed: 0 };
  for (const row of data || []) {
    try {
      const r = await runCompany(row.company_id, null, { includeToday: false });
      summary.companies++; summary.created += r.created; summary.failed += r.failed;
    } catch (err) {
      if (err.code !== 'LOCKED') console.error(`[stockton-leo] company ${row.company_id}:`, err.message);
    }
  }
  return summary;
}

let _timer = null;
function startLeoLinkScheduler() {
  if (_timer || process.env.STOCKTON_LEO_SCHEDULER === 'off') return;
  const tick = () => runScheduled()
    .then(r => { if (r && (r.created || r.failed)) console.log('[stockton-leo]', JSON.stringify(r)); })
    .catch(err => console.error('[stockton-leo] runner failed:', err.message));
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  if (first.unref) first.unref();
  _timer = setInterval(tick, RUN_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('🔁 Stockton → Leo stock journal scheduler started (hourly, finished days only)');
}

module.exports = {
  // pure
  saDate, directionOf, categoryOf, buildJournalLines, wipEffect, buildCloseoutLines,
  // db
  getSettings, resolveAccounts, stocktonValue, enable, disable, createOpeningJournal,
  syncRuns, runCompany, status, runScheduled, startLeoLinkScheduler, missingAccountsMessage, wipBalances,
};
