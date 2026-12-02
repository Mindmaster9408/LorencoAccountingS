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

/**
 * Phase 8 — the same story WITHOUT a single amount, for the owner e-mail
 * (Ruan: Insights e-mails never carry figures). Directions and ratio names only.
 * @param {object} a { finance, raw, kpis } as for buildFacts
 * @returns string[]
 */
function ownerHeadlines(a) {
  const out = [];
  const fin = a.finance;
  if (!fin || !fin.available || !a.raw || !a.raw.pl) return out;
  const cur = a.raw.pl, prev = a.raw.prevPl || {};
  const k = fin.kpis || {};
  const dir = (now, before, up, down, same) => (Math.abs((now || 0) - (before || 0)) < 0.5 ? same : (now > before ? up : down));
  if (prev.operatingIncome || cur.operatingIncome) out.push(dir(cur.operatingIncome, prev.operatingIncome, 'Revenue was higher than the previous period.', 'Revenue was lower than the previous period.', 'Revenue was about the same as the previous period.'));
  const gm = k.grossMarginPct;
  if (gm && gm.changePts != null && Math.abs(gm.changePts) >= 1) out.push(`Gross margin was ${gm.changePts > 0 ? 'better' : 'weaker'} than the previous period.`);
  out.push((cur.netProfit >= 0 ? 'The business made a profit' : 'The business made a loss') + (prev.netProfit != null ? (cur.netProfit >= (prev.netProfit || 0) ? ', better than the previous period.' : ', weaker than the previous period.') : '.'));
  const b = fin.budget;
  if (b && b.revenue && b.revenue.budget) out.push(`Revenue was ${b.revenue.variance >= 0 ? 'above' : 'below'} budget.`);
  if (k.cash && k.cash.value != null && k.cash.previous != null) out.push(dir(k.cash.value, k.cash.previous, 'There was more cash in the bank than at the end of the previous period.', 'There was less cash in the bank than at the end of the previous period.', 'Cash in the bank was about the same as at the end of the previous period.'));
  const red = ((a.kpis && a.kpis.available && a.kpis.items) || []).filter(i => i.status === 'red').map(i => i.label);
  if (red.length) out.push(`Off target: ${red.join(', ')}.`);
  return out;
}

/**
 * Phase 7 — facts for a saved group, from two consolidations (period + comparison).
 * @param {object} a { cur, prev (consolidate() results), ratios (with status), budget (group budget or null) }
 */
function buildGroupFacts(a) {
  const facts = [];
  const cur = a.cur, prev = a.prev;
  if (!cur || !cur.dashboard) return facts;
  const d = cur.dashboard, p = prev && prev.dashboard ? prev.dashboard : {};
  if (p.revenue) {
    const ch = ((d.revenue - p.revenue) / Math.abs(p.revenue)) * 100;
    const dir = Math.abs(ch) < 0.05 ? 'the same as' : `${pct1(ch)}% ${ch > 0 ? 'higher than' : 'lower than'}`;
    facts.push({ key: 'revenue', text: `Group revenue after eliminations was ${money(d.revenue)}, ${dir} the previous period (${money(p.revenue)}).` });
  } else if (d.revenue) {
    facts.push({ key: 'revenue', text: `Group revenue after eliminations was ${money(d.revenue)}.` });
  }
  const gm = x => (x && x.revenue ? (x.grossProfit / x.revenue) * 100 : null);
  const gNow = gm(d), gPrev = gm(p);
  if (gNow != null && gPrev != null && Math.abs(gNow - gPrev) >= 1) {
    facts.push({ key: 'margin', text: `Group gross margin was ${pct1(gNow)}%, ${pct1(gNow - gPrev)} percentage points ${gNow > gPrev ? 'higher' : 'lower'} than the previous period.` });
  }
  // the company whose own revenue moved most
  const revLine = l => l && l.key === 'operatingIncome';
  const nowRev = (cur.pl.lines || []).find(revLine), prevRev = prev && prev.pl ? (prev.pl.lines || []).find(revLine) : null;
  if (nowRev && prevRev && (cur.members || []).length > 1) {
    const moves = cur.members.map(m => ({ name: m.name, now: nowRev.values[m.companyId] || 0, before: (prevRev.values || {})[m.companyId] || 0 }))
      .map(x => ({ ...x, change: x.now - x.before })).filter(x => Math.round(x.change) !== 0)
      .sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
    if (moves[0]) facts.push({ key: 'company_mover', text: `Of the companies, ${moves[0].name}'s own revenue moved most: ${money(moves[0].now)} against ${money(moves[0].before)}.` });
  }
  const np = d.netProfit;
  facts.push({ key: 'net_profit', text: `${np >= 0 ? 'Group net profit was ' + money(np) : 'The group made a net loss of ' + money(Math.abs(np))}` +
    `${d.nci ? `, of which ${money(Math.abs(d.nci))} belongs to minority shareholders` : ''} (previous period: ${(p.netProfit || 0) >= 0 ? 'profit ' + money(p.netProfit || 0) : 'loss ' + money(Math.abs(p.netProfit))}).` });
  const b = a.budget;
  if (b && b.revenue && b.revenue.budget) {
    const v = b.revenue.variance;
    facts.push({ key: 'budget_revenue', text: `The companies' revenue (before eliminations) was ${money(Math.abs(v))} ${v >= 0 ? 'above' : 'below'} their combined budget${b.revenue.variancePct != null ? ` (${pct1(b.revenue.variancePct)}%)` : ''}.` });
  }
  if (d.cash != null && p.cash != null) {
    const ch = d.cash - p.cash;
    facts.push({ key: 'cash', text: `Group cash in the bank was ${money(d.cash)} on ${niceDate(cur.period.to)}, ${money(Math.abs(ch))} ${ch >= 0 ? 'more' : 'less'} than on ${niceDate(prev.period.to)}.` });
  }
  if (p.debtors && Math.abs(d.debtors - p.debtors) >= 1000 && Math.abs((d.debtors - p.debtors) / p.debtors) >= 0.1) {
    facts.push({ key: 'debtors', text: `Money owed to the group by customers ${d.debtors > p.debtors ? 'rose' : 'fell'} to ${money(d.debtors)} (from ${money(p.debtors)}).` });
  }
  const red = (a.ratios || []).filter(r => r.status === 'red').map(r => r.label);
  if (red.length) facts.push({ key: 'kpis', text: `Off target for the group: ${red.join(', ')}.` });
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
  return withRewrite(out, { companyId, groupId: null, period, enqueue });
}

/**
 * Phase 7: the same for a saved group (rules from the consolidation; the rewrite
 * row sits on the parent company with group_id set — the hash includes the group).
 */
async function buildGroupCommentary({ group, cur, prev, ratios, budget, enqueue = false }) {
  const facts = buildGroupFacts({ cur, prev, ratios, budget });
  if (!facts.length) return { available: false, reason: 'no_facts' };
  const out = { available: true, facts, source: 'Written by rules from the consolidated Ledger Leo figures', rewrite: null, rewriteStatus: 'off' };
  return withRewrite(out, { companyId: group.parent_company_id, groupId: group.id, period: cur.period, enqueue });
}

async function withRewrite(out, { companyId, groupId, period, enqueue }) {
  const facts = out.facts;
  if (!queue.enabled()) return out;
  try {
    const hash = factsHash(groupId ? 'g' + groupId : companyId, period, facts);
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
      `INSERT INTO insights_commentary (company_id, period_from, period_to, facts_hash, facts${groupId ? ', group_id' : ''}) VALUES ($1, $2, $3, $4, $5${groupId ? ', $6' : ''})
       ON CONFLICT (company_id, period_from, period_to, facts_hash) DO NOTHING RETURNING id`,
      groupId ? [companyId, period.from, period.to, hash, JSON.stringify(facts), groupId] : [companyId, period.from, period.to, hash, JSON.stringify(facts)]);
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
  buildCommentary, buildGroupCommentary, ownerHeadlines, payload, complete, JOB_KIND,
  _internal: { buildFacts, buildGroupFacts, checkRewrite, numbersIn, factsHash, buildMessages, money, movers },
};
