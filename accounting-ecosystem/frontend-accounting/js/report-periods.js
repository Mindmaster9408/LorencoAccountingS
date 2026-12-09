/**
 * ============================================================================
 * Report periods — shared by every Ledger Leo report page (2026-12-09)
 * ============================================================================
 * Spec: docs/OUDIT_GIDS_LEO_VERSLAE.md (V1–V7).
 *
 * Root cause this fixes: changing a report's dates did nothing until the user
 * pressed "Generate Report" again, so the OLD figures (e.g. 1 Jan – 31 Dec)
 * stayed on screen under the NEW dates — Turkstra's November salaries showed
 * October + November. Now:
 *   - a date change re-runs the report by itself (debounced), with an
 *     "Updating…" note while it loads;
 *   - "From" after "To" is refused with a clear message;
 *   - a Period picker fills the dates: this/last month, this/last quarter,
 *     this/last financial year (the company's own year-end), year to date,
 *     or custom dates.
 *
 * Usage (after the page's own script):
 *   ReportPeriods.attach({ from: 'dateFrom', to: 'dateTo', run: () => generateReport() });
 *   ReportPeriods.attachAsOf({ inputs: ['asAtDate'], run: () => generateReport() });
 * Helpers for comparisons: ReportPeriods.shiftYears('2026-11-30', -1), ReportPeriods.fmt(iso).
 *
 * Nothing is stored in the browser (CLAUDE.md Part D).
 * ============================================================================
 */
(function (global) {
  'use strict';

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var fyStartPromise = null;

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function iso(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }           // m = 1..12
  function lastDay(y, m) { return new Date(y, m, 0).getDate(); }              // m = 1..12
  function parse(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }
  function today() { var t = new Date(); return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() }; }

  /** Same date n years later/earlier; a month-end stays a month-end (28 Feb ↔ 29 Feb). */
  function shiftYears(s, n) {
    var p = parse(s); if (!p) return s;
    var ny = p.y + n;
    var isEnd = p.d === lastDay(p.y, p.m);
    var nd = isEnd ? lastDay(ny, p.m) : Math.min(p.d, lastDay(ny, p.m));
    return iso(ny, p.m, nd);
  }
  function fmt(s) { var p = parse(s); return p ? p.d + ' ' + MONTHS[p.m - 1] + ' ' + p.y : String(s || ''); }

  function addMonths(y, m, k) { var t = (y * 12 + (m - 1)) + k; return { y: Math.floor(t / 12), m: (t % 12) + 1 }; }

  /** Period range for a preset key, given the FY start month (1..12). */
  function rangeFor(key, fyStart) {
    var t = today(), a, b;
    switch (key) {
      case 'this-month': return [iso(t.y, t.m, 1), iso(t.y, t.m, lastDay(t.y, t.m))];
      case 'last-month': a = addMonths(t.y, t.m, -1); return [iso(a.y, a.m, 1), iso(a.y, a.m, lastDay(a.y, a.m))];
      case 'this-quarter':
      case 'last-quarter': {
        // Quarters of the company's financial year (Q1 starts in the FY start month).
        var offset = ((t.m - fyStart) % 12 + 12) % 12;            // months since FY start
        a = addMonths(t.y, t.m, -(offset % 3));                   // first month of this quarter
        if (key === 'last-quarter') a = addMonths(a.y, a.m, -3);
        b = addMonths(a.y, a.m, 2);
        return [iso(a.y, a.m, 1), iso(b.y, b.m, lastDay(b.y, b.m))];
      }
      case 'this-fy':
      case 'last-fy':
      case 'ytd': {
        var startYear = t.m >= fyStart ? t.y : t.y - 1;
        if (key === 'last-fy') startYear -= 1;
        a = { y: startYear, m: fyStart };
        b = addMonths(a.y, a.m, 11);
        if (key === 'ytd') return [iso(a.y, a.m, 1), iso(t.y, t.m, t.d)];
        return [iso(a.y, a.m, 1), iso(b.y, b.m, lastDay(b.y, b.m))];
      }
      default: return null;
    }
  }

  function authHeaders() {
    var tok = null;
    try { tok = localStorage.getItem('token') || localStorage.getItem('eco_token'); } catch (e) { /* no storage */ }
    var h = tok ? { Authorization: 'Bearer ' + tok } : {};
    if (typeof global.authH === 'function') { try { h = global.authH(); } catch (e) { /* keep fallback */ } }
    return h;
  }
  function fyStartMonth() {
    if (!fyStartPromise) {
      fyStartPromise = fetch('/api/accounting/reports/period-context', { headers: authHeaders() })
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (d) { var m = parseInt(d && d.fyStartMonth, 10); return m >= 1 && m <= 12 ? m : 3; })
        .catch(function () { return 3; });                       // SA default: March
    }
    return fyStartPromise;
  }

  function statusEl(after) {
    var s = document.createElement('span');
    s.className = 'rp-status';
    s.style.cssText = 'font-size:12px;align-self:center;margin-left:4px;color:#93c5fd;min-height:1em;';
    after.parentNode.insertBefore(s, after.nextSibling);
    return s;
  }
  function setStatus(el, text, isError) {
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? '#fca5a5' : '#93c5fd';
  }

  function runner(run, status) {
    var timer = null, seq = 0;
    return function schedule(check) {
      clearTimeout(timer);
      var problem = check && check();
      if (problem) { setStatus(status, problem, true); return; }
      setStatus(status, 'Updating…');
      timer = setTimeout(function () {
        var my = ++seq;
        Promise.resolve().then(run).then(function () {
          if (my === seq) setStatus(status, '');
        }, function () {
          if (my === seq) setStatus(status, '');
        });
      }, 300);
    };
  }

  /** Date-range report: auto re-run on change + Period picker. */
  function attach(opts) {
    var fromEl = document.getElementById(opts.from);
    var toEl = document.getElementById(opts.to);
    if (!fromEl || !toEl || typeof opts.run !== 'function') return null;
    var host = fromEl.closest('.control-group, .form-group, .filter-group, label') || fromEl;

    var picker = null;
    if (opts.presets !== false) {
      var wrap = document.createElement('div');
      wrap.className = host.classList && host.classList.length ? host.className : 'control-group';
      wrap.innerHTML = '<label>Period</label>' +
        '<select class="rp-preset" style="min-width:auto;">' +
        '<option value="custom">Custom dates</option>' +
        '<option value="this-month">This month</option>' +
        '<option value="last-month">Last month</option>' +
        '<option value="this-quarter">This quarter</option>' +
        '<option value="last-quarter">Last quarter</option>' +
        '<option value="this-fy">This financial year</option>' +
        '<option value="last-fy">Last financial year</option>' +
        '<option value="ytd">Financial year to date</option>' +
        '</select>';
      host.parentNode.insertBefore(wrap, host);
      picker = wrap.querySelector('select');
    }
    var toHost = toEl.closest('.control-group, .form-group, .filter-group, label') || toEl;
    var status = statusEl(toHost);
    var schedule = runner(opts.run, status);
    var check = function () {
      if (!fromEl.value || !toEl.value) return 'Choose both dates.';
      if (fromEl.value > toEl.value) return '"From" is after "To" — fix the dates.';
      return null;
    };

    var onDate = function () { if (picker) picker.value = 'custom'; schedule(check); };
    fromEl.addEventListener('change', onDate);
    toEl.addEventListener('change', onDate);

    if (picker) {
      picker.addEventListener('change', function () {
        if (picker.value === 'custom') { fromEl.focus(); return; }
        var key = picker.value;
        fyStartMonth().then(function (fy) {
          var r = rangeFor(key, fy); if (!r) return;
          fromEl.value = r[0]; toEl.value = r[1];
          schedule(check);
        });
      });
    }
    return { refresh: function () { schedule(check); } };
  }

  /** "As at" report (balance sheet, aged): auto re-run when a date changes. */
  function attachAsOf(opts) {
    var els = (opts.inputs || []).map(function (id) { return document.getElementById(id); }).filter(Boolean);
    if (!els.length || typeof opts.run !== 'function') return null;
    var last = els[els.length - 1];
    var status = statusEl(last.closest('.control-group, .form-group, .filter-group, label') || last);
    var schedule = runner(opts.run, status);
    var check = function () {
      for (var i = 0; i < els.length; i++) if (els[i].required !== false && !els[i].value && i === 0) return 'Choose a date.';
      return null;
    };
    els.forEach(function (el) { el.addEventListener('change', function () { schedule(check); }); });
    return { refresh: function () { schedule(check); } };
  }

  global.ReportPeriods = { attach: attach, attachAsOf: attachAsOf, shiftYears: shiftYears, fmt: fmt, rangeFor: rangeFor, fyStartMonth: fyStartMonth };
})(window);
