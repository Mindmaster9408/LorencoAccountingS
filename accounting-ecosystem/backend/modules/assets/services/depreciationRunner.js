'use strict';

/**
 * ============================================================================
 * Assets — depreciation runs + disposal journals in Ledger Leo
 * ============================================================================
 * Posting goes ONLY through Leo's own JournalService (createDraftJournal then
 * postJournal), so Leo's checks all apply: balanced lines, accounts belong to
 * the company and are postable, locked periods refused.
 *
 * Safety:
 *   - one live entry per asset per month (unique index) + a per-company
 *     Postgres advisory lock + at most one open run per company (migration 195);
 *     a later supplementary run for an already-posted month is allowed for
 *     assets that were added afterwards;
 *   - months are run OLDEST FIRST (reducing balance depends on order);
 *   - a run's lines are written as 'pending' entries before the journal is
 *     posted; if posting fails the run is 'failed' and is retried on the same
 *     journal (never a second journal);
 *   - a depreciation journal reversed in Leo is detected: its entries become
 *     'reversed' and the month can be run again.
 * Decision (Ruan 2026-12-01): journals are posted automatically.
 * ============================================================================
 */

const { supabase } = require('../../../config/database');
const { todaySA } = require('../../../shared/utils/expiry');
const { fetchAllRows } = require('../../payroll/services/fetchAllRows');
const C = require('./depreciationCalc');

const LOCK_NAMESPACE = 194001;       // pg_advisory_lock(namespace, companyId)
const MAX_MONTHS_PER_TICK = 24;      // scheduler catch-up guard per company per run
const RUN_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000;

const journals = () => require('../../accounting/services/journalService');
const pg = () => require('../../accounting/config/database');

async function loadSettings(companyId) {
  const { data, error } = await supabase.from('asset_settings').select('*').eq('company_id', companyId).maybeSingle();
  if (error) throw error;
  return data || { company_id: companyId, auto_depreciation: true, reminders_enabled: false, reminder_recipients: null,
    disposal_clearing_account_id: null, disposal_gain_loss_account_id: null };
}

/** Marks entries/runs whose Leo journal was reversed or deleted, so the month can be redone. */
async function syncWithLeo(companyId) {
  // A run left 'running' by a crash would block every later run (one open run per
  // company): after 30 minutes it becomes 'failed' (has a draft journal → retry) or
  // 'cancelled' (no journal yet → nothing happened in Leo).
  const stale = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data: stuck } = await supabase.from('asset_depreciation_runs').select('id, journal_id')
    .eq('company_id', companyId).eq('status', 'running').lt('updated_at', stale);
  for (const r of stuck || []) {
    const next = r.journal_id ? 'failed' : 'cancelled';
    await supabase.from('asset_depreciation_runs').update({ status: next, error: 'interrupted (server restart?)', updated_at: new Date().toISOString() }).eq('id', r.id).eq('status', 'running');
    if (next === 'cancelled') await supabase.from('asset_depreciation_entries').update({ status: 'cancelled' }).eq('run_id', r.id).eq('status', 'pending');
  }

  const { data: runs, error } = await supabase.from('asset_depreciation_runs')
    .select('id, status, journal_id').eq('company_id', companyId).in('status', ['posted', 'failed']);
  if (error) throw error;
  const ids = (runs || []).map(r => r.journal_id).filter(Boolean);
  const statusById = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data: js, error: jErr } = await supabase.from('journals').select('id, status')
      .eq('company_id', companyId).in('id', ids.slice(i, i + 200));
    if (jErr) throw jErr;
    for (const j of js || []) statusById.set(j.id, j.status);
  }
  const now = new Date().toISOString();
  for (const run of runs || []) {
    const js = run.journal_id ? statusById.get(run.journal_id) : null;
    let next = null, entryStatus = null;
    if (run.status === 'posted' && js === 'reversed') { next = 'reversed'; entryStatus = 'reversed'; }
    else if (run.status === 'failed' && !js) { next = 'cancelled'; entryStatus = 'cancelled'; }  // draft deleted in Leo
    else if (run.status === 'failed' && js === 'posted') { next = 'posted'; entryStatus = 'posted'; } // posted by hand in Leo
    if (!next) continue;
    await supabase.from('asset_depreciation_runs').update({ status: next, updated_at: now }).eq('id', run.id);
    await supabase.from('asset_depreciation_entries').update({ status: entryStatus, updated_at: now })
      .eq('run_id', run.id).in('status', ['pending', 'posted']);
  }
}

/** Live (pending or posted) entries per asset: Map<assetId, Map<period, amount>>. */
async function liveEntries(companyId) {
  const { data, error } = await fetchAllRows(() => supabase.from('asset_depreciation_entries')
    .select('id, asset_id, period_key, amount, status').eq('company_id', companyId).in('status', ['pending', 'posted']));
  if (error) throw new Error(error.message);
  const map = new Map();
  for (const e of data || []) {
    if (!map.has(e.asset_id)) map.set(e.asset_id, new Map());
    map.get(e.asset_id).set(e.period_key, Number(e.amount));
  }
  return map;
}

async function depreciableAssets(companyId) {
  const { data, error } = await fetchAllRows(() => supabase.from('assets').select('*')
    .eq('company_id', companyId).neq('depreciation_method', 'none'));
  if (error) throw new Error(error.message);
  return data || [];
}

/**
 * Where the company stands: per asset schedule summary, pending months and
 * which assets are not linked yet.
 */
async function companyState(companyId, today = todaySA()) {
  await syncWithLeo(companyId);
  const through = C.lastCompleteMonth(today);
  const [assets, entries, runs] = await Promise.all([
    depreciableAssets(companyId),
    liveEntries(companyId),
    supabase.from('asset_depreciation_runs').select('id, period_key, status, journal_id, total, asset_count, error, triggered_by, created_at')
      .eq('company_id', companyId).order('period_key', { ascending: false }).order('id', { ascending: false }).limit(36),
  ]);
  if (runs.error) throw runs.error;

  const pendingMonths = new Set();
  const notLinked = [];
  const perAsset = [];
  for (const a of assets) {
    const reason = C.eligibility(a);
    const s = C.buildSchedule(a, entries.get(a.id) || new Map(), through);
    if (reason) { notLinked.push({ assetId: a.id, name: a.name, reason }); continue; }
    s.pending.forEach(p => pendingMonths.add(p));
    perAsset.push({ assetId: a.id, name: a.name, accumulated: s.accumulated, pending: s.pending.length });
  }
  const pending = [...pendingMonths].sort();
  return { through, pending, oldestPending: pending[0] || null, notLinked, assets: perAsset, runs: runs.data || [] };
}

async function withCompanyLock(companyId, fn) {
  const client = await pg().getClient();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1, $2) AS got', [LOCK_NAMESPACE, companyId]);
    if (!rows[0] || !rows[0].got) {
      const e = new Error('A depreciation run for this company is already in progress. Try again in a minute.');
      e.code = 'LOCKED';
      throw e;
    }
    try { return await fn(); } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_NAMESPACE, companyId]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

async function postRunJournal(run, companyId, userId) {
  const J = journals();
  await J.postJournal(run.journal_id, companyId, userId || null);
  const now = new Date().toISOString();
  await supabase.from('asset_depreciation_entries').update({ status: 'posted', updated_at: now }).eq('run_id', run.id).eq('status', 'pending');
  await supabase.from('asset_depreciation_runs').update({ status: 'posted', error: null, updated_at: now }).eq('id', run.id);
}

/**
 * Run (create + post) depreciation for ONE month. Must be the oldest pending month.
 * @returns {{ status, runId, journalId, total, assetCount }}
 */
async function runMonth(companyId, period, { userId = null, trigger = 'manual', today = todaySA() } = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period))) throw Object.assign(new Error('period must be YYYY-MM'), { code: 'BAD_INPUT' });
  return withCompanyLock(companyId, async () => {
    const state = await companyState(companyId, today);
    if (C.monthIndex(period) > C.monthIndex(state.through)) {
      throw Object.assign(new Error(`${period} has not ended yet — the last month that can be depreciated is ${state.through}.`), { code: 'BAD_INPUT' });
    }
    if (!state.pending.includes(period)) {
      throw Object.assign(new Error(`Nothing to depreciate for ${period} (already posted, or no linked asset needs it).`), { code: 'NOTHING' });
    }
    if (state.oldestPending !== period) {
      throw Object.assign(new Error(`Run ${state.oldestPending} first — months are posted oldest first.`), { code: 'ORDER' });
    }

    const assets = await depreciableAssets(companyId);
    const entries = await liveEntries(companyId);
    const lines = [];
    const rows = [];
    for (const a of assets) {
      if (C.eligibility(a)) continue;
      const sched = C.buildSchedule(a, entries.get(a.id) || new Map(), period);
      const row = sched.rows.find(r => r.period === period && !r.posted);
      if (!row || row.amount <= 0) continue;
      const label = [a.name, a.registration_number].filter(Boolean).join(' ');
      lines.push({ accountId: a.leo_expense_account_id, debit: row.amount, credit: 0, description: `Depreciation ${period} — ${label}` });
      lines.push({ accountId: a.leo_accum_account_id, debit: 0, credit: row.amount, description: `Accumulated depreciation ${period} — ${label}` });
      rows.push({ asset_id: a.id, amount: row.amount });
    }
    if (!rows.length) throw Object.assign(new Error(`Nothing to depreciate for ${period}.`), { code: 'NOTHING' });
    const total = Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;

    // A failed run must be dealt with first (one open run per company — migration 195).
    if (state.runs.some(r => r.status === 'failed' || r.status === 'running')) {
      throw Object.assign(new Error('An earlier depreciation run failed or is still running — retry it on the Depreciation tab first.'), { code: 'ORDER' });
    }
    // Supplementary run for a month already posted (an asset added later) gets its own reference.
    const earlier = state.runs.filter(r => r.period_key === period && r.status === 'posted').length;
    const reference = earlier ? 'DEP-' + period + '-' + (earlier + 1) : 'DEP-' + period;

    // 1. run row — the one-open-run index (migration 195) blocks a parallel run
    const { data: run, error: runErr } = await supabase.from('asset_depreciation_runs').insert({
      company_id: companyId, period_key: period, status: 'running', total, asset_count: rows.length,
      triggered_by: trigger, created_by_user_id: userId,
    }).select().single();
    if (runErr) throw runErr;

    try {
      // 2. draft journal through Leo (balanced, postable, period not locked)
      const journal = await journals().createDraftJournal({
        companyId, date: C.lastDayOf(period), reference,
        description: `Depreciation ${period} (Assets register, ${rows.length} asset${rows.length === 1 ? '' : 's'})`,
        sourceType: 'asset_depreciation', createdByUserId: userId, lines,
        metadata: { module: 'assets', run_id: run.id, period },
      });
      await supabase.from('asset_depreciation_runs').update({ journal_id: journal.id, updated_at: new Date().toISOString() }).eq('id', run.id);
      run.journal_id = journal.id;

      // 3. entries as pending, then 4. post
      const { error: eErr } = await supabase.from('asset_depreciation_entries').insert(
        rows.map(r => ({ company_id: companyId, asset_id: r.asset_id, run_id: run.id, period_key: period, amount: r.amount, status: 'pending' })));
      if (eErr) throw eErr;
      await postRunJournal(run, companyId, userId);
      return { status: 'posted', runId: run.id, journalId: journal.id, total, assetCount: rows.length };
    } catch (err) {
      const status = run.journal_id ? 'failed' : 'cancelled';     // no journal yet → nothing to retry
      await supabase.from('asset_depreciation_runs').update({ status, error: String(err.message).slice(0, 1000), updated_at: new Date().toISOString() }).eq('id', run.id);
      if (status === 'cancelled') {
        await supabase.from('asset_depreciation_entries').update({ status: 'cancelled' }).eq('run_id', run.id).eq('status', 'pending');
      }
      throw Object.assign(new Error(`Depreciation for ${period} was not posted: ${err.message}`), { code: 'POST_FAILED', runId: run.id });
    }
  });
}

/** Retry posting a failed run on its existing draft journal. */
async function retryRun(companyId, runId, { userId = null } = {}) {
  return withCompanyLock(companyId, async () => {
    await syncWithLeo(companyId);
    const { data: run, error } = await supabase.from('asset_depreciation_runs').select('*')
      .eq('id', runId).eq('company_id', companyId).maybeSingle();
    if (error) throw error;
    if (!run) throw Object.assign(new Error('Run not found'), { code: 'NOT_FOUND' });
    if (run.status !== 'failed' || !run.journal_id) throw Object.assign(new Error(`This run is ${run.status} — nothing to retry.`), { code: 'NOTHING' });
    try {
      await postRunJournal(run, companyId, userId);
    } catch (err) {
      await supabase.from('asset_depreciation_runs').update({ error: String(err.message).slice(0, 1000), updated_at: new Date().toISOString() }).eq('id', run.id);
      throw Object.assign(new Error(`Still not posted: ${err.message}`), { code: 'POST_FAILED' });
    }
    return { status: 'posted', runId: run.id, journalId: run.journal_id };
  });
}

/** Accumulated depreciation on an asset: opening + live posted entries. */
async function accumulatedFor(companyId, assetId) {
  await syncWithLeo(companyId);
  const { data, error } = await supabase.from('asset_depreciation_entries').select('amount, status, period_key')
    .eq('company_id', companyId).eq('asset_id', assetId).in('status', ['pending', 'posted']);
  if (error) throw error;
  return data || [];
}

/**
 * Post the disposal journal for a sold/disposed asset.
 * Refuses until depreciation is posted up to the month before disposal.
 */
async function postDisposal(companyId, assetId, { userId = null } = {}) {
  return withCompanyLock(companyId, async () => {
    const { data: asset, error } = await supabase.from('assets').select('*').eq('id', assetId).eq('company_id', companyId).maybeSingle();
    if (error) throw error;
    if (!asset) throw Object.assign(new Error('Asset not found'), { code: 'NOT_FOUND' });
    if (!['disposed', 'sold'].includes(asset.status) || !asset.disposed_date) throw Object.assign(new Error('The asset is not disposed or sold.'), { code: 'BAD_INPUT' });
    if (asset.disposal_status === 'posted' && asset.disposal_journal_id) return { status: 'posted', journalId: asset.disposal_journal_id };

    const setStatus = (fields) => supabase.from('assets').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', asset.id).eq('company_id', companyId);
    if (!asset.leo_asset_account_id || !asset.leo_accum_account_id) {
      await setStatus({ disposal_status: 'not_linked', disposal_error: null });
      return { status: 'not_linked' };
    }
    const settings = await loadSettings(companyId);
    const entries = await accumulatedFor(companyId, asset.id);
    const posted = new Map(entries.filter(e => e.status === 'posted').map(e => [e.period_key, Number(e.amount)]));
    const beforeDisposal = C.addMonthsKey(C.monthOf(asset.disposed_date), -1);
    const sched = asset.depreciation_method !== 'none' ? C.buildSchedule(asset, posted, beforeDisposal) : { pending: [], accumulated: Number(asset.opening_accumulated_depreciation) || 0 };
    const problems = [];
    if (entries.some(e => e.status === 'pending')) problems.push('a depreciation run is still waiting to be posted');
    if (sched.pending.length && !C.eligibility(asset)) problems.push(`depreciation up to ${beforeDisposal} is not posted yet (${sched.pending[0]} first)`);
    const proceeds = Number(asset.disposal_amount || 0);
    if (proceeds > 0 && !settings.disposal_clearing_account_id) problems.push('choose the disposal clearing account under Assets → Settings');
    if (!settings.disposal_gain_loss_account_id) problems.push('choose the profit/loss on disposal account under Assets → Settings');
    if (problems.length) {
      await setStatus({ disposal_status: 'pending', disposal_error: problems.join('; ') });
      return { status: 'pending', reason: problems.join('; ') };
    }

    const accumulated = sched.accumulated;
    const { lines, gainLoss } = C.buildDisposalLines(asset, accumulated, settings);
    let journal = null;
    try {
      journal = await journals().createDraftJournal({
        companyId, date: asset.disposed_date, reference: `DISP-${asset.id}`,
        description: `Disposal of ${[asset.name, asset.registration_number].filter(Boolean).join(' ')} (Assets register)`,
        sourceType: 'asset_disposal', createdByUserId: userId, lines,
        metadata: { module: 'assets', asset_id: asset.id, accumulated, proceeds, gain_loss: gainLoss },
      });
      await setStatus({ disposal_journal_id: journal.id });
      await journals().postJournal(journal.id, companyId, userId);
      await setStatus({ disposal_status: 'posted', disposal_error: null, disposal_posted_at: new Date().toISOString() });
      return { status: 'posted', journalId: journal.id, accumulated, gainLoss };
    } catch (err) {
      await setStatus({ disposal_status: 'failed', disposal_error: String(err.message).slice(0, 1000) });
      throw Object.assign(new Error(`Disposal not posted: ${err.message}`), { code: 'POST_FAILED' });
    }
  });
}

/** Is the asset's disposal journal live in Leo (posted, not reversed)? */
async function disposalIsLive(companyId, asset) {
  if (asset.disposal_status !== 'posted' || !asset.disposal_journal_id) return false;
  const { data } = await supabase.from('journals').select('status').eq('id', asset.disposal_journal_id).eq('company_id', companyId).maybeSingle();
  if (data && data.status === 'posted') return true;
  // reversed or deleted in Leo → the asset may be changed again
  await supabase.from('assets').update({ disposal_status: null, disposal_journal_id: null, disposal_error: data ? 'disposal journal was reversed in Leo' : null })
    .eq('id', asset.id).eq('company_id', companyId);
  return false;
}

// ── Scheduler ────────────────────────────────────────────────────────────────

let _timer = null;
let _running = false;

async function runScheduled({ today = todaySA() } = {}) {
  if (_running) return { skipped: true };
  _running = true;
  const summary = { companies: 0, posted: 0, failed: 0, disposals: 0 };
  try {
    const { data: rows, error } = await fetchAllRows(() => supabase.from('assets').select('company_id')
      .neq('depreciation_method', 'none').not('leo_expense_account_id', 'is', null));
    if (error) throw new Error(error.message);
    const companyIds = [...new Set((rows || []).map(r => r.company_id))];
    for (const companyId of companyIds) {
      summary.companies++;
      try {
        const settings = await loadSettings(companyId);
        if (!settings.auto_depreciation) continue;
        for (let i = 0; i < MAX_MONTHS_PER_TICK; i++) {
          const state = await companyState(companyId, today);
          if (!state.oldestPending) break;
          if (state.runs.some(r => r.status === 'failed')) break;      // a failed run needs a person first
          await runMonth(companyId, state.oldestPending, { trigger: 'scheduler', today });
          summary.posted++;
        }
      } catch (err) {
        summary.failed++;
        if (err.code !== 'LOCKED') console.error(`[assets-depreciation] company ${companyId}:`, err.message);
      }
    }
    // Disposals waiting for depreciation / settings
    const { data: waiting } = await supabase.from('assets').select('id, company_id').eq('disposal_status', 'pending').limit(500);
    for (const a of waiting || []) {
      try { const r = await postDisposal(a.company_id, a.id, {}); if (r.status === 'posted') summary.disposals++; } catch (_) { /* stored on the asset */ }
    }
  } finally {
    _running = false;
  }
  return summary;
}

function startDepreciationScheduler() {
  if (_timer || process.env.ASSET_DEPRECIATION_SCHEDULER === 'off') return;
  const tick = () => runScheduled()
    .then(r => { if (r && (r.posted || r.failed || r.disposals)) console.log('[assets-depreciation]', JSON.stringify(r)); })
    .catch(err => console.error('[assets-depreciation] runner failed:', err.message));
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  if (first.unref) first.unref();
  _timer = setInterval(tick, RUN_INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('🔁 Asset depreciation scheduler started (hourly)');
}

module.exports = {
  loadSettings, companyState, runMonth, retryRun, postDisposal, disposalIsLive, accumulatedFor,
  runScheduled, startDepreciationScheduler,
};
