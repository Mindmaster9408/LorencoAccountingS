'use strict';
// UI E2E — Leo "customers & suppliers only" menu (migration 217), sandbox company 51, headless Chrome.
// Test user 37 (store manager) is restricted for the run, then the row is removed again.
// Checks: bank/dashboard/reports pages bounce to the customer list; only Customers + Suppliers in
// the menu; top-bar shortcuts and Settings gone; an unrestricted owner (36) still sees the full menu.
// Run from backend/: node scripts/e2e/leo_user_access_ui_e2e.js   (needs Google Chrome; CHROME_PATH to override)
const path = require('path'), os = require('os'), { spawn } = require('child_process');
const B = path.join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' }); process.env.ACCOUNTING_DATABASE_URL = process.env.SUPABASE_DB_URL;
const express = require('express'), jwt = require('jsonwebtoken'), WS = require('ws');
const { authenticateToken } = require(B + '/middleware/auth');
const { supabase } = require(B + '/config/database');

const CO = 51, CLERK = 37, OWNER = 36, PORT = 4571, DBG = 9351;
const app = express(); app.use(express.json());
app.use('/accounting', express.static(path.join(B, '..', 'frontend-accounting')));
app.use('/dashboard', express.static(path.join(B, '..', 'frontend-ecosystem')));
app.use('/api/accounting', authenticateToken, require(B + '/modules/accounting'));
app.use('/api', (q, r) => r.status(404).json({ error: 'not mounted' }));
const tok = (userId, role) => jwt.sign({ userId, companyId: CO, role, isSuperAdmin: false, email: `e2e${userId}@test`, fullName: 'E2E ' + userId }, process.env.JWT_SECRET, { expiresIn: '30m' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m, x) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m, x !== undefined ? JSON.stringify(x) : ''); } };

(async () => {
  const srv = app.listen(PORT);
  await supabase.from('accounting_user_access').upsert({ company_id: CO, user_id: CLERK, access_level: 'customers_suppliers', set_by_user_id: 1 }, { onConflict: 'company_id,user_id' });
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ['--headless=new', `--remote-debugging-port=${DBG}`, '--user-data-dir=' + path.join(os.tmpdir(), 'leo_access_ui_profile'), '--window-size=1440,900', 'about:blank']);
  try {
    await sleep(2500);
    const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
    const ws = new WS(list.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => ws.on('open', r));
    let id = 0; const pend = {};
    ws.on('message', m => { const d = JSON.parse(m); if (d.id && pend[d.id]) { pend[d.id](d.result || d); delete pend[d.id]; } });
    const send = (m, p) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
    const evalJs = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
    await send('Page.enable'); await send('Runtime.enable');
    const go = async (url, wait = 3500) => { await send('Page.navigate', { url: `http://localhost:${PORT}${url}` }); await sleep(wait); };
    const login = async (t) => {
      await go('/accounting/getting-started.html', 800);
      await evalJs(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(t)}); localStorage.setItem('sso_source','ecosystem'); true`);
    };
    const state = () => evalJs(`({
      page: location.pathname,
      nav: [...document.querySelectorAll('.main-nav > .nav-item > a')].map(a => a.textContent.trim()),
      icons: document.querySelectorAll('.top-bar .right-section > .icon-btn').length,
      settings: !!document.querySelector('#userDropdown a[href="/accounting/settings.html"]'),
      hidden: document.documentElement.classList.contains('leo-access-pending'),
      level: window.LEO_ACCESS_LEVEL || null
    })`);

    console.log('A. restricted user (37)');
    await login(tok(CLERK, 'store_manager'));
    for (const p of ['bank.html', 'dashboard.html', 'reports.html', 'company.html', 'journals.html', 'settings.html']) {
      await go('/accounting/' + p);
      const s = await state();
      ok(s.page === '/accounting/customer-list.html', `${p} → customer list`, s.page);
    }
    let s = await state();
    ok(JSON.stringify(s.nav) === JSON.stringify(['Customers', 'Suppliers']), 'menu = Customers + Suppliers only', s.nav);
    ok(s.icons === 0, 'top-bar shortcuts removed', s.icons);
    ok(!s.settings, 'Settings link removed');
    ok(!s.hidden && s.level === 'customers_suppliers', 'page visible, level known');
    for (const p of ['invoices.html', 'suppliers.html', 'aged-creditors.html']) {
      await go('/accounting/' + p);
      s = await state();
      ok(s.page === '/accounting/' + p && s.nav.length === 2, `${p} opens with the short menu`, s);
    }

    console.log('B. unrestricted owner (36)');
    await login(tok(OWNER, 'business_owner'));
    await go('/accounting/bank.html');
    s = await state();
    ok(s.page === '/accounting/bank.html' && s.nav.length >= 8 && s.icons === 4 && s.settings, 'owner keeps the full menu on the bank page', s);
    ok(!s.hidden && s.level === null, 'page visible, no level');
    ws.close();
  } catch (e) { fail++; console.error('ERROR', e); }
  finally {
    await supabase.from('accounting_user_access').delete().eq('company_id', CO).eq('user_id', CLERK);
    chrome.kill(); srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
