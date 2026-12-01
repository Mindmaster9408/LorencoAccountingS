'use strict';

/**
 * ============================================================================
 * Insights Phase 5 — plain-language commentary ("what changed?")
 * ============================================================================
 * Ruan 2026-12-01: RULES produce the facts; the local Ollama worker may
 * rewrite them more naturally. Sean may not use an external LLM.
 *
 *   1. buildFacts() — pure, deterministic sentences from the dashboard's own
 *      figures (Leo P&L per account, balances, budget, KPI status). These are
 *      always shown and are always right.
 *   2. If the local AI worker is configured (LOCAL_AI_WORKER_TOKEN), the facts
 *      are queued once per company + period + exact facts (insights_commentary)
 *      as job kind 'insights_commentary'. The worker sends back a paragraph.
 *   3. checkRewrite() — the rewrite is only shown when EVERY number in it also
 *      appears in the facts (and it is not too long / empty). Otherwise it is
 *      stored as 'blocked' and the rules text stays.
 * Client figures only go to Lorenco's own computer through the existing queue
 * (same as slips) — never to an outside service.
 * ============================================================================
 */

const crypto = require('crypto');
const db = require('../../accounting/config/database');
const queue = require('../../../shared/services/localAiQueue');

const MAX_REWRITE_CHARS = 1500;
const JOB_KIND = 'insights_commentary';

// ─── Formatting (deterministic — no locale differences between machines) ─────

function money(v) {
  const n = Math.round(Number(v) || 0);
  return (n < 0 ? '-R' : 'R') + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function pct1(v) { return (Math.round(Math.abs(Number(v) || 0) * 10) / 10).toString(); }
function niceDate(s) {
  const d = new Date(String(s).slice(0, 10) + 'T00:00:00Z');
  return `${d.getUTCDate()} ${d.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' })} ${d.getUTCFullYear()}`;
}

// ─── Pure: facts ─────────────────────────────────────────────────────────────

function movers(curEntries, prevEntries, subTypes) {
  const prevBy = new Map((prevEntries || []).map(e => [e.id, e.balance]));
  const seen = new Set();
  const out = [];
  for (const e of curEntries || []) {
    if (!subTypes.includes(e.sub_type)) continue;
    seen.add(e.id);
    out.push({ name: e.name, cur: e.balance, prev: prevBy.get(e.id) || 0 });
  }
  for (const e of prevEntries || []) {
    if (!subTypes.includes(e.sub_type) || seen.has(e.id)) continue;
    out.push({ name: e.name, cur: 0, prev: e.balance });
  }
  return out.map(m => ({ ...m, change: m.cur - m.prev })).filter(m => Math.round(m.change) !== 0);
}

/**
 * @param {object} a { finance (section), raw ({ pl, prevPl, entries }), kpis (section), period, comparison }
 * @returns [{ key, text }]
 */
function buildFacts(a) {
  const facts = [];
  const fin = a.finance;
  if (!fin || !fin.available || !a.raw || !a.raw.pl) return facts;
  const cur = a.raw.pl, prev = a.raw.prevPl || {};
  const k = fin.kpis || {};

  // Revenue
  if (prev.operatingIncome) {
    const ch = ((cur.operatingIncome - prev.operatingIncome) / Math.abs(prev.operatingIncome)) * 100;
    const dir = Math.abs(ch) < 0.05 ? 'the same as' : `${pct1(ch)}% ${ch > 0 ? 'higher than' : 'lower than'}`;
    facts.push({ key: 'revenue', text: `Revenue was ${money(cur.operatingIncome)}, ${dir} the previous period (${money(prev.operatingIncome)}).` });
  } else if (cur.operatingIncome) {
    facts.push({ key: 'revenue', text: `Revenue was ${money(cur.operatingIncome)}.` });
  }

  // Gross margin + its biggest cost-of-sales mover
  const gm = k.grossMarginPct;
  if (gm && gm.value != null && gm.changePts != null && Math.abs(gm.changePts) >= 1) {
    facts.push({ key: 'margin', text: `Gross margin was ${pct1(gm.value)}%, ${pct1(gm.changePts)} percentage points ${gm.changePts > 0 ? 'higher' : 'lower'} than the previous period.` });
    const cos = movers(a.raw.entries && a.raw.entries.cur, a.raw.entries && a.raw.entries.prev, ['cost_of_sales'])
      .filter(m => (gm.changePts < 0 ? m.change > 0 : m.change < 0))
      .sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
    if (cos[0]) facts.push({ key: 'margin_driver', text: `The largest change in cost of sales was ${cos[0].name}: ${money(cos[0].cur)} against ${money(cos[0].prev)}.` });
  }

  // Operating expenses that moved most
  const opexPrev = Math.abs(prev.operatingExpenses || 0);
  const threshold = Math.max(1000, opexPrev * 0.05);
  const opex = movers(a.raw.entries && a.raw.entries.cur, a.raw.entries && a.raw.entries.prev, ['operating_expense'])
    .filter(m => Math.abs(m.change) >= threshold)
    .sort((x, y) => Math.abs(y.change) - Math.abs(x.change)).slice(0, 2);
  for (const m of opex) {
    facts.push({ key: 'expense', text: `${m.name} was ${money(m.cur)}, ${m.change > 0 ? 'up' : 'down'} ${money(Math.abs(m.change))} on the previous period.` });
  }

  // Net profit
  const np = cur.netProfit;
  facts.push({ key: 'net_profit', text: `${np >= 0 ? 'Net profit was ' + money(np) : 'There was a net loss of ' + money(Math.abs(np))} (previous period: ${(prev.netProfit || 0) >= 0 ? 'profit ' + money(prev.netProfit || 0) : 'loss ' + money(Math.abs(prev.netProfit))}).` });

  // Budget
  const b = fin.budget;
  if (b && b.revenue && b.revenue.budget) {
    const v = b.revenue.variance;
    facts.push({ key: 'budget_revenue', text: `Revenue was ${money(Math.abs(v))} ${v >= 0 ? 'above' : 'below'} budget${b.revenue.variancePct != null ? ` (${pct1(b.revenue.variancePct)}%)` : ''}.` });
    if (b.netProfit) {
      const nv = b.netProfit.variance;
      facts.push({ key: 'budget_profit', text: `Net profit was ${money(Math.abs(nv))} ${nv >= 0 ? 'better' : 'worse'} than budget.` });
    }
  }

  // Cash and debtors
  if (k.cash && k.cash.value != null) {
    const d = (k.cash.value || 0) - (k.cash.previous || 0);
    facts.push({ key: 'cash', text: `Cash in the bank was ${money(k.cash.value)} on ${niceDate(a.period.to)}, ${money(Math.abs(d))} ${d >= 0 ? 'more' : 'less'} than on ${niceDate(a.comparison.to)}.` });
  }
  if (k.debtors && k.debtors.previous) {
    const d = k.debtors.value - k.debtors.previous;
    if (Math.abs(d) >= 1000 && Math.abs(d / k.debtors.previous) >= 0.1) {
      facts.push({ key: 'debtors', text: `Money owed by customers ${d > 0 ? 'rose' : 'fell'} to ${money(k.debtors.value)} (from ${money(k.debtors.previous)}).` });
    }
  }

  // KPIs off target
  const red = ((a.kpis && a.kpis.available && a.kpis.items) || []).filter(i => i.status === 'red').map(i => i.label);
  if (red.length) facts.push({ key: 'kpis', text: `Off target: ${red.join(', ')}.` });
  return facts;
}

// ─── Pure: checking a rewrite ────────────────────────────────────────────────

/** Every number in a text, normalised ('R12,345' / '12 345' → 12345; '4.5' → 4.5). */
function numbersIn(text) {
  const out = [];
  const re = /\d{1,3}(?:[ , ]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) out.push(Number(m[0].replace(/[ , ]/g, '')));
  return out;
}

function checkRewrite(text, facts) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty' };
  if (t.length > MAX_REWRITE_CHARS) return { ok: false, reason: 'too long' };
  const allowed = new Set(numbersIn(facts.map(f => f.text).join('\n')));
  const extra = numbersIn(t).filter(n => !allowed.has(n));
  if (extra.length) return { ok: false, reason: `number not in the facts: ${extra[0]}` };
  return { ok: true };
}

function factsHash(companyId, period, facts) {
  return crypto.createHash('sha256').update(JSON.stringify([companyId, period.from, period.to, facts.map(f => f.text)])).digest('hex');
}

function buildMessages(facts) {
  return [
    { role: 'system', content: 'You write a short management commentary for the owner of a small business. ' +
      'Rewrite the facts below as one or two short paragraphs in plain English. Use ONLY these facts. ' +
      'Do not add reasons, advice, predictions or any number that is not in the facts, and keep every amount exactly as written. ' +
      'No headings and no bullet points.' },
    { role: 'user', content: facts.map(f => '- ' + f.text).join('\n') },
  ];
}

// ─── With the database ───────────────────────────────────────────────────────

/**
 * Commentary section for the dashboard / packs.
 * opts.enqueue: queue a rewrite when there is none yet (only for a real user, never for the alert runner).
 */
async function buildCommentary({ companyId, finance, raw, kpis, period, comparison, enqueue = false }) {
  const facts = buildFacts({ finance, raw, kpis, period, comparison });
  if (!facts.length) return { available: false, reason: finance && finance.available ? 'no_facts' : (finance && finance.reason) || 'no_data' };
  const out = { available: true, facts, source: 'Written by rules from the Ledger Leo figures above', rewrite: null, rewriteStatus: 'off' };
  if (!queue.enabled()) return out;
  try {
    const hash = factsHash(companyId, period, facts);
    const { rows: [row] } = await db.query(
      `SELECT id, ai_status, ai_text, ai_model FROM insights_commentary WHERE company_id = $1 AND period_from = $2 AND period_to = $3 AND facts_hash = $4`,
      [companyId, period.from, period.to, hash]);
    if (row) {
      out.rewriteStatus = row.ai_status;
      if (row.ai_status === 'done' && row.ai_text && checkRewrite(row.ai_text, facts).ok) {
        out.rewrite = { text: row.ai_text, model: row.ai_model, by: 'Sean (local AI) — rewritten from the facts; every number checked' };
      }
      return out;
    }
    if (!enqueue) return out;
    const { rows: [ins] } = await db.query(
      `INSERT INTO insights_commentary (company_id, period_from, period_to, facts_hash, facts) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id, period_from, period_to, facts_hash) DO NOTHING RETURNING id`,
      [companyId, period.from, period.to, hash, JSON.stringify(facts)]);
    if (ins) {
      const q = await queue.enqueue(JOB_KIND, companyId, ins.id);
      out.rewriteStatus = q.queued ? 'queued' : 'off';
      if (!q.queued) await db.query(`UPDATE insights_commentary SET ai_status = 'failed' WHERE id = $1`, [ins.id]);
    }
  } catch (err) {
    // A missing table (migration 201 not run) or queue problem never takes the dashboard down.
    console.error('[insights] commentary rewrite:', err.message);
  }
  return out;
}

// ─── Local AI job (shared/routes/localAiWorker.js) ───────────────────────────

async function loadRow(job) {
  const { rows: [row] } = await db.query(
    `SELECT id, company_id, facts, ai_status FROM insights_commentary WHERE id = $1 AND company_id = $2`, [job.ref_id, job.company_id]);
  if (!row) throw Object.assign(new Error('Commentary not found'), { permanent: true });
  return row;
}

async function payload(job) {
  const row = await loadRow(job);
  const facts = Array.isArray(row.facts) ? row.facts : [];
  if (!facts.length) throw Object.assign(new Error('No facts to rewrite'), { permanent: true });
  return { kind: JOB_KIND, messages: buildMessages(facts), max_tokens: 350 };
}

async function complete(job, output) {
  const row = await loadRow(job);
  const facts = Array.isArray(row.facts) ? row.facts : [];
  const text = String((output.fields && (output.fields.text || output.fields.answer)) || '').trim().slice(0, 4000);
  const check = checkRewrite(text, facts);
  await db.query(
    `UPDATE insights_commentary SET ai_status = $2, ai_text = $3, ai_model = $4, done_at = NOW() WHERE id = $1`,
    [row.id, check.ok ? 'done' : (text ? 'blocked' : 'failed'), text ? (check.ok ? text : `[blocked: ${check.reason}]\n${text}`).slice(0, 4000) : null,
     String(output.model || '').slice(0, 80) || null]);
  return { needs_review: false, status: check.ok ? 'done' : 'blocked' };
}

module.exports = {
  buildCommentary, payload, complete, JOB_KIND,
  _internal: { buildFacts, checkRewrite, numbersIn, factsHash, buildMessages, money, movers },
};
