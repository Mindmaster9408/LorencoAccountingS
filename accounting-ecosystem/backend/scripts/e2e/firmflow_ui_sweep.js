// Firmflow full UI sweep — sandbox company 51 only.
// Local express (static /practice + /api/auth/me + /api/practice) + headless Chrome via CDP.
// ALL non-GET /api requests are intercepted in the browser and answered locally ("blocked"),
// so no data is ever written. Per page: load errors, failed requests, nav dropdown works,
// onclick handlers defined, every visible button clicked (modal opens + visible + closable).
// Usage: node scripts/e2e/firmflow_ui_sweep.js [page1.html,page2.html]   (from backend/)
// Needs Google Chrome (CHROME_PATH to override). Report: <tmp>/firmflow_ui_sweep_report.json
const path = require('path'), fs = require('fs'), { spawn } = require('child_process');
const os = require('os');
const B = path.join(__dirname, '..', '..');
const ONLY = process.argv[2] ? process.argv[2].split(',') : null;
const { createRequire } = require('module');
const req = createRequire(path.join(B, 'server.js'));
process.chdir(B);
req('dotenv').config({ path: path.join(B, '.env') });
const express = req('express'), jwt = req('jsonwebtoken'), WS = req('ws');
const { authenticateToken } = req(path.join(B, 'middleware/auth'));
const { requireModule } = req(path.join(B, 'middleware/module-check'));
const { supabase } = req(path.join(B, 'config/database'));
const CO = 51;

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/practice', express.static(path.join(B, 'frontend-practice')));
app.use('/dashboard', express.static(path.join(B, '..', 'frontend-ecosystem')));
app.get('/favicon.ico', (q, r) => r.status(204).end());
app.use('/api/auth', req(path.join(B, 'shared/routes/auth')));
app.use('/api/help', authenticateToken, req(path.join(B, 'middleware/auth')).requireCompany, req(path.join(B, 'sean/help/routes')).userRouter);
app.use('/api/practice', authenticateToken, requireModule('practice'), req(path.join(B, 'modules/practice')));
app.use('/api', (q, r) => r.status(404).json({ error: 'not mounted in sweep: ' + q.originalUrl }));
const TOKEN = jwt.sign({ userId: 1, companyId: CO, role: 'super_admin', isSuperAdmin: true, username: 'e2e', email: 'e2e@test', fullName: 'E2E' }, process.env.JWT_SECRET, { expiresIn: '2h' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 4561, DBG = 9341;

(async () => {
  const srv = app.listen(PORT);
  const { data: cl } = await supabase.from('practice_clients').select('id').eq('company_id', CO).eq('is_active', true).limit(1);
  const clientId = process.env.SWEEP_CLIENT_ID ? Number(process.env.SWEEP_CLIENT_ID) : (cl && cl[0] && cl[0].id);
  let pages = fs.readdirSync(path.join(B, 'frontend-practice')).filter(f => f.endsWith('.html')).sort();
  if (ONLY) pages = pages.filter(p => ONLY.includes(p));
  const url = p => `http://localhost:${PORT}/practice/${p}` + (clientId && /client-detail|client-health/.test(p) ? `?id=${clientId}&client_id=${clientId}` : '');

  const prof = path.join(os.tmpdir(), 'firmflow_ui_sweep_profile');
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    ['--headless=new', `--remote-debugging-port=${DBG}`, '--user-data-dir=' + prof, '--window-size=1440,900', 'about:blank']);
  await sleep(2500);
  const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
  const ws = new WS(list.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));
  let id = 0; const pend = {};
  const send = (m, p) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  let cur = null; // per-page log
  ws.on('message', async m => {
    const d = JSON.parse(m);
    if (d.id && pend[d.id]) { pend[d.id](d.result || d); delete pend[d.id]; return; }
    if (!cur) return;
    const P = d.params;
    if (d.method === 'Runtime.exceptionThrown') {
      const ex = P.exceptionDetails; cur.exc.push(((ex.exception && ex.exception.description) || ex.text).split('\n').slice(0, 2).join(' | ') + (cur.ctx ? '  [after: ' + cur.ctx + ']' : ''));
    } else if (d.method === 'Runtime.consoleAPICalled' && P.type === 'error') {
      cur.cerr.push(P.args.map(a => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ').slice(0, 220) + (cur.ctx ? '  [after: ' + cur.ctx + ']' : ''));
    } else if (d.method === 'Network.responseReceived') {
      const u = P.response.url;
      if (P.response.status >= 400 && u.includes(':' + PORT)) cur.bad.push(P.response.status + ' ' + u.replace(/^.*:\d+/, '') + (cur.ctx ? '  [after: ' + cur.ctx + ']' : ''));
    } else if (d.method === 'Fetch.requestPaused') {
      const r = P.request;
      if (r.method !== 'GET' && r.method !== 'HEAD' && r.method !== 'OPTIONS') {
        cur.writes.push(r.method + ' ' + r.url.replace(/^.*:\d+/, '') + (cur.ctx ? '  [after: ' + cur.ctx + ']' : ''));
        send('Fetch.fulfillRequest', { requestId: P.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ success: false, error: 'blocked by read-only sweep' })).toString('base64') });
      } else send('Fetch.continueRequest', { requestId: P.requestId });
    } else if (d.method === 'Page.javascriptDialogOpening') {
      cur.dialogs.push(P.type + ': ' + P.message.slice(0, 80) + (cur.ctx ? '  [after: ' + cur.ctx + ']' : ''));
      send('Page.handleJavaScriptDialog', { accept: false, promptText: '' });
    } else if (d.method === 'Page.frameNavigated' && !P.frame.parentId) {
      cur.lastUrl = P.frame.url;
    }
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', { source:
    `try{localStorage.setItem('token',${JSON.stringify(TOKEN)});localStorage.setItem('company',JSON.stringify({id:${CO},name:'Infinite Legacy — TEST'}));` +
    `localStorage.setItem('session',JSON.stringify({user:{id:1,role:'super_admin'},company:{id:${CO}}}));}catch(e){}` +
    `window.open=function(){return null};` });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result ? r.result.value : undefined; };
  const go = async (p) => { await send('Page.navigate', { url: url(p) }); await sleep(900); for (let k = 0; k < 16; k++) { const ok = await ev(`!!document.querySelector('#app-nav .lp-nav-btn')`); if (ok) break; await sleep(500); } await sleep(1200); };

  const report = [];
  for (const p of pages) {
    cur = { page: p, exc: [], cerr: [], bad: [], writes: [], dialogs: [], issues: [], ctx: '', clicked: 0, modals: 0 };
    await go(p);
    const pageUrl = url(p);
    // 1. basic structure + nav
    const base = await ev(`(function(){
      const o={};
      o.redirected = !location.href.includes(${JSON.stringify(p)});
      o.nav = !!document.querySelector('#app-nav .lp-nav-btn');
      o.topbar = !!document.querySelector('#app-topbar .btn-back');
      const btn=document.querySelector('#app-nav .lp-nav-btn');
      if(btn){ btn.click(); const dd=btn.parentElement.querySelector('.lp-dropdown'); const a=dd&&dd.querySelector('a');
        if(!dd||!dd.classList.contains('lp-open')) o.navErr='dropdown does not open on click';
        else if(a){const b=a.getBoundingClientRect();const t=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2); if(t!==a&&!a.contains(t)) o.navErr='dropdown link covered by '+(t?t.tagName+'.'+t.className:'nothing');}
        document.body.click(); }
      // onclick handlers defined?
      const KW=new Set(['if','return','event','this','function','typeof','new','var','let','const','window','document','confirm','alert','setTimeout','parseInt','parseFloat','String','Number','JSON','encodeURIComponent','Math','Date','Object','Array','Boolean','location','history','console','prompt','void','await','async','else','for','while']);
      const missing=new Set();
      document.querySelectorAll('[onclick],[onchange],[oninput],[onsubmit],[onkeyup],[onkeydown]').forEach(el=>{
        ['onclick','onchange','oninput','onsubmit','onkeyup','onkeydown'].forEach(at=>{const raw=el.getAttribute(at); if(!raw) return; const code=raw.replace(/'[^']*'|"[^"]*"/g,"''");
          const re=/(^|[;\\s(!&|?:])([A-Za-z_$][\\w$]*)\\s*\\(/g; let m;
          while((m=re.exec(code))){const n=m[2]; const prev=code.slice(0,m.index+m[1].length); if(/\\.\\s*$/.test(prev)) continue; if(KW.has(n)) continue; if(typeof window[n]!=='function') missing.add(n+' ('+at+')');}
        });
      });
      o.missing=[...missing];
      // elements referenced by modal ids
      return o;})()`);
    if (!base) { cur.issues.push('page evaluate failed'); report.push(cur); continue; }
    if (base.redirected) cur.issues.push('REDIRECTED away from page → ' + cur.lastUrl);
    if (!base.nav) cur.issues.push('NO NAV rendered');
    if (!base.topbar) cur.issues.push('no topbar / ECO Hub link');
    if (base.navErr) cur.issues.push('NAV BROKEN: ' + base.navErr);
    base.missing.forEach(n => cur.issues.push('UNDEFINED HANDLER: ' + n));

    // 2. click every visible button (outside nav), one at a time, reloading after navigations
    const labels = await ev(`(function(){
      const vis=e=>{const r=e.getBoundingClientRect();const s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&!e.closest('.modal-overlay,#app-nav,#app-topbar,.hidden');};
      const els=[...document.querySelectorAll('button, [role=tab], .tab, .tab-btn, a[onclick], [onclick]:not(input):not(select):not(tr):not(td):not(div.modal-overlay)')].filter(vis);
      const seen=new Set(); const out=[];
      els.forEach((e,i)=>{ if(e.disabled) return; const t=(e.textContent||e.title||e.id||'').trim().replace(/\\s+/g,' ').slice(0,40); if(/log ?out|sign ?out|afmeld/i.test(t)) return;
        const key=t+'|'+(e.getAttribute('onclick')||''); if(seen.has(key)) return; seen.add(key); e.setAttribute('data-sweep',String(out.length)); out.push(t||('#'+i)); });
      return out;})()`) || [];
    for (let i = 0; i < labels.length && i < 60; i++) {
      cur.ctx = 'click "' + labels[i] + '"';
      const res = await ev(`(function(){
        const e=document.querySelector('[data-sweep="${i}"]'); if(!e) return {gone:true};
        const before=[...document.querySelectorAll('.modal-overlay')].filter(o=>getComputedStyle(o).display!=='none').length;
        e.scrollIntoView({block:'center'}); e.click();
        return {before};})()`);
      await sleep(450);
      cur.clicked++;
      if (!res || res.gone) { // navigated away / re-rendered
        continue;
      }
      const st = await ev(`(function(){
        const href=location.href;
        const open=[...document.querySelectorAll('.modal-overlay, .modal, [role=dialog]')].filter(o=>{const s=getComputedStyle(o);return s.display!=='none'&&s.visibility!=='hidden'&&o.getBoundingClientRect().width>0;});
        const info=open.map(o=>{const box=o.querySelector('.modal-box,.modal-content,.modal-dialog,.modal')||o;const r=box.getBoundingClientRect();const s=getComputedStyle(o);
          const t=document.elementFromPoint(r.left+r.width/2,r.top+Math.min(r.height/2,40));
          return {id:o.id||o.className, op:+s.opacity, w:Math.round(r.width), h:Math.round(r.height), onTop: !!t && (o.contains(t)), z:s.zIndex};});
        return {href, info};})()`);
      if (st && st.href && !st.href.startsWith(pageUrl.split('?')[0])) { await go(p); await ev(`(function(){ /* re-tag */ })()`);
        // re-tag buttons after reload
        await ev(`(function(){const vis=e=>{const r=e.getBoundingClientRect();const s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&!e.closest('.modal-overlay,#app-nav,#app-topbar,.hidden');};
          const els=[...document.querySelectorAll('button, [role=tab], .tab, .tab-btn, a[onclick], [onclick]:not(input):not(select):not(tr):not(td):not(div.modal-overlay)')].filter(vis);
          const seen=new Set(); let n=0; els.forEach((e,i)=>{ if(e.disabled) return; const t=(e.textContent||e.title||e.id||'').trim().replace(/\\s+/g,' ').slice(0,40); if(/log ?out|sign ?out|afmeld/i.test(t)) return;
          const key=t+'|'+(e.getAttribute('onclick')||''); if(seen.has(key)) return; seen.add(key); e.setAttribute('data-sweep',String(n++)); });})()`);
        continue; }
      if (st && st.info.length) {
        cur.modals++;
        st.info.forEach(m => { if (m.op < 0.5 || m.w < 50 || m.h < 30) cur.issues.push(`MODAL INVISIBLE after "${labels[i]}": ${m.id} opacity=${m.op} ${m.w}x${m.h}`);
          else if (!m.onTop) cur.issues.push(`MODAL COVERED after "${labels[i]}": ${m.id} z=${m.z}`); });
        // click every button inside the open modal (writes are blocked), except close/cancel/delete
        const inner = await ev(`(function(){
          const open=[...document.querySelectorAll('.modal-overlay, .modal, [role=dialog]')].filter(o=>getComputedStyle(o).display!=='none'&&o.getBoundingClientRect().width>0);
          const top=open[open.length-1]; if(!top) return [];
          const bs=[...top.querySelectorAll('button, [role=tab], .tab, [onclick]:not(div.modal-overlay)')].filter(b=>{const r=b.getBoundingClientRect();return r.width>0&&r.height>0&&!b.disabled;});
          const out=[]; bs.forEach((b,k)=>{const t=(b.textContent||b.title||'').trim().replace(/\\s+/g,' ').slice(0,40);
            if(/^(×|✕|x|close|cancel|kanselleer|maak toe)$/i.test(t)||b.classList.contains('modal-close')||b.classList.contains('close')) return;
            if(/delete|remove|archive|cancel return|revoke|verwyder|skrap/i.test(t)) return;
            b.setAttribute('data-sweep-in',String(out.length)); out.push(t||('#'+k)); });
          return out;})()`) || [];
        for (let k = 0; k < inner.length && k < 25; k++) {
          cur.ctx = 'modal after "' + labels[i] + '" → "' + inner[k] + '"';
          const r2 = await ev(`(function(){const b=document.querySelector('[data-sweep-in="${k}"]'); if(!b) return 'gone'; b.click(); return 'ok';})()`);
          await sleep(350);
          cur.innerClicked = (cur.innerClicked || 0) + 1;
          const h = await ev('location.href');
          if (h && !h.startsWith(pageUrl.split('?')[0])) { await go(p); break; }
        }
        cur.ctx = 'click "' + labels[i] + '"';
        // close it: try a close/cancel button, then verify it closed
        const closed = await ev(`(function(){
          const open=[...document.querySelectorAll('.modal-overlay, .modal, [role=dialog]')].filter(o=>getComputedStyle(o).display!=='none'&&o.getBoundingClientRect().width>0);
          let ok=true;
          open.forEach(o=>{ const c=[...o.querySelectorAll('button, .modal-close, .close, [onclick]')].find(b=>/^(×|✕|x|close|cancel|kanselleer|maak toe|done)$/i.test((b.textContent||'').trim())||b.classList.contains('modal-close')||b.classList.contains('close'));
            if(c) c.click(); });
          return true;})()`);
        await sleep(250);
        const still = await ev(`[...document.querySelectorAll('.modal-overlay, .modal, [role=dialog]')].filter(o=>getComputedStyle(o).display!=='none'&&o.getBoundingClientRect().width>0).map(o=>o.id||o.className)`);
        if (still && still.length) {
          cur.issues.push(`MODAL WON'T CLOSE via its close/cancel button after "${labels[i]}": ${still.join(', ')}`);
          await go(p);
          await ev(`(function(){const vis=e=>{const r=e.getBoundingClientRect();const s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&!e.closest('.modal-overlay,#app-nav,#app-topbar,.hidden');};
            const els=[...document.querySelectorAll('button, [role=tab], .tab, .tab-btn, a[onclick], [onclick]:not(input):not(select):not(tr):not(td):not(div.modal-overlay)')].filter(vis);
            const seen=new Set(); let n=0; els.forEach((e,i)=>{ if(e.disabled) return; const t=(e.textContent||e.title||e.id||'').trim().replace(/\\s+/g,' ').slice(0,40); if(/log ?out|sign ?out|afmeld/i.test(t)) return;
            const key=t+'|'+(e.getAttribute('onclick')||''); if(seen.has(key)) return; seen.add(key); e.setAttribute('data-sweep',String(n++)); });})()`);
        }
      }
    }
    cur.ctx = '';
    // 3. nav still works after all the clicking?
    const navAfter = await ev(`(function(){const btn=document.querySelector('#app-nav .lp-nav-btn'); if(!btn) return 'no nav'; btn.click(); const dd=btn.parentElement.querySelector('.lp-dropdown'); const ok=dd&&dd.classList.contains('lp-open'); document.body.click(); return ok?'ok':'dropdown dead';})()`);
    if (navAfter !== 'ok') cur.issues.push('NAV AFTER CLICKS: ' + navAfter);
    report.push(cur);
    const n = cur.issues.length + cur.exc.length + cur.bad.length;
    console.log(`${n ? '✗' : '✔'} ${p}  buttons=${labels.length} clicked=${cur.clicked} modals=${cur.modals} inner=${cur.innerClicked || 0} issues=${cur.issues.length} exc=${cur.exc.length} http=${cur.bad.length} writesBlocked=${cur.writes.length}`);
  }
  fs.writeFileSync(path.join(os.tmpdir(), 'firmflow_ui_sweep_report.json'), JSON.stringify(report, null, 1));
  ws.close(); chrome.kill(); srv.close(); process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
