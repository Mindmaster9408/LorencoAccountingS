/**
 * Leo date hint — shows every date field's value in words, and catches a
 * swapped day/month before it is saved.
 *
 * Why (2026-12-10, Ruan): the browser's own date picker uses the browser's
 * language. On an English (US) browser it expects mm/dd/yyyy; a user typing
 * 03/12/2026 meaning 3 December got 12 March, and the invoice "disappeared".
 * A web page cannot change the native picker's format, so instead:
 *   1. under every <input type="date"> we show the date in words
 *      ("Thu 3 Dec 2026") — no matter the browser language, the user sees what
 *      was actually captured;
 *   2. if the date is far from today but swapping day and month would put it
 *      close to today, an amber warning offers the swapped date — one click
 *      applies it (fires input + change so page totals/logic update);
 *   3. a year outside 2000–2100 (e.g. typed "0026") is flagged.
 *
 * It never changes a value on its own and never blocks saving: a back-dated
 * invoice is legitimate. Works for fields added later (modals) because it scans
 * the page on a short timer and on every input/change event.
 * Loaded on every Leo page by navigation.js. No storage of any kind.
 */
(function () {
  'use strict';
  if (window.__leoDateHint) return;
  window.__leoDateHint = true;

  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var NEAR_DAYS = 45;          // "close to today"
  var MS_DAY = 86400000;

  function parse(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || '');
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3];
    var dt = new Date(2000, 0, 1);
    dt.setFullYear(y, mo - 1, d);              // new Date(26, …) would mean 1926
    dt.setHours(0, 0, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return { y: y, mo: mo, d: d, dt: dt };
  }

  function words(p) {
    return DAYS[p.dt.getDay()] + ' ' + p.d + ' ' + MONTHS[p.mo - 1] + ' ' + p.y;
  }

  function iso(y, mo, d) {
    return y + '-' + (mo < 10 ? '0' : '') + mo + '-' + (d < 10 ? '0' : '') + d;
  }

  function daysFromToday(dt) {
    var t = new Date(); t.setHours(0, 0, 0, 0);
    return Math.abs(Math.round((dt - t) / MS_DAY));
  }

  /** The swapped date if it is a much more likely intent, else null. */
  function likelySwap(p) {
    if (p.d > 12 || p.d === p.mo) return null;
    var s = parse(iso(p.y, p.d, p.mo));
    if (!s) return null;
    if (daysFromToday(p.dt) > NEAR_DAYS && daysFromToday(s.dt) <= NEAR_DAYS) return s;
    return null;
  }

  function injectStyle() {
    if (document.getElementById('leo-date-hint-style')) return;
    var st = document.createElement('style');
    st.id = 'leo-date-hint-style';
    st.textContent =
      '.leo-date-hint{display:block;font-size:11px;line-height:1.35;margin-top:3px;color:#9aa4c7;white-space:nowrap}' +
      '.leo-date-hint.warn{color:#f5b335;white-space:normal}' +
      '.leo-date-hint button{margin-left:6px;padding:1px 8px;font-size:11px;border-radius:4px;cursor:pointer;' +
      'border:1px solid rgba(245,179,53,.6);background:rgba(245,179,53,.15);color:#f5b335}' +
      '.leo-date-hint button:hover{background:rgba(245,179,53,.3)}';
    (document.head || document.documentElement).appendChild(st);
  }

  function hintFor(input) {
    var h = input.__leoHint;
    if (h && h.isConnected) return h;
    h = document.createElement('span');
    h.className = 'leo-date-hint';
    h.setAttribute('aria-live', 'polite');
    input.insertAdjacentElement('afterend', h);
    input.__leoHint = h;
    return h;
  }

  function render(input) {
    if (!input || input.type !== 'date' || input.dataset.noDateHint !== undefined) return;
    var v = input.value;
    if (input.__leoHintVal === v && input.__leoHint && input.__leoHint.isConnected) return;
    input.__leoHintVal = v;
    if (!v) {                                   // empty: remove any old hint
      if (input.__leoHint) { input.__leoHint.remove(); input.__leoHint = null; }
      return;
    }
    var p = parse(v);
    if (!p) return;
    injectStyle();
    var h = hintFor(input);
    h.className = 'leo-date-hint';
    h.textContent = '';

    if (p.y < 2000 || p.y > 2100) {
      h.className = 'leo-date-hint warn';
      h.textContent = '⚠ ' + words(p) + ' — check the year.';
      return;
    }

    var s = likelySwap(p);
    if (s) {
      h.className = 'leo-date-hint warn';
      h.appendChild(document.createTextNode('⚠ ' + words(p) + ' — did you mean ' + words(s) + '?'));
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'Use ' + s.d + ' ' + MONTHS[s.mo - 1];
      b.addEventListener('click', function (e) {
        e.preventDefault();
        input.value = iso(s.y, s.mo, s.d);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        render(input);
      });
      h.appendChild(b);
      return;
    }
    h.textContent = words(p);
  }

  function scan() {
    var list = document.querySelectorAll('input[type="date"]');
    for (var i = 0; i < list.length; i++) render(list[i]);
  }

  function onEvent(e) {
    var t = e.target;
    if (t && t.tagName === 'INPUT' && t.type === 'date') render(t);
  }

  document.addEventListener('input', onEvent, true);
  document.addEventListener('change', onEvent, true);
  // Pages also set values from code (opening an existing invoice, defaults):
  // a light scan picks those up. Only touches the DOM when a value changed.
  function start() { scan(); setInterval(scan, 800); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  window.LeoDateHint = { refresh: scan, _internal: { parse: parse, likelySwap: likelySwap, words: words } };
})();
