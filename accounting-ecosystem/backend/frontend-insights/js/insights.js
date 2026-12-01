/* ============================================================================
 * Insights — owner dashboard (read-only)
 * ============================================================================
 * Browser storage: ONLY the auth token is read ('insights_token', written by
 * the Eco dashboard's SSO launch). Every figure comes from /api/insights and
 * nothing is stored in the browser (CLAUDE.md Part D). The chosen period and
 * slicers live in memory only. Report packs, their text and comments live in
 * SQL via /api/insights/packs — drafts are saved to the server, never locally.
 * ========================================================================== */
(function () {
    'use strict';

    var TOKEN_KEY = 'insights_token';
    var charts = {};
    var state = { from: null, to: null, filters: { store: '', category: '', paymentMethod: '' }, loading: 0, view: 'company', groupIds: null };

    var money = new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR', maximumFractionDigits: 0 });
    var money2 = new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
    var count = new Intl.NumberFormat('en-ZA');

    var PALETTE = ['#34d399', '#38bdf8', '#a78bfa', '#fbbf24', '#f472b6', '#fb923c', '#22d3ee', '#94a3b8'];

    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function getToken() {
        try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; }
    }

    // ── Dates (local calendar, formatted YYYY-MM-DD) ─────────────────────────
    function ymd(d) {
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    function presetRange(preset) {
        var now = new Date();
        var y = now.getFullYear(), m = now.getMonth();
        switch (preset) {
            case 'last_month': return { from: ymd(new Date(y, m - 1, 1)), to: ymd(new Date(y, m, 0)) };
            case 'last_3':     return { from: ymd(new Date(y, m - 3, 1)), to: ymd(new Date(y, m, 0)) };
            case 'ytd':        return { from: ymd(new Date(y, 0, 1)), to: ymd(now) };
            case 'last_12':    return { from: ymd(new Date(y, m - 12, 1)), to: ymd(new Date(y, m, 0)) };
            default:           return { from: ymd(new Date(y, m, 1)), to: ymd(now) };
        }
    }
    function niceDate(s) {
        var p = s.split('-');
        return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    function monthLabel(key) {
        var p = key.split('-');
        return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString('en-ZA', { month: 'short', year: '2-digit' });
    }

    // ── API ──────────────────────────────────────────────────────────────────
    // opts: { method, body (object → JSON), blob: true for file downloads }
    function api(path, opts) {
        opts = opts || {};
        var token = getToken();
        if (!token) return Promise.reject({ status: 401 });
        var init = { method: opts.method || 'GET', headers: { 'Authorization': 'Bearer ' + token } };
        if (opts.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(opts.body);
        }
        return fetch(path, init).then(function (res) {
            if (opts.blob && res.ok) return res.blob();
            return res.json().catch(function () { return {}; }).then(function (body) {
                if (!res.ok) return Promise.reject({ status: res.status, body: body });
                return body;
            });
        });
    }

    function showStatus(msg, isError) {
        var el = $('status');
        el.textContent = msg || '';
        el.className = 'status' + (isError ? ' error' : '');
        el.hidden = !msg;
    }

    function handleError(err) {
        if (err && (err.status === 401 || err.status === 403) && !(err.body && err.body.module)) {
            showStatus('Your session has expired. Open Insights again from the Eco dashboard.', true);
        } else if (err && err.status === 403) {
            showStatus((err.body && err.body.message) || 'Insights is not enabled for this company.', true);
        } else {
            showStatus((err && err.body && err.body.error) || 'Could not load the dashboard. Please try again.', true);
        }
    }

    // ── KPI cards ────────────────────────────────────────────────────────────
    function changeHtml(changePct, label, invert) {
        if (changePct == null) return '<span class="flat">—</span> ' + esc(label);
        var good = invert ? changePct < 0 : changePct > 0;
        var cls = changePct === 0 ? 'flat' : (good ? 'up' : 'down');
        var arrow = changePct > 0 ? '▲' : (changePct < 0 ? '▼' : '■');
        return '<span class="' + cls + '">' + arrow + ' ' + Math.abs(changePct).toFixed(1) + '%</span> ' + esc(label);
    }
    function card(o) {
        return '<div class="kpi" style="--kpi-color:' + o.color + '">' +
            '<div class="kpi-top"><span class="kpi-label">' + esc(o.label) + '</span>' +
            '<span class="info" tabindex="0" data-tip="' + esc(o.tip) + '">i</span></div>' +
            '<div class="kpi-value">' + esc(o.value) + '</div>' +
            '<div class="kpi-change">' + o.change + '</div></div>';
    }

    function renderFinance(f, compareLabel) {
        var k = f.kpis;
        var gm = k.grossMarginPct;
        var gmChange = gm.changePts == null ? '<span class="flat">—</span> ' + esc(compareLabel)
            : '<span class="' + (gm.changePts >= 0 ? 'up' : 'down') + '">' + (gm.changePts >= 0 ? '▲ ' : '▼ ') +
              Math.abs(gm.changePts).toFixed(1) + ' pts</span> ' + esc(compareLabel);
        $('financeSource').textContent = f.source;
        $('financeKpis').innerHTML = [
            card({ label: 'Revenue', value: money.format(k.revenue.value), color: '#34d399',
                change: changeHtml(k.revenue.changePct, compareLabel),
                tip: 'Operating income on the Profit & Loss for the period, excl. VAT. Same figure as Ledger Leo\'s P&L.' }),
            card({ label: 'Gross profit', value: money.format(k.grossProfit.value), color: '#38bdf8',
                change: changeHtml(k.grossProfit.changePct, compareLabel),
                tip: 'Revenue − cost of sales.' }),
            card({ label: 'Gross margin', value: gm.value == null ? '—' : gm.value.toFixed(1) + '%', color: '#22d3ee',
                change: gmChange, tip: 'Gross profit ÷ revenue × 100. Change shown in percentage points.' }),
            card({ label: 'Net profit', value: money.format(k.netProfit.value), color: k.netProfit.value >= 0 ? '#4ade80' : '#f87171',
                change: changeHtml(k.netProfit.changePct, compareLabel),
                tip: 'Gross profit + other income − operating expenses − depreciation − finance costs.' }),
            card({ label: 'Cash in bank', value: money.format(k.cash.value), color: '#a78bfa',
                change: changeHtml(k.cash.changePct, compareLabel),
                tip: 'Net balance of all bank and cash accounts at the end of the period (an overdraft lowers it).' }),
            card({ label: 'Debtors (owed to you)', value: money.format(k.debtors.value), color: '#fbbf24',
                change: changeHtml(k.debtors.changePct, compareLabel, true),
                tip: 'Balance of the debtors control accounts at the end of the period.' }),
            card({ label: 'Creditors (you owe)', value: money.format(k.creditors.value), color: '#fb923c',
                change: changeHtml(k.creditors.changePct, compareLabel, true),
                tip: 'Balance of the creditors control accounts at the end of the period.' }),
        ].join('');

        var ds = f.trend.datasets;
        var find = function (label) { return (ds.find(function (d) { return d.label === label; }) || { data: [] }).data; };
        drawChart('financeTrend', {
            data: {
                labels: f.trend.months.map(monthLabel),
                datasets: [
                    { type: 'bar', label: 'Revenue', data: find('Revenue'), backgroundColor: 'rgba(52,211,153,0.55)', borderRadius: 4, order: 3 },
                    { type: 'line', label: 'Gross profit', data: find('Gross Profit'), borderColor: '#38bdf8', backgroundColor: '#38bdf8', tension: 0.3, order: 1 },
                    { type: 'line', label: 'Net profit', data: find('Net Profit'), borderColor: '#fbbf24', backgroundColor: '#fbbf24', tension: 0.3, order: 2 },
                ],
            },
            options: { scales: { y: moneyAxis() } },
        });
    }

    function renderSales(s, compareLabel) {
        var k = s.kpis;
        $('salesSource').textContent = s.source;
        $('salesKpis').innerHTML = [
            card({ label: 'Till sales', value: money.format(k.sales.value), color: '#34d399',
                change: changeHtml(k.sales.changePct, compareLabel),
                tip: 'Total of completed till sales, incl. VAT, after discounts. Voided sales are excluded; returns are shown separately. Will differ from P&L revenue, which is excl. VAT.' }),
            card({ label: 'Orders', value: count.format(k.orders.value), color: '#38bdf8',
                change: changeHtml(k.orders.changePct, compareLabel),
                tip: 'Number of completed sales (receipts).' }),
            card({ label: 'Avg order value', value: money2.format(k.avgOrderValue.value), color: '#a78bfa',
                change: changeHtml(k.avgOrderValue.changePct, compareLabel),
                tip: 'Till sales ÷ orders.' }),
            card({ label: 'Returns / refunds', value: money.format(s.returns.amount), color: '#f87171',
                change: '<span class="flat">' + count.format(s.returns.count) + '</span> refunds in this period',
                tip: 'Refunds processed in the period (all stores, filters not applied). Not deducted from till sales — same as Checkout Charlie\'s sales summary.' }),
        ].join('');

        drawChart('salesTrend', {
            data: {
                labels: s.trend.months.map(monthLabel),
                datasets: [
                    { type: 'bar', label: 'Sales', data: s.trend.sales, backgroundColor: 'rgba(56,189,248,0.6)', borderRadius: 4, yAxisID: 'y', order: 2 },
                    { type: 'line', label: 'Orders', data: s.trend.orders, borderColor: '#fbbf24', backgroundColor: '#fbbf24', tension: 0.3, yAxisID: 'y1', order: 1 },
                ],
            },
            options: { scales: { y: moneyAxis(), y1: { position: 'right', grid: { drawOnChartArea: false }, ticks: { color: '#94a3b8', precision: 0 } } } },
        });

        // Category donut — top 7 + "Other"
        var cats = s.byCategory.slice(0, 7);
        var rest = s.byCategory.slice(7).reduce(function (sum, c) { return sum + c.amount; }, 0);
        if (rest > 0) cats.push({ label: 'Other', amount: rest });
        $('categoryEmpty').hidden = cats.length > 0;
        $('categoryChart').parentElement.hidden = cats.length === 0;
        drawChart('categoryChart', {
            type: 'doughnut',
            data: { labels: cats.map(function (c) { return c.label; }),
                datasets: [{ data: cats.map(function (c) { return c.amount; }), backgroundColor: PALETTE, borderColor: '#090d18', borderWidth: 2 }] },
            options: { cutout: '62%', plugins: { legend: { position: 'right' }, tooltip: { callbacks: { label: pctLabel } } }, scales: {} },
        });

        $('storeEmpty').hidden = s.byStore.length > 0;
        $('storeChart').parentElement.hidden = s.byStore.length === 0;
        drawChart('storeChart', {
            type: 'bar',
            data: { labels: s.byStore.map(function (x) { return x.label; }),
                datasets: [{ label: 'Sales', data: s.byStore.map(function (x) { return x.amount; }), backgroundColor: PALETTE, borderRadius: 4 }] },
            options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: moneyAxis(), y: { ticks: { color: '#cbd5e1' }, grid: { display: false } } } },
        });

        $('topProducts').innerHTML = s.topProducts.length === 0
            ? '<tr><td colspan="5" class="muted">No sales in this period.</td></tr>'
            : s.topProducts.map(function (p, i) {
                var yoy = p.yoyPct == null ? '<span class="muted">new</span>'
                    : '<span class="' + (p.yoyPct >= 0 ? 'up' : 'down') + '">' + (p.yoyPct >= 0 ? '▲ ' : '▼ ') + Math.abs(p.yoyPct).toFixed(1) + '%</span>';
                return '<tr><td>' + (i + 1) + '</td><td>' + esc(p.productName) + '</td><td class="num">' + count.format(p.quantity) +
                    '</td><td class="num">' + money.format(p.revenue) + '</td><td class="num">' + yoy + '</td></tr>';
            }).join('');

        var payTotal = s.paymentMethods.reduce(function (sum, p) { return sum + p.amount; }, 0);
        $('paymentList').innerHTML = s.paymentMethods.length === 0 ? '' :
            '<div class="kpi-label" style="margin-bottom:6px">Payment methods</div>' +
            s.paymentMethods.map(function (p) {
                var pct = payTotal > 0 ? (p.amount / payTotal) * 100 : 0;
                return '<div class="pay-row"><span>' + esc(p.label) + '</span><span>' + money.format(p.amount) + '</span></div>' +
                    '<div class="pay-bar" style="width:' + pct.toFixed(1) + '%"></div>';
            }).join('');

        $('recentSales').innerHTML = s.recentSales.length === 0
            ? '<tr><td colspan="6" class="muted">No sales in this period.</td></tr>'
            : s.recentSales.map(function (r) {
                var d = new Date(r.createdAt);
                return '<tr><td>' + esc(d.toLocaleString('en-ZA', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })) +
                    '</td><td>' + esc(r.saleNumber || '#' + r.id) + '</td><td>' + esc(r.store) + '</td><td class="muted">' + esc(r.categories) +
                    '</td><td class="num">' + count.format(r.quantity) + '</td><td class="num">' + money2.format(r.amount) + '</td></tr>';
            }).join('');

        fillSelect('fStore', s.filterOptions.stores, state.filters.store);
        fillSelect('fCategory', s.filterOptions.categories, state.filters.category);
        fillSelect('fPayment', s.filterOptions.paymentMethods, state.filters.paymentMethod);
    }

    function fillSelect(id, options, selected) {
        var el = $(id);
        el.innerHTML = '<option value="">All</option>' + options.map(function (o) {
            return '<option value="' + esc(o) + '"' + (o === selected ? ' selected' : '') + '>' + esc(o) + '</option>';
        }).join('');
    }

    // ── People (Paytime + HR) ────────────────────────────────────────────────
    var KIND = { document: 'Document', training: 'Training', contract: 'Contract', probation: 'Probation', warning: 'Warning', renewal: 'Renewal', service: 'Service' };
    function attentionRows(items, nameKey) {
        if (!items.length) return '<tr><td class="muted">Nothing expires or falls due in the next 60 days.</td></tr>';
        return items.map(function (i) {
            var label = i.urgency === 'expired' ? (i.kind === 'service' ? 'Overdue' : 'Expired') : i.urgency === 'due' ? 'Due soon' : 'Upcoming';
            var title = String(i.title || '').replace(/_/g, ' ');
            return '<tr><td><span class="pill ' + i.urgency + '">' + label + '</span></td><td>' + esc(i[nameKey] || '') + '</td><td class="muted">' +
                esc(KIND[i.kind] || i.kind) + ': ' + esc(title) + '</td><td class="num muted">' + esc(i.date ? niceDate(i.date) : '') + '</td></tr>';
        }).join('');
    }

    function renderPeople(pp, compareLabel) {
        $('peopleSource').textContent = pp.source;
        var cards = [
            card({ label: 'Employees', value: count.format(pp.headcount), color: '#a78bfa',
                change: '<span class="flat">' + count.format(pp.starters.value) + ' joined · ' + count.format(pp.leavers.value) + ' left</span> in period',
                tip: 'Active employees in Paytime today. Joined / left = start or termination dates inside the period.' }),
        ];
        if (pp.payroll) {
            var py = pp.payroll;
            var monthsNote = py.finalizedMonths + ' of ' + py.months.length + ' payroll month' + (py.months.length === 1 ? '' : 's') + ' finalized';
            cards.push(card({ label: 'Payroll cost to company', value: money.format(py.costToCompany.value), color: '#f472b6',
                change: changeHtml(py.costToCompany.changePct, compareLabel, true),
                tip: 'Gross pay + employer UIF + SDL from FINALIZED Paytime payroll for the calendar months in this period (' + monthsNote + '). Same figures as Paytime\'s 12-month analysis.' }));
            cards.push(card({ label: 'Gross pay', value: money.format(py.gross.value), color: '#38bdf8',
                change: changeHtml(py.gross.changePct, compareLabel, true), tip: 'Total gross pay on finalized payslips. ' + monthsNote + '.' }));
            cards.push(card({ label: 'Net pay', value: money.format(py.net.value), color: '#34d399',
                change: changeHtml(py.net.changePct, compareLabel, true), tip: 'What employees received, from finalized payslips.' }));
            cards.push(card({ label: 'PAYE', value: money.format(py.paye.value), color: '#fbbf24',
                change: changeHtml(py.paye.changePct, compareLabel, true), tip: 'Employees\' tax withheld on finalized payslips.' }));
        }
        if (pp.hr) {
            var h = pp.hr.counts;
            cards.push(card({ label: 'HR items expired', value: count.format(h.expired), color: '#f87171',
                change: '<span class="flat">' + count.format(h.due) + ' due within 14 days</span>',
                tip: 'From the HR app: documents, training, contracts, probation' + ' (and warnings for owners/admins).' }));
        }
        $('peopleKpis').innerHTML = cards.join('');

        $('payrollTrendPanel').hidden = !pp.payroll;
        if (pp.payroll) {
            drawChart('payrollTrend', {
                data: {
                    labels: pp.payroll.trend.months.map(monthLabel),
                    datasets: [
                        { type: 'bar', label: 'Cost to company', data: pp.payroll.trend.costToCompany, backgroundColor: 'rgba(244,114,182,0.55)', borderRadius: 4, yAxisID: 'y', order: 2 },
                        { type: 'line', label: 'Employees paid', data: pp.payroll.trend.employeesPaid, borderColor: '#a78bfa', backgroundColor: '#a78bfa', tension: 0.3, yAxisID: 'y1', order: 1 },
                    ],
                },
                options: { scales: { y: moneyAxis(), y1: { position: 'right', grid: { drawOnChartArea: false }, ticks: { color: '#94a3b8', precision: 0 } } } },
            });
        }
        $('hrPanel').hidden = !pp.hr;
        if (pp.hr) $('hrItems').innerHTML = attentionRows(pp.hr.items, 'employeeName');
    }

    // ── Fleet (Assets) ───────────────────────────────────────────────────────
    function renderFleet(f, compareLabel) {
        $('fleetSource').textContent = f.source;
        var c = f.counts, b = f.breakdown;
        $('fleetKpis').innerHTML = [
            card({ label: 'Running costs', value: money.format(f.runningCosts.value), color: '#fb923c',
                change: changeHtml(f.runningCosts.changePct, compareLabel, true),
                tip: 'Fuel ' + money.format(b.fuel) + ' + services & repairs ' + money.format(b.service) + ' + renewals ' + money.format(b.renewal) + ' in the period. Purchase prices are not running costs.' }),
            card({ label: 'Assets in use', value: count.format(c.live), color: '#38bdf8',
                change: '<span class="flat">' + count.format(c.vehicles) + ' vehicles · ' + count.format(c.inRepair) + ' in repair</span>',
                tip: 'Assets that are not disposed or sold.' }),
            card({ label: 'Expired / overdue', value: count.format(c.expired), color: '#f87171',
                change: '<span class="flat">' + count.format(c.due) + ' due within 14 days</span>',
                tip: 'Licence discs, roadworthy, insurance and other renewals past their date, plus services overdue by date or km.' }),
        ].join('');
        drawChart('fleetTrend', {
            data: {
                labels: f.trend.map(function (m) { return monthLabel(m.month); }),
                datasets: [
                    { type: 'bar', label: 'Fuel', data: f.trend.map(function (m) { return m.fuel; }), backgroundColor: 'rgba(251,146,60,0.7)', stack: 'c', borderRadius: 3 },
                    { type: 'bar', label: 'Services & repairs', data: f.trend.map(function (m) { return m.service; }), backgroundColor: 'rgba(56,189,248,0.7)', stack: 'c', borderRadius: 3 },
                    { type: 'bar', label: 'Renewals', data: f.trend.map(function (m) { return m.renewal; }), backgroundColor: 'rgba(167,139,250,0.7)', stack: 'c', borderRadius: 3 },
                ],
            },
            options: { scales: { x: { stacked: true, ticks: { color: '#94a3b8' }, grid: { display: false } }, y: Object.assign(moneyAxis(), { stacked: true }) } },
        });
        $('fleetItems').innerHTML = attentionRows(f.items, 'assetName');
    }

    // ── Group view ───────────────────────────────────────────────────────────
    function renderGroup(g) {
        var chosen = state.groupIds || g.companies.map(function (c) { return c.companyId; });
        $('groupChecks').innerHTML = g.candidates.map(function (c) {
            return '<label><input type="checkbox" value="' + c.companyId + '"' + (chosen.indexOf(c.companyId) !== -1 ? ' checked' : '') + '> ' + esc(c.name) + '</label>';
        }).join('');
        $('groupPick').textContent = g.companies.length + ' of ' + g.candidates.length + ' companies' + (g.truncated ? ' (first 25 only)' : '');
        Array.prototype.forEach.call($('groupChecks').querySelectorAll('input'), function (el) {
            el.onchange = function () {
                var ids = Array.prototype.filter.call($('groupChecks').querySelectorAll('input'), function (x) { return x.checked; })
                    .map(function (x) { return +x.value; });
                if (!ids.length) { el.checked = true; return; }   // keep at least one company
                state.groupIds = ids;
                load();
            };
        });
        var t = g.totals;
        var m = function (v) { return v == null ? '—' : money.format(v); };
        $('groupKpis').innerHTML = [
            card({ label: 'Group revenue', value: m(t.revenue), color: '#34d399', change: '<span class="flat">excl. VAT</span>', tip: 'Sum of each company\'s P&L operating income (Ledger Leo). Intercompany sales are not eliminated.' }),
            card({ label: 'Group net profit', value: m(t.netProfit), color: t.netProfit != null && t.netProfit < 0 ? '#f87171' : '#4ade80', change: '<span class="flat">sum of companies</span>', tip: 'Sum of each company\'s net profit (Ledger Leo).' }),
            card({ label: 'Group cash', value: m(t.cash), color: '#a78bfa', change: '<span class="flat">at period end</span>', tip: 'Sum of each company\'s net bank and cash balance at the end of the period.' }),
            card({ label: 'Payroll cost', value: m(t.payrollCost), color: '#f472b6', change: '<span class="flat">' + (t.headcount == null ? '—' : count.format(t.headcount)) + ' employees</span>', tip: 'Sum of finalized Paytime payroll cost to company.' }),
        ].join('');
        var cell = function (v, isCount) { return '<td class="num">' + (v == null ? '<span class="muted">—</span>' : (isCount ? count.format(v) : money.format(v))) + '</td>'; };
        $('groupRows').innerHTML = g.companies.map(function (c) {
            return '<tr><td>' + esc(c.name) + '</td>' + cell(c.revenue) + cell(c.netProfit) + cell(c.cash) + cell(c.tillSales) + cell(c.payrollCost) + cell(c.headcount, true) + cell(c.fleetCost) + '</tr>';
        }).join('') + (g.companies.length > 1 ? '<tr class="total"><td>Total</td>' + cell(t.revenue) + cell(t.netProfit) + cell(t.cash) + cell(t.tillSales) + cell(t.payrollCost) + cell(t.headcount, true) + cell(t.fleetCost) + '</tr>' : '');
        $('groupNotes').innerHTML = g.notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
    }

    function setView(view) {
        state.view = view;
        $('viewCompany').classList.toggle('active', view === 'company');
        $('viewGroup').classList.toggle('active', view === 'group');
        $('viewPacks').classList.toggle('active', view === 'packs');
        var packs = view === 'packs';
        document.body.classList.toggle('pack-mode', packs);
        $('presetLabel').hidden = packs;
        if (packs) $('customRange').hidden = true; else $('customRange').hidden = $('preset').value !== 'custom';
        $('packsSection').hidden = !packs;
        if (!packs) {
            $('packCommentsSection').hidden = true;
            Array.prototype.forEach.call(document.querySelectorAll('.pack-note'), function (el) { el.hidden = true; });
            load();
        } else {
            showPackList();
        }
    }

    // ── Charts ───────────────────────────────────────────────────────────────
    function moneyAxis() {
        return { ticks: { color: '#94a3b8', callback: function (v) { return compactMoney(v); } }, grid: { color: 'rgba(255,255,255,0.06)' } };
    }
    function compactMoney(v) {
        var a = Math.abs(v);
        if (a >= 1e6) return 'R' + (v / 1e6).toFixed(1) + 'm';
        if (a >= 1e3) return 'R' + (v / 1e3).toFixed(0) + 'k';
        return 'R' + v;
    }
    function pctLabel(ctx) {
        var total = ctx.dataset.data.reduce(function (s, v) { return s + v; }, 0);
        var pct = total > 0 ? (ctx.parsed / total) * 100 : 0;
        return ' ' + ctx.label + ': ' + money.format(ctx.parsed) + ' (' + pct.toFixed(1) + '%)';
    }
    function drawChart(id, cfg) {
        if (typeof Chart === 'undefined') return; // CDN blocked: numbers still render
        if (charts[id]) charts[id].destroy();
        var base = {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { labels: { color: '#cbd5e1', boxWidth: 12 } },
                tooltip: { callbacks: { label: function (ctx) {
                    var v = ctx.parsed && typeof ctx.parsed === 'object' ? (ctx.chart.options.indexAxis === 'y' ? ctx.parsed.x : ctx.parsed.y) : ctx.parsed;
                    return ' ' + ctx.dataset.label + ': ' + (ctx.dataset.label === 'Orders' ? count.format(v) : money.format(v));
                } } },
            },
            scales: { x: { ticks: { color: '#94a3b8' }, grid: { display: false } } },
        };
        var opts = cfg.options || {};
        var merged = Object.assign({}, base, opts, {
            plugins: Object.assign({}, base.plugins, opts.plugins || {}),
            scales: opts.scales && Object.keys(opts.scales).length === 0 ? {} : Object.assign({}, base.scales, opts.scales || {}),
        });
        if (opts.plugins && opts.plugins.tooltip) merged.plugins.tooltip = opts.plugins.tooltip;
        charts[id] = new Chart($(id), { type: cfg.type || 'bar', data: cfg.data, options: merged });
    }

    /**
     * Renders an overview (live, or a pack's frozen snapshot) into the four sections.
     * notes: { finance, sales, people, fleet } accountant notes, or null on the live dashboard.
     */
    function renderOverview(data, notes) {
        var note = $('periodNote');
        note.hidden = false;
        note.textContent = niceDate(data.period.from) + ' – ' + niceDate(data.period.to) +
            '  ·  compared with ' + niceDate(data.comparison.from) + ' – ' + niceDate(data.comparison.to);

        var label = data.comparison.label;
        var none = { available: false };
        var fin = data.finance || none, sal = data.sales || none, people = data.people || none, fleet = data.fleet || none;
        $('financeSection').hidden = !fin.available;
        $('salesSection').hidden = !sal.available;
        $('peopleSection').hidden = !people.available;
        $('fleetSection').hidden = !fleet.available;
        if (fin.available) renderFinance(fin, label);
        if (sal.available) renderSales(sal, label);
        if (people.available) renderPeople(people, label);
        if (fleet.available) renderFleet(fleet, label);

        Array.prototype.forEach.call(document.querySelectorAll('.pack-note'), function (el) {
            var t = notes && notes[el.getAttribute('data-note')];
            el.textContent = t || '';
            el.hidden = !t;
        });

        var nothing = !fin.available && !sal.available && !people.available && !fleet.available;
        $('nothing').hidden = !nothing;
        if (nothing) {
            var perm = fin.reason === 'no_permission' && sal.reason === 'no_permission' && people.reason !== 'no_data' && fleet.reason !== 'no_data';
            $('nothingText').textContent = notes
                ? 'None of the chosen sections has figures for this period.'
                : perm
                ? 'Your role does not include access to financial or sales reports for this company.'
                : 'This company has no posted accounting entries, till sales, payroll or assets yet. Once Ledger Leo, Checkout Charlie, Paytime or Assets is in use, the dashboard fills itself.';
        }
    }

    // ── Load ─────────────────────────────────────────────────────────────────
    function load() {
        if (state.view === 'packs') return; // packs load themselves (see Report packs below)
        var q = new URLSearchParams({ from: state.from, to: state.to });
        Object.keys(state.filters).forEach(function (k) { if (state.filters[k]) q.set(k, state.filters[k]); });
        var ticket = ++state.loading;
        showStatus('Loading…');
        var companySections = ['financeSection', 'salesSection', 'peopleSection', 'fleetSection'];
        if (state.view === 'group') {
            var gq = new URLSearchParams({ from: state.from, to: state.to });
            if (state.groupIds) gq.set('companies', state.groupIds.join(','));
            companySections.concat(['nothing']).forEach(function (id) { $(id).hidden = true; });
            api('/api/insights/group?' + gq.toString()).then(function (g) {
                if (ticket !== state.loading) return;
                showStatus('');
                var note = $('periodNote');
                note.hidden = false;
                note.textContent = niceDate(g.period.from) + ' – ' + niceDate(g.period.to) + '  ·  group of ' + g.companies.length + ' compan' + (g.companies.length === 1 ? 'y' : 'ies');
                $('groupSection').hidden = false;
                renderGroup(g);
            }).catch(function (err) { if (ticket === state.loading) handleError(err); });
            return;
        }
        $('groupSection').hidden = true;
        api('/api/insights/overview?' + q.toString()).then(function (data) {
            if (ticket !== state.loading) return; // a newer request superseded this one
            showStatus('');
            renderOverview(data, null);
        }).catch(function (err) {
            if (ticket !== state.loading) return;
            handleError(err);
        });
    }

    // ── Report packs (Phase 2) ───────────────────────────────────────────────
    // Built by the accountant, read + commented on by the owner. Every draft,
    // figure snapshot and comment is on the server — nothing in the browser.
    var perms = { viewPacks: false, commentPacks: false, managePacks: false, readOnly: false };
    var pk = { current: null, editingId: null, replyTo: null, dialogMode: 'publish' };
    var SECTION_KEYS = ['finance', 'sales', 'people', 'fleet'];
    var SECTION_IDS = { finance: 'Finance', sales: 'Sales', people: 'People', fleet: 'Fleet' };
    var SECTION_NAMES = { summary: 'Summary', finance: 'Financial performance', sales: 'Till sales', people: 'People & payroll', fleet: 'Fleet & equipment' };
    var STATUS_LABEL = { draft: 'Draft', published: 'Published', withdrawn: 'Withdrawn' };

    function hideOverviewSections() {
        ['financeSection', 'salesSection', 'peopleSection', 'fleetSection', 'groupSection', 'nothing', 'packCommentsSection'].forEach(function (id) { $(id).hidden = true; });
        $('periodNote').hidden = true;
    }
    function packPanels(which) {
        $('packList').hidden = which !== 'list';
        $('packEditor').hidden = which !== 'editor';
        $('packHeader').hidden = which !== 'detail';
        $('packSummaryPanel').hidden = true;
    }
    function niceDateTime(s) {
        return s ? new Date(s).toLocaleString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    }
    function lastFullMonth() {
        var now = new Date();
        var from = new Date(now.getFullYear(), now.getMonth() - 1, 1), to = new Date(now.getFullYear(), now.getMonth(), 0);
        return { from: ymd(from), to: ymd(to), label: from.toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' }) };
    }
    function errText(err, fallback) { return (err && err.body && err.body.error) || fallback; }

    function showPackList() {
        hideOverviewSections();
        packPanels('list');
        pk.current = null;
        $('newPack').hidden = !perms.managePacks;
        $('packListIntro').textContent = perms.managePacks
            ? 'Build a pack for a month, add your commentary and publish it. The owners then see it here, can download it as a PDF and ask questions on it.'
            : 'Monthly reports published by your accountant. Open one to read it, download it or ask a question.';
        $('packRows').innerHTML = '<tr><td colspan="5" class="muted">Loading…</td></tr>';
        showStatus('');
        api('/api/insights/packs').then(function (r) {
            if (state.view !== 'packs') return;
            $('packRows').innerHTML = r.packs.length === 0
                ? '<tr><td colspan="5" class="muted">' + (perms.managePacks ? 'No packs yet — click “New pack”.' : 'Your accountant has not published a report pack yet.') + '</td></tr>'
                : r.packs.map(function (p) {
                    return '<tr class="pack-list-row" data-id="' + p.id + '"><td>' + esc(p.title) + '</td><td class="muted">' + esc(niceDate(p.period_from)) + ' – ' + esc(niceDate(p.period_to)) +
                        '</td><td><span class="pill ' + esc(p.status) + '">' + esc(STATUS_LABEL[p.status] || p.status) + '</span></td><td class="muted">' +
                        esc(p.published_at ? niceDateTime(p.published_at) + (p.published_by_name ? ' · ' + p.published_by_name : '') : '—') +
                        '</td><td class="num">' + count.format(p.comment_count || 0) + '</td></tr>';
                }).join('');
            Array.prototype.forEach.call($('packRows').querySelectorAll('tr[data-id]'), function (tr) {
                tr.addEventListener('click', function () { openPack(+tr.getAttribute('data-id')); });
            });
        }).catch(function (err) { $('packRows').innerHTML = ''; showStatus(errText(err, 'Could not load the report packs.'), true); });
    }

    function openPack(id) {
        showStatus('Loading…');
        api('/api/insights/packs/' + id).then(function (r) {
            if (state.view !== 'packs') return;
            showStatus('');
            if (r.pack.status === 'draft') openEditor(r.pack);
            else renderPackDetail(r);
        }).catch(function (err) { showStatus(errText(err, 'Could not open the report pack.'), true); });
    }

    // ── Editor (drafts) ──
    function openEditor(pack) {
        hideOverviewSections();
        packPanels('editor');
        pk.editingId = pack ? pack.id : null;
        var d = lastFullMonth();
        $('packEditorTitle').textContent = pack ? 'Draft: ' + pack.title : 'New report pack';
        $('pkTitle').value = pack ? pack.title : 'Management report — ' + d.label;
        $('pkFrom').value = pack ? pack.period_from : d.from;
        $('pkTo').value = pack ? pack.period_to : d.to;
        var secs = (pack && pack.sections) || { finance: true, sales: true, people: true, fleet: true };
        var notes = (pack && pack.section_notes) || {};
        SECTION_KEYS.forEach(function (k) {
            $('pkSec' + SECTION_IDS[k]).checked = secs[k] !== false;
            $('pkNote' + SECTION_IDS[k]).value = notes[k] || '';
        });
        $('pkSummary').value = (pack && pack.summary) || '';
        $('pkDelete').hidden = !pack;
    }
    function editorBody() {
        var sections = {}, notes = {};
        SECTION_KEYS.forEach(function (k) {
            sections[k] = $('pkSec' + SECTION_IDS[k]).checked;
            var t = $('pkNote' + SECTION_IDS[k]).value.trim();
            if (t) notes[k] = t;
        });
        return { title: $('pkTitle').value.trim(), periodFrom: $('pkFrom').value, periodTo: $('pkTo').value,
            summary: $('pkSummary').value, sectionNotes: notes, sections: sections };
    }
    function saveDraft() {
        var body = editorBody();
        if (!body.title) return Promise.reject({ body: { error: 'Give the pack a title.' } });
        if (!body.periodFrom || !body.periodTo) return Promise.reject({ body: { error: 'Choose the period.' } });
        var req = pk.editingId
            ? api('/api/insights/packs/' + pk.editingId, { method: 'PUT', body: body })
            : api('/api/insights/packs', { method: 'POST', body: body });
        return req.then(function (r) {
            pk.editingId = r.pack.id;
            $('pkDelete').hidden = false;
            $('packEditorTitle').textContent = 'Draft: ' + r.pack.title;
            return r.pack;
        });
    }
    function previewDraft() {
        var body = editorBody();
        if (!body.periodFrom || !body.periodTo) { showStatus('Choose the period first.', true); return; }
        showStatus('Loading the live figures…');
        api('/api/insights/overview?' + new URLSearchParams({ from: body.periodFrom, to: body.periodTo }).toString()).then(function (data) {
            showStatus('Preview with LIVE figures — they are frozen only when you publish.');
            SECTION_KEYS.forEach(function (k) { if (!body.sections[k]) data[k] = { available: false, reason: 'excluded' }; });
            renderOverview(data, body.sectionNotes);
        }).catch(function (err) { showStatus(errText(err, 'Could not load the figures.'), true); });
    }

    // ── Publish / e-mail dialog ──
    function openPublishDialog(mode) {
        pk.dialogMode = mode;
        $('pdTitle').textContent = mode === 'notify' ? 'E-mail the owners again' : 'Publish report pack';
        $('pdIntro').textContent = mode === 'notify'
            ? 'Sends the owners a link to this pack again.'
            : 'The figures are frozen now and the owners see the pack in Insights. A published pack cannot be changed — only withdrawn.';
        $('pdConfirm').textContent = mode === 'notify' ? 'Send' : 'Publish';
        $('pdNotify').checked = true;
        $('pdNotify').parentElement.hidden = mode === 'notify';
        $('pdError').hidden = true;
        $('pdRecipients').innerHTML = '<span class="muted small">Loading owners…</span>';
        $('publishDialog').showModal();
        api('/api/insights/packs/recipients').then(function (r) {
            $('pdRecipients').innerHTML = r.recipients.length === 0
                ? '<span class="muted small">No owner of this company has a login with an e-mail address. Add one in the Eco Hub (role “Owner (read-only)”) — you can still publish.</span>'
                : r.recipients.map(function (u) {
                    return '<label><input type="checkbox" value="' + u.userId + '"' + (u.role === 'owner_viewer' ? ' checked' : '') + '> ' + esc(u.name) +
                        ' <span class="muted small">' + esc(u.email) + ' · ' + esc(u.role === 'owner_viewer' ? 'owner (read-only)' : 'business owner') + '</span></label>';
                }).join('');
            if (!r.recipients.length && mode === 'publish') $('pdNotify').checked = false;
        }).catch(function (err) { $('pdRecipients').innerHTML = '<span class="status error">' + esc(errText(err, 'Could not load the owners.')) + '</span>'; });
    }
    function chosenRecipients() {
        return Array.prototype.filter.call($('pdRecipients').querySelectorAll('input[type=checkbox]'), function (x) { return x.checked; })
            .map(function (x) { return +x.value; });
    }
    function notificationText(n) {
        if (!n) return '';
        if (n.status === 'sent') return 'E-mail sent to ' + n.recipients + ' owner' + (n.recipients === 1 ? '' : 's') + '.';
        if (n.status === 'not_configured') return 'Published, but no e-mail went out: the e-mail service is not set up on the server.';
        return 'E-mail problem: ' + (n.error || 'not sent');
    }
    function confirmDialog() {
        var notify = pk.dialogMode === 'notify' || $('pdNotify').checked;
        var ids = notify ? chosenRecipients() : [];
        if (notify && !ids.length) { $('pdError').textContent = 'Tick at least one owner, or untick “E-mail the owners”.'; $('pdError').hidden = false; return; }
        $('pdConfirm').disabled = true;
        var done = function () { $('pdConfirm').disabled = false; };
        if (pk.dialogMode === 'notify') {
            api('/api/insights/packs/' + pk.current.pack.id + '/notify', { method: 'POST', body: { recipientUserIds: ids } }).then(function (r) {
                done(); $('publishDialog').close();
                showStatus(notificationText(r.notification), r.notification.status !== 'sent');
                openPack(pk.current.pack.id);
            }).catch(function (err) { done(); $('pdError').textContent = errText(err, 'Could not send.'); $('pdError').hidden = false; });
            return;
        }
        saveDraft().then(function (pack) {
            return api('/api/insights/packs/' + pack.id + '/publish', { method: 'POST', body: { notify: notify, recipientUserIds: ids } });
        }).then(function (r) {
            done(); $('publishDialog').close();
            renderPackDetail({ pack: r.pack, comments: [], notifications: [], permissions: { manage: true, comment: perms.commentPacks } });
            showStatus('Published. ' + notificationText(r.notification), !!(r.notification && r.notification.status !== 'sent'));
        }).catch(function (err) { done(); $('pdError').textContent = errText(err, 'Could not publish.'); $('pdError').hidden = false; });
    }

    // ── Published / withdrawn pack ──
    function renderPackDetail(r) {
        var p = r.pack;
        pk.current = r;
        pk.replyTo = null;
        packPanels('detail');
        $('phStatus').className = 'pill ' + p.status;
        $('phStatus').textContent = STATUS_LABEL[p.status] || p.status;
        $('phTitle').textContent = p.title;
        $('phMeta').textContent = niceDate(p.period_from) + ' – ' + niceDate(p.period_to) + '  ·  published ' + niceDateTime(p.published_at) +
            (p.published_by_name ? ' by ' + p.published_by_name : '') + '  ·  figures as at publishing';
        $('phWithdrawn').hidden = p.status !== 'withdrawn';
        $('phWithdrawn').textContent = p.status === 'withdrawn' ? 'Withdrawn on ' + niceDateTime(p.withdrawn_at) + '. Reason: ' + (p.withdraw_reason || '') : '';
        var manage = !!(r.permissions && r.permissions.manage);
        $('phNotify').hidden = !(manage && p.status === 'published');
        $('phWithdraw').hidden = !(manage && p.status === 'published');
        $('phNotifications').textContent = (r.notifications || []).map(function (n) {
            return niceDateTime(n.created_at) + ': ' + (n.status === 'sent' ? 'e-mailed ' + n.recipients.length + ' owner(s)' : n.status === 'not_configured' ? 'e-mail service not set up' : 'e-mail failed — ' + (n.error || ''));
        }).join('  ·  ');
        $('packSummaryPanel').hidden = !p.summary;
        $('packSummary').textContent = p.summary || '';
        renderOverview(p.snapshot, p.section_notes || {});
        renderComments(r.comments || [], !!(r.permissions && r.permissions.comment));
    }

    function renderComments(list, canComment) {
        $('packCommentsSection').hidden = false;
        var tops = list.filter(function (c) { return !c.parent_id; });
        var replies = function (id) { return list.filter(function (c) { return c.parent_id === id; }); };
        var one = function (c, isReply) {
            return '<div class="comment' + (isReply ? ' reply' : '') + '"><div class="who"><strong>' + esc(c.user_name) + '</strong>' +
                (c.user_role ? ' · ' + esc(c.user_role === 'owner_viewer' ? 'owner' : c.user_role.replace(/_/g, ' ')) : '') + ' · ' + esc(niceDateTime(c.created_at)) +
                (c.section ? ' · about ' + esc(SECTION_NAMES[c.section] || c.section) : '') + '</div><div class="body">' + esc(c.body) + '</div>' +
                (canComment && !isReply ? '<button class="btn btn-sm" data-reply="' + c.id + '" data-name="' + esc(c.user_name) + '">Reply</button>' : '') + '</div>';
        };
        $('commentList').innerHTML = tops.length === 0 ? '<p class="muted small">No questions or comments yet.</p>'
            : tops.map(function (c) { return one(c, false) + replies(c.id).map(function (x) { return one(x, true); }).join(''); }).join('');
        Array.prototype.forEach.call($('commentList').querySelectorAll('button[data-reply]'), function (b) {
            b.addEventListener('click', function () {
                pk.replyTo = +b.getAttribute('data-reply');
                $('replyingTo').textContent = 'Replying to ' + b.getAttribute('data-name');
                $('replyingTo').hidden = false;
                $('commentCancelReply').hidden = false;
                $('commentSection').hidden = true;
                $('commentBody').focus();
            });
        });
        $('commentForm').hidden = !canComment;
        cancelReply();
    }
    function cancelReply() {
        pk.replyTo = null;
        $('replyingTo').hidden = true;
        $('commentCancelReply').hidden = true;
        $('commentSection').hidden = false;
    }
    function postComment() {
        var text = $('commentBody').value.trim();
        if (!text) { showStatus('Write a comment first.', true); return; }
        $('commentPost').disabled = true;
        api('/api/insights/packs/' + pk.current.pack.id + '/comments', { method: 'POST',
            body: { body: text, parentId: pk.replyTo, section: pk.replyTo ? null : ($('commentSection').value || null) } })
            .then(function () {
                $('commentPost').disabled = false;
                $('commentBody').value = '';
                $('commentSection').value = '';
                showStatus('');
                return api('/api/insights/packs/' + pk.current.pack.id);
            }).then(function (r) { if (r) renderComments(r.comments, r.permissions.comment); })
            .catch(function (err) { $('commentPost').disabled = false; showStatus(errText(err, 'Could not save the comment.'), true); });
    }

    function downloadPdf() {
        var p = pk.current && pk.current.pack;
        if (!p) return;
        $('phPdf').disabled = true;
        api('/api/insights/packs/' + p.id + '/pdf', { blob: true }).then(function (blob) {
            $('phPdf').disabled = false;
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = (p.title || 'report_pack').replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '_') + '.pdf';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
        }).catch(function (err) { $('phPdf').disabled = false; showStatus(errText(err, 'Could not create the PDF.'), true); });
    }

    function wirePacks() {
        $('viewPacks').addEventListener('click', function () { setView('packs'); });
        $('newPack').addEventListener('click', function () { showStatus(''); openEditor(null); });
        $('editorBack').addEventListener('click', showPackList);
        $('headerBack').addEventListener('click', showPackList);
        $('pkSave').addEventListener('click', function () {
            saveDraft().then(function () { showStatus('Draft saved.'); })
                .catch(function (err) { showStatus(errText(err, 'Could not save the draft.'), true); });
        });
        $('pkPreview').addEventListener('click', previewDraft);
        $('pkPublish').addEventListener('click', function () {
            var b = editorBody();
            if (!b.title || !b.periodFrom || !b.periodTo) { showStatus('Fill in the title and period first.', true); return; }
            openPublishDialog('publish');
        });
        $('pkDelete').addEventListener('click', function () {
            if (!pk.editingId || !window.confirm('Delete this draft? This cannot be undone.')) return;
            api('/api/insights/packs/' + pk.editingId, { method: 'DELETE' }).then(function () { showStatus('Draft deleted.'); showPackList(); })
                .catch(function (err) { showStatus(errText(err, 'Could not delete the draft.'), true); });
        });
        $('pdCancel').addEventListener('click', function () { $('publishDialog').close(); });
        $('pdConfirm').addEventListener('click', confirmDialog);
        $('phNotify').addEventListener('click', function () { openPublishDialog('notify'); });
        $('phPdf').addEventListener('click', downloadPdf);
        $('phWithdraw').addEventListener('click', function () { $('wdReason').value = ''; $('wdError').hidden = true; $('withdrawDialog').showModal(); });
        $('wdCancel').addEventListener('click', function () { $('withdrawDialog').close(); });
        $('wdConfirm').addEventListener('click', function () {
            var reason = $('wdReason').value.trim();
            if (!reason) { $('wdError').textContent = 'Give a reason — the owner sees it.'; $('wdError').hidden = false; return; }
            api('/api/insights/packs/' + pk.current.pack.id + '/withdraw', { method: 'POST', body: { reason: reason } }).then(function () {
                $('withdrawDialog').close();
                showStatus('Pack withdrawn.');
                openPack(pk.current.pack.id);
            }).catch(function (err) { $('wdError').textContent = errText(err, 'Could not withdraw.'); $('wdError').hidden = false; });
        });
        $('commentPost').addEventListener('click', postComment);
        $('commentCancelReply').addEventListener('click', cancelReply);
    }

    function applyPreset() {
        var preset = $('preset').value;
        $('customRange').hidden = preset !== 'custom';
        if (preset === 'custom') {
            $('fromDate').value = state.from;
            $('toDate').value = state.to;
            return;
        }
        var r = presetRange(preset);
        state.from = r.from;
        state.to = r.to;
        load();
    }

    function init() {
        if (!getToken()) {
            showStatus('Please open Insights from the Eco dashboard.', true);
            return;
        }
        api('/api/insights/context').then(function (ctx) {
            $('companyName').textContent = ctx.company.name || ('Company ' + ctx.company.id);
            document.title = 'Insights — ' + (ctx.company.name || 'Lorenco Ecosystem');
            perms = ctx.permissions || perms;
            $('viewPacks').hidden = !perms.viewPacks;
        }).catch(function () { /* overview call reports the error */ });
        wirePacks();

        $('viewCompany').addEventListener('click', function () { setView('company'); });
        $('viewGroup').addEventListener('click', function () { setView('group'); });
        // Show the Group button only for users with more than one company to consolidate.
        api('/api/insights/group?candidatesOnly=1').then(function (g) {
            $('viewGroup').hidden = !(g.candidates && g.candidates.length > 1);
        }).catch(function () { /* no group view */ });

        $('preset').addEventListener('change', applyPreset);
        $('applyCustom').addEventListener('click', function () {
            var f = $('fromDate').value, t = $('toDate').value;
            if (!f || !t) { showStatus('Choose both a from and a to date.', true); return; }
            if (f > t) { showStatus('The from date must be on or before the to date.', true); return; }
            state.from = f; state.to = t;
            load();
        });
        [['fStore', 'store'], ['fCategory', 'category'], ['fPayment', 'paymentMethod']].forEach(function (pair) {
            $(pair[0]).addEventListener('change', function (e) { state.filters[pair[1]] = e.target.value; load(); });
        });
        $('clearFilters').addEventListener('click', function () {
            state.filters = { store: '', category: '', paymentMethod: '' };
            load();
        });

        applyPreset();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
