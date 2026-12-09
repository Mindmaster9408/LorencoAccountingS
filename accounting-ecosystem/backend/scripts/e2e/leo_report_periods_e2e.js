// Leo report dates/periods/compare — browser E2E (2026-12-09), test company 51 only (Rule H1), read-only.
// Spec: docs/OUDIT_GIDS_LEO_VERSLAE.md. Headless Chrome drives the real pages against the real report API.
const B = process.argv[2] || require('path').join(__dirname, '..', '..');
process.chdir(B);
const path = require('path'), os = require('os'), { spawn } = require('child_process');
require(path.join(B, 'node_modules', 'dotenv')).config({ path: path.join(B, '.env') });
process.env.DATABASE_URL = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL; // accounting pg pool → Supabase
const express = require(path.join(B, 'node_modules', 'express'));
const jwt = require(path.join(B, 'node_modules', 'jsonwebtoken'));
const WS = require(path.join(B, 'node_modules', 'ws'));
const { authenticateToken } = require(path.join(B, 'middleware/auth'));

const CO = 51, PORT = 4571, DBG = 9351;
const app = express(); app.use(express.json());
app.use('/accounting', express.static(path.join(B, '..', 'frontend-accounting')));
app.use('/dashboard', express.static(path.join(B, '..', 'frontend-ecosystem')));
app.use('/api/accounting/reports', authenticateToken, require(path.join(B, 'modules/accounting/routes/reports')));
app.use('/api', (q, r) => r.status(404).json({ error: 'not mounted in this test' }));
const TOKEN = jwt.sign({ userId: 36, companyId: CO, role: 'business_owner', isSuperAdmin: false, username: 'owner.test@infinitelegacy.test', email: 'owner.test@infinitelegacy.test' }, process.env.JWT_SECRET, { expiresIn: '1h' });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✔', m); } else { fail++; console.log('  ✘', m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const srv = app.listen(PORT);
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ['--headless=new', `--remote-debugging-port=${DBG}`, '--user-data-dir=' + path.join(os.tmpdir(), 'leo_periods_profile'), '--window-size=1440,900', 'about:blank']);
  await sleep(2500);
  const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
  const ws = new WS(list.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));
  let id = 0; const pend = {}; const reqs = []; const errors = [];
  const send = (m, p) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.on('message', m => {
    const d = JSON.parse(m);
    if (d.id && pend[d.id]) { pend[d.id](d.result || d); delete pend[d.id]; return; }
    if (d.method === 'Network.requestWillBeSent' && d.params.request.url.includes('/api/accounting/reports')) reqs.push(d.params.request.url.replace(/^.*\/api\/accounting\/reports/, ''));
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception ? d.params.exceptionDetails.exception.description.split('\n')[0] : d.params.exceptionDetails.text);
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('token',${JSON.stringify(TOKEN)});localStorage.setItem('eco_token',${JSON.stringify(TOKEN)});}catch(e){}` });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result ? r.result.value : undefined; };
  const go = async (p) => { reqs.length = 0; await send('Page.navigate', { url: `http://localhost:${PORT}/accounting/${p}` }); await sleep(3500); };
  const setDates = (fromId, toId, a, b) => ev(`(function(){const f=document.getElementById('${fromId}'),t=document.getElementById('${toId}');f.value='${a}';t.value='${b}';t.dispatchEvent(new Event('change'));return true;})()`);

  try {
    // ── P&L ──────────────────────────────────────────────────────────────
    await go('reports.html');
    ok(await ev(`!!document.querySelector('.rp-preset')`), 'P&L: Period picker shown');
    await setDates('dateFrom', 'dateTo', '2026-11-01', '2026-11-30');
    await sleep(3000);
    ok(reqs.some(u => u.startsWith('/profit-loss?fromDate=2026-11-01&toDate=2026-11-30')), 'P&L: changing the dates re-ran the report by itself');
    const hdr = await ev(`document.getElementById('plPeriodLabel') && document.getElementById('plPeriodLabel').textContent`);
    ok(/1 Nov 2026 to 30 Nov 2026/.test(hdr || ''), 'P&L: header shows the new period (' + hdr + ')');
    const rev = await ev(`(function(){const r=[...document.querySelectorAll('#plBody tr.section-total')].find(x=>/Total Revenue/.test(x.textContent));return r?r.lastElementChild.textContent.trim():null;})()`);
    const api = await (await fetch(`http://localhost:${PORT}/api/accounting/reports/profit-loss?fromDate=2026-11-01&toDate=2026-11-30`, { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    const want = 'R ' + Math.abs(api.totals.operatingIncome).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    ok(rev && rev.replace(/\s/g, '') === want.replace(/\s/g, ''), `P&L: Total Revenue on screen = November only (${rev} vs ${want})`);

    await setDates('dateFrom', 'dateTo', '2026-12-01', '2026-11-01');
    await sleep(800);
    ok(/after/i.test(await ev(`document.querySelector('.rp-status').textContent`) || ''), 'P&L: From after To → clear message, no report');

    // compare
    await setDates('dateFrom', 'dateTo', '2026-11-01', '2026-11-30'); await sleep(2500);
    reqs.length = 0;
    await ev(`(function(){const c=document.getElementById('plCompare');c.checked=true;c.dispatchEvent(new Event('change'));return true;})()`);
    await sleep(2500);
    await ev(`(function(){const s=document.getElementById('plCompareYears');s.value='3';s.dispatchEvent(new Event('change'));return true;})()`);
    await sleep(3500);
    let ths = null;
    for (let k = 0; k < 20; k++) { ths = await ev(`[...document.querySelectorAll('#plHead th')].map(t=>t.textContent.replace(/\\s+/g,' ').trim())`); if (ths && ths.length === 5) break; await sleep(500); }
    ok(ths && ths.length === 5, 'Compare 3 years: Account + 4 period columns (' + (ths || []).length + ')');
    ok(ths && /1 Nov 2023 – 30 Nov 2023/.test(ths[4] || ''), 'Compare: last column is Nov 2023 (' + (ths && ths[4]) + ')');
    ok(['2026', '2025', '2024', '2023'].every(y => reqs.some(u => u.startsWith(`/profit-loss?fromDate=${y}-11-01&toDate=${y}-11-30`))), 'Compare: one P&L request per year');
    const netCells = await ev(`(function(){const r=document.querySelector('#plBody tr.grand-total');return r?[...r.querySelectorAll('td')].slice(1).map(td=>td.textContent.trim()):null;})()`);
    const fmtTot = n => { const f = 'R ' + Math.abs(n || 0).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return (n || 0) < 0 ? '(' + f + ')' : f; };
    ok(netCells && netCells[0].replace(/\s/g, '') === fmtTot(api.totals.netProfit).replace(/\s/g, ''), 'Compare: first column net profit = the single-period P&L');

    // year-end month boundary + preset
    await ev(`(function(){const c=document.getElementById('plCompare');c.checked=false;c.dispatchEvent(new Event('change'));return true;})()`); await sleep(1500);
    await ev(`(function(){const s=document.querySelector('.rp-preset');s.value='last-month';s.dispatchEvent(new Event('change'));return true;})()`);
    await sleep(2500);
    const lm = await ev(`[document.getElementById('dateFrom').value, document.getElementById('dateTo').value]`);
    const t = new Date(); const lmY = t.getMonth() === 0 ? t.getFullYear() - 1 : t.getFullYear(); const lmM = t.getMonth() === 0 ? 12 : t.getMonth();
    ok(lm[0] === `${lmY}-${String(lmM).padStart(2, '0')}-01` && lm[1] === `${lmY}-${String(lmM).padStart(2, '0')}-${new Date(lmY, lmM, 0).getDate()}`, `Preset "Last month" → ${lm.join(' – ')}`);
    await ev(`(function(){const s=document.querySelector('.rp-preset');s.value='last-fy';s.dispatchEvent(new Event('change'));return true;})()`);
    await sleep(2500);
    const fy = await ev(`[document.getElementById('dateFrom').value, document.getElementById('dateTo').value]`);
    ok(/^\d{4}-\d{2}-01$/.test(fy[0]) && fy[1] > fy[0], `Preset "Last financial year" → ${fy.join(' – ')}`);

    // ── other pages: a date change must re-run the report ────────────────
    const pages = [
      ['trial-balance.html', 'tbFromDate', 'tbToDate', '/trial-balance?fromDate=2026-11-01&toDate=2026-11-30'],
      ['cashflow.html', 'dateFrom', 'dateTo', '/cash-flow?fromDate=2026-11-01&toDate=2026-11-30'],
      ['division-pl.html', 'dateFrom', 'dateTo', '/division-profit-loss?fromDate=2026-11-01&toDate=2026-11-30'],
      ['general-ledger-full.html', 'fromDate', 'toDate', '/general-ledger/full?includeZeroActivity=false&fromDate=2026-11-01&toDate=2026-11-30'],
    ];
    for (const [p, a, b, expect] of pages) {
      await go(p);
      await setDates(a, b, '2026-11-01', '2026-11-30');
      await sleep(3500);
      ok(reqs.some(u => u.startsWith(expect)), `${p}: date change re-ran the report`);
    }
    await go('balance-sheet.html');
    await ev(`(function(){const e=document.getElementById('bsAsAtDate');e.value='2026-11-30';e.dispatchEvent(new Event('change'));return true;})()`);
    await sleep(3500);
    ok(reqs.some(u => u.startsWith('/balance-sheet?asOfDate=2026-11-30')), 'balance-sheet.html: as-at date change re-ran the report');
    ok(!reqs.some(u => /\/balance-sheet\?.*fromDate=/.test(u)), 'BS: no screen "year start" sent by default (server uses FY start)');
    const bsApi = await (await fetch(`http://localhost:${PORT}/api/accounting/reports/balance-sheet?asOfDate=2026-11-30`, { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    ok(bsApi.isBalanced === true && /^\d{4}-\d{2}-01$/.test(bsApi.currentYearFrom || ''), `BS API: balanced, current year from ${bsApi.currentYearFrom}`);
    const fmtSigned = n => { const f = 'R ' + Math.abs(n || 0).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return (n || 0) < 0 ? '(' + f + ')' : f; };
    const cyeCell = await ev(`(function(){const r=[...document.querySelectorAll('#bsBody tr')].find(x=>/Current Year Earnings/.test(x.textContent));return r?r.lastElementChild.textContent.trim():null;})()`);
    if (Math.abs(bsApi.currentYearEarnings) >= 0.005) {
      ok(cyeCell && cyeCell.replace(/\s/g, '') === fmtSigned(bsApi.currentYearEarnings).replace(/\s/g, ''), `BS: current year earnings shown WITH its sign (${cyeCell} vs ${fmtSigned(bsApi.currentYearEarnings)})`);
    }
    const bsHdr = await ev(`document.getElementById('bsPeriodLabel').textContent`);
    ok(/As at 30 Nov 2026/.test(bsHdr || ''), 'BS: header shows the as-at date (' + bsHdr + ')');
    // BS compare 2 years
    reqs.length = 0;
    await ev(`(function(){const c=document.getElementById('bsCompare');c.checked=true;c.dispatchEvent(new Event('change'));return true;})()`); await sleep(2000);
    await ev(`(function(){const s=document.getElementById('bsCompareYears');s.value='2';s.dispatchEvent(new Event('change'));return true;})()`);
    let bths = null;
    for (let k = 0; k < 24; k++) { bths = await ev(`[...document.querySelectorAll('#bsHead th')].map(t=>t.textContent.replace(/\\s+/g,' ').trim())`); if (bths && bths.length === 4) break; await sleep(500); }
    ok(bths && bths.length === 4, 'BS compare 2 years: Account + 3 date columns (' + (bths || []).length + ')');
    ok(bths && /30 Nov 2024/.test(bths[3] || ''), 'BS compare: last column = 30 Nov 2024 (' + (bths && bths[3]) + ')');
    ok(['2026', '2025', '2024'].every(y => reqs.some(u => u.startsWith(`/balance-sheet?asOfDate=${y}-11-30`))), 'BS compare: one request per year');
    const bsTot = await ev(`(function(){const r=[...document.querySelectorAll('#bsBody tr')].find(x=>/TOTAL ASSETS/.test(x.textContent));return r?[...r.querySelectorAll('td')].slice(1).map(td=>td.textContent.trim()):null;})()`);
    ok(bsTot && bsTot.length === 3 && bsTot[0].replace(/\s/g, '') === fmtSigned(bsApi.totals.assets).replace(/\s/g, '').replace(/^R0,00$/, '-'), 'BS compare: first column total assets = single BS (' + (bsTot && bsTot[0]) + ')');
    ok(!(await ev(`!!document.querySelector('#bsBody tr.error-row')`)), 'BS compare: every column balances');

    // TB compare 2 years
    await go('trial-balance.html');
    await setDates('tbFromDate', 'tbToDate', '2026-03-01', '2026-11-30'); await sleep(2500);
    reqs.length = 0;
    await ev(`(function(){const c=document.getElementById('tbCompare');c.checked=true;c.dispatchEvent(new Event('change'));return true;})()`); await sleep(2000);
    await ev(`(function(){const s=document.getElementById('tbCompareYears');s.value='2';s.dispatchEvent(new Event('change'));return true;})()`);
    let tths = null;
    for (let k = 0; k < 24; k++) { tths = await ev(`[...document.querySelectorAll('#tbHead th')].map(t=>t.textContent.replace(/\\s+/g,' ').trim())`); if (tths && tths.length === 5) break; await sleep(500); }
    ok(tths && tths.length === 5, 'TB compare 2 years: code + name + 3 period columns (' + (tths || []).length + ')');
    ok(tths && /1 Mar 2024 – 30 Nov 2024/.test(tths[4] || ''), 'TB compare: last column = Mar–Nov 2024 (' + (tths && tths[4]) + ')');
    ok(['2026', '2025', '2024'].every(y => reqs.some(u => u.startsWith(`/trial-balance?fromDate=${y}-03-01&toDate=${y}-11-30`))), 'TB compare: one request per year');
    const tbTot = await ev(`(function(){const rs=[...document.querySelectorAll('#trialBalanceBody tr.grand-total')];return rs.map(r=>[...r.querySelectorAll('td')].slice(1).map(td=>td.textContent.trim()));})()`);
    ok(tbTot && tbTot.length === 2 && tbTot[0].every((v, i) => v === tbTot[1][i]), 'TB compare: total debit = total credit in every column (' + JSON.stringify(tbTot && tbTot[0]) + ')');
    await ev(`(function(){const c=document.getElementById('tbCompare');c.checked=false;c.dispatchEvent(new Event('change'));return true;})()`); await sleep(3000);
    ok((await ev(`document.querySelectorAll('#tbHead th').length`)) === 4, 'TB: compare off → back to Debit/Credit columns');
    ok(errors.length === 0, 'no JavaScript errors' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
  } catch (e) {
    fail++; console.log('  ✘ crashed:', e.message);
  } finally {
    try { ws.close(); } catch (e) { /* closing */ }
    chrome.kill(); srv.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
