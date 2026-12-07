/**
 * help-do.js — open a page's "New …" form from a help-bot button (2026-12-07, Ruan)
 *
 * The help bots (Lenny, Pip, Wolfie, Felix, Hazel) show a "Create … now" button
 * under an answer that links to e.g. /accounting/invoices.html?do=invoice.
 * On that page this script:
 *   1. removes ?do= from the URL at once (a refresh never re-opens the form);
 *   2. waits until the page has settled (loaded, no API calls in flight);
 *   3. clicks the page's OWN button marked data-help-do="invoice" — exactly what
 *      the user would click, so every rule and permission on that form applies.
 * If the button sits on a tab that is not showing, the button may name the tab
 * to open first: data-help-open="<CSS selector of the tab>". A button that stays
 * hidden (e.g. the user has no permission) is never clicked.
 *
 * Loaded by the shared help widget (app-help-chat.js) and Paytime's help-chat.js,
 * only when the URL has ?do=. Stores nothing (CLAUDE.md Part D).
 */
(function () {
    'use strict';
    if (window.__helpDo) return;
    window.__helpDo = true;

    var key = null;
    try { key = new URLSearchParams(window.location.search).get('do'); } catch (e) { return; }
    if (!key || !/^[a-z-]{1,40}$/.test(key)) return;

    try {
        var qs = new URLSearchParams(window.location.search);
        qs.delete('do');
        var rest = qs.toString();
        history.replaceState(history.state, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
    } catch (e) { /* keep going */ }

    // Count API calls from now on, so we open the form only once the page is quiet.
    var inflight = 0, lastBusy = Date.now();
    var realFetch = window.fetch;
    if (typeof realFetch === 'function') {
        window.fetch = function () {
            inflight++; lastBusy = Date.now();
            var done = function () { inflight = Math.max(0, inflight - 1); lastBusy = Date.now(); };
            var p;
            try { p = realFetch.apply(this, arguments); } catch (e) { done(); throw e; }
            if (p && typeof p.then === 'function') p.then(done, done); else done();
            return p;
        };
    }

    var loadedAt = document.readyState === 'complete' ? Date.now() : 0;
    window.addEventListener('load', function () { loadedAt = Date.now(); });

    function shown(el) { return !!el && !el.disabled && !el.hidden && el.offsetParent !== null; }

    var started = Date.now(), tabOpened = false;
    (function tryOpen() {
        var btn = document.querySelector('[data-help-do="' + key + '"]');
        if (btn && !shown(btn) && !tabOpened) {
            var sel = btn.getAttribute('data-help-open');
            var tab = null;
            try { tab = sel ? document.querySelector(sel) : null; } catch (e) { tab = null; }
            if (shown(tab)) { tabOpened = true; tab.click(); lastBusy = Date.now(); }
        }
        var now = Date.now();
        var settled = loadedAt && now - loadedAt > 500 && inflight === 0 && now - lastBusy > 300;
        if (shown(btn) && (settled || now - started > 12000)) { btn.click(); return; }
        if (now - started > 20000) return;
        setTimeout(tryOpen, 150);
    })();
})();
