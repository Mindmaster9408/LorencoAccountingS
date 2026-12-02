// Insights Phase 8 E2E — owner experience. WRITES ONLY IN SANDBOX 51 (CLAUDE.md Part H).
// Drill-down (adds up to the cards; owner_viewer may, store_manager may not), pack automation
// (automatic draft for last month + owner e-mail with a STUB sender — no real e-mail).
// Cleans up: the automatic draft (deleted — drafts may be), 51's automation row and log rows.
// Refuses to run if 51 already has automation settings or a draft/published pack for last month.
// Usage (from accounting-ecosystem/backend): node scripts/e2e/insights_phase8_e2e.js
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { authenticateToken } = require(B + '/middleware/auth');
const { requireModule } = require(B + '/middleware/module-check');
const { auditMiddleware } = require(B + '/middleware/audit');
const { supabase } = require(B + '/config/database');
const auto = require(B + '/modules/insights/services/packAutomationService');

const CO = 51;
const app = express(); app.use(express.json());
app.use('/api/insights', authenticateToken, requireModule('insights'), auditMiddleware, require(B + '/modules/insights'));
const tok = (userId, role, sa, name, companyId = CO) => jwt.sign({ userId, companyId, role, isSuperAdmin: !!sa, username: 'e2e', email: 'e2e@example.test', fullName: name || 'E2E' }, process.env.JWT_SECRET, { expiresIn: '15m' });
let pass = 0, fail = 0; const ok = (c, m, d) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, d !== undefined ? '\n      ' + JSON.stringify(d).slice(0, 500) : ''); } };
const pad = n => String(n).padStart(2, '0');
const near = (a, b, tol = 0.06) => a != null && b != null && Math.abs(a - b) <= tol;

(async () => {
  const srv = app.listen(0); const root = `http://127.0.0.1:${srv.address().port}`;
  const call = (t, method, path, body) => fetch(root + path, { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, type: r.headers.get('content-type') || '', body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.arrayBuffer() }));
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } }); await pg.connect();
  let viewerId = null, draftId = null, logFrom = 0;
  const ruan = tok(1, 'business_owner', true, 'Ruan (super)');
  try {
    const now = new Date(); const y = now.getUTCFullYear(), m = now.getUTCMonth();
    const from = `${m === 0 ? y - 1 : y}-${pad(m === 0 ? 12 : m)}-01`, to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const { rows: [pre] } = await pg.query(
      `SELECT (SELECT COUNT(*) FROM insights_pack_automation WHERE company_id = $1)::int AS a,
              (SELECT COUNT(*) FROM insights_report_packs WHERE company_id = $1 AND group_id IS NULL AND status IN ('draft','published') AND period_from = $2 AND period_to = $3)::int AS p`, [CO, from, to]);
    if (pre.a || pre.p) throw new Error(`51 already has automation settings (${pre.a}) or a pack for ${from} (${pre.p}) — not touching them`);
    logFrom = Number((await pg.query('SELECT COALESCE(MAX(id), 0) AS m FROM insights_pack_automation_log')).rows[0].m);

    const { data: u } = await supabase.from('users').select('id').eq('username', 'e2e_owner_viewer_51').maybeSingle();
    if (u) {
      viewerId = u.id;
      await supabase.from('users').update({ is_active: true, role: 'owner_viewer' }).eq('id', viewerId);
      await supabase.from('user_company_access').update({ is_active: true, role: 'owner_viewer' }).eq('user_id', viewerId).eq('company_id', CO);
    }
    const viewer = tok(viewerId, 'owner_viewer', false, 'E2E Owner Viewer');
    const shop = tok(37, 'store_manager');

    // ── drill-down = the cards ──
    let r = await call(viewer, 'GET', `/api/insights/overview?from=${from}&to=${to}`);
    const k = r.body.finance && r.body.finance.kpis;
    ok(k, 'overview has the finance cards', r.body.finance && r.body.finance.reason);
    const cards = { revenue: k.revenue.value, grossProfit: k.grossProfit.value, netProfit: k.netProfit.value, cash: k.cash.value, debtors: k.debtors.value, creditors: k.creditors.value };
    let firstAccount = null;
    for (const [line, value] of Object.entries(cards)) {
      r = await call(viewer, 'GET', `/api/insights/drill/accounts?line=${line}&from=${from}&to=${to}`);
      ok(r.status === 200 && near(r.body.total, value), `owner_viewer drills ${line}: accounts add up to the card (${r.body.accounts ? r.body.accounts.length : 0} accounts)`, [r.body.total, value]);
      if (!firstAccount && r.body.accounts && r.body.accounts.length) firstAccount = { line, acc: r.body.accounts[0], balance: r.body.balance };
    }
    if (firstAccount) {
      r = await call(viewer, 'GET', `/api/insights/drill/lines?accountId=${firstAccount.acc.id}&from=${from}&to=${to}`);
      const l = r.body;
      ok(r.status === 200 && l.lines.length > 0 && l.lines.length <= l.pageSize, `transactions on ${firstAccount.acc.name}: ${l.total} line(s)`);
      const pageSum = l.lines.reduce((t, x) => t + x.debit - x.credit, 0);
      ok(l.total > l.pageSize || near(Math.abs(pageSum), Math.abs(l.movement)), 'the lines add up to the account movement');
      if (!firstAccount.balance) ok(near(Math.abs(l.movement), Math.abs(firstAccount.acc.amount)), 'P&L account: movement = the amount in the account list');
    }
    r = await call(shop, 'GET', `/api/insights/drill/accounts?line=revenue&from=${from}&to=${to}`);
    ok(r.status === 403, 'store_manager cannot drill down');
    const { rows: [foreign] } = await pg.query('SELECT id FROM accounts WHERE company_id <> $1 LIMIT 1', [CO]);
    r = await call(viewer, 'GET', `/api/insights/drill/lines?accountId=${foreign.id}&from=${from}&to=${to}`);
    ok(r.status === 404, "another company's account is not found (no cross-company leak)");
    r = await call(viewer, 'GET', `/api/insights/drill/accounts?line=salaries&from=${from}&to=${to}`);
    ok(r.status === 400, 'unknown figure refused');

    // ── pack automation ──
    r = await call(viewer, 'GET', '/api/insights/packs/automation');
    ok(r.status === 403, 'owner_viewer cannot see the automation settings');
    r = await call(ruan, 'PUT', '/api/insights/packs/automation', { auto_draft_day: 40 });
    ok(r.status === 400, 'day 40 refused');
    r = await call(ruan, 'PUT', '/api/insights/packs/automation', { auto_draft_enabled: true, auto_draft_day: 1, draft_sections: { finance: true, forecast: true },
      owner_summary_enabled: true, owner_summary_day: 1, owner_recipients: ['e2e-owner@example.test'] });
    ok(r.status === 200 && r.body.settings.auto_draft_enabled === true, 'automation switched on (draft + owner e-mail)', r.body);
    r = await call(ruan, 'POST', '/api/insights/packs/automation/preview');
    ok(r.status === 200 && r.body.draft.status === 'dry_run' && r.body.ownerSummary.wouldSend === true, 'preview: a draft would be made, the owner e-mail would go', r.body);
    const sent = [];
    const stub = async mm => { sent.push(mm); return { success: true }; };
    let d = await auto.runDraft(CO, { send: stub });
    draftId = d.packId;
    ok(d.status === 'created' && draftId, 'automatic draft made for last month', d);
    const { rows: [pk] } = await pg.query('SELECT status, auto_drafted, title, summary, sections, period_from, period_to FROM insights_report_packs WHERE id = $1', [draftId]);
    ok(pk.status === 'draft' && pk.auto_drafted === true && /Management report/.test(pk.title) && /please check/.test(pk.summary), 'it is a DRAFT, marked automatic, with a first summary');
    ok(pk.sections.finance === true && pk.sections.forecast === true && pk.sections.sales === false, 'draft has the chosen sections');
    ok(sent.every(mm => !/R\s?\d/.test(mm.html + mm.body)), `the "draft ready" note has no figures (${sent.length} pack builder(s) e-mailed)`);
    d = await auto.runDraft(CO, { send: stub });
    ok(d.status === 'already_done', 'one draft per month');
    r = await call(ruan, 'GET', '/api/insights/packs');
    ok((r.body.packs || []).some(p => p.id === draftId && p.auto_drafted === true), 'the pack list shows it as made automatically');
    r = await call(viewer, 'GET', '/api/insights/packs');
    ok(!(r.body.packs || []).some(p => p.id === draftId), 'the owner does not see the draft');
    const sent2 = [];
    let o = await auto.runOwnerSummary(CO, { send: async mm => { sent2.push(mm); return { success: true }; } });
    ok(o.status === 'sent' && sent2.length === 1 && sent2[0].to === 'e2e-owner@example.test', 'owner e-mail sent (stub)', o);
    ok(!/R\s?\d/.test(sent2[0].html + sent2[0].body) && !o.headlines.join(' ').match(/\d/), 'owner e-mail: headlines without a single amount');
    o = await auto.runOwnerSummary(CO, { send: async () => ({ success: true }) });
    ok(o.status === 'already_done', 'one owner e-mail per month');
  } catch (err) {
    fail++; console.log('  ✘ crashed:', err.message);
  } finally {
    try {
      if (draftId) await call(ruan, 'DELETE', `/api/insights/packs/${draftId}`);
      await pg.query('DELETE FROM insights_pack_automation_log WHERE company_id = $1 AND id > $2', [CO, logFrom]);
      await pg.query('DELETE FROM insights_pack_automation WHERE company_id = $1', [CO]);
      if (viewerId) {
        await supabase.from('users').update({ is_active: false }).eq('id', viewerId);
        await supabase.from('user_company_access').update({ is_active: false }).eq('user_id', viewerId).eq('company_id', CO);
      }
      const { rows: [left] } = await pg.query(
        `SELECT (SELECT COUNT(*) FROM insights_pack_automation WHERE company_id = $1)::int AS a, (SELECT COUNT(*) FROM insights_report_packs WHERE id = $2)::int AS p`, [CO, draftId || 0]);
      ok(left.a === 0 && left.p === 0, '51 restored: no automation row, the test draft deleted');
    } catch (e) { fail++; console.log('  ✘ cleanup:', e.message); }
    await pg.end(); srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
