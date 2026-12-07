/* ============================================================================
 * Insights — owner dashboard (read-only)
 * ============================================================================
 * Browser storage: ONLY the auth token is read ('insights_token', written by
 * the Eco dashboard's SSO launch). Every figure comes from /api/insights and
 * nothing is stored in the browser (CLAUDE.md Part D). The chosen period and
 * slicers live in memory only. Report packs, their text and comments live in
 * SQL via /api/insights/packs — drafts are saved to the server, never locally.
 * Budgets (Phase 3) are edited in memory and saved to SQL via /api/insights/budgets.
 * ========================================================================== */
(function () {
    'use strict';

    var TOKEN_KEY = 'insights_token';
    var charts = {};
    var state = { from: null, to: null, filters: { store: '', category: '', paymentMethod: '' }, loading: 0, view: 'company', groupIds: null, groupId: null };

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
            '<div class="kpi-change">' + o.change + '</div>' +
            (o.budget ? '<div class="kpi-budget">' + o.budget + '</div>' : '') + '</div>';
    }

    // "Budget R x · ▲ 4.2% vs budget" — colour follows favourable/unfavourable, not the sign
    function budgetLine(v) {
        if (!v) return '';
        var txt = 'Budget ' + money.format(v.budget) + ' · ';
        if (v.variancePct == null) return txt + '<span class="flat">' + (v.variance === 0 ? 'on budget' : money.format(v.variance) + ' vs budget') + '</span>';
        var cls = v.favourable == null ? 'flat' : (v.favourable ? 'up' : 'down');
        var arrow = v.variance > 0 ? '▲' : (v.variance < 0 ? '▼' : '■');
        return txt + '<span class="' + cls + '">' + arrow + ' ' + Math.abs(v.variancePct).toFixed(1) + '%</span> vs budget';
    }

    function renderFinance(f, compareLabel) {
        var k = f.kpis;
        var bv = f.budget || null;
        var budgetTip = bv ? ' Budget: ' + bv.budgets.map(function (b) { return b.name; }).join(', ') +
            (bv.prorated ? ' (part-months pro-rated by days)' : '') + (bv.coverage < 1 ? '; the budget covers ' + Math.round(bv.coverage * 100) + '% of this period' : '') + '.' : '';
        var gm = k.grossMarginPct;
        var gmChange = gm.changePts == null ? '<span class="flat">—</span> ' + esc(compareLabel)
            : '<span class="' + (gm.changePts >= 0 ? 'up' : 'down') + '">' + (gm.changePts >= 0 ? '▲ ' : '▼ ') +
              Math.abs(gm.changePts).toFixed(1) + ' pts</span> ' + esc(compareLabel);
        $('financeSource').textContent = f.source;
        $('financeKpis').innerHTML = [
            card({ label: 'Revenue', value: money.format(k.revenue.value), color: '#34d399',
                change: changeHtml(k.revenue.changePct, compareLabel), budget: bv && budgetLine(bv.revenue),
                tip: 'Operating income on the Profit & Loss for the period, excl. VAT. Same figure as Ledger Leo\'s P&L.' + budgetTip }),
            card({ label: 'Gross profit', value: money.format(k.grossProfit.value), color: '#38bdf8',
                change: changeHtml(k.grossProfit.changePct, compareLabel), budget: bv && budgetLine(bv.grossProfit),
                tip: 'Revenue − cost of sales.' + budgetTip }),
            card({ label: 'Gross margin', value: gm.value == null ? '—' : gm.value.toFixed(1) + '%', color: '#22d3ee',
                change: gmChange, tip: 'Gross profit ÷ revenue × 100. Change shown in percentage points.' }),
            card({ label: 'Net profit', value: money.format(k.netProfit.value), color: k.netProfit.value >= 0 ? '#4ade80' : '#f87171',
                change: changeHtml(k.netProfit.changePct, compareLabel), budget: bv && budgetLine(bv.netProfit),
                tip: 'Gross profit + other income − operating expenses − depreciation − finance costs.' + budgetTip }),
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
                ].concat(bv && bv.trend ? [
                    { type: 'line', label: 'Revenue budget', data: bv.trend.revenue, borderColor: '#34d399', backgroundColor: '#34d399', borderDash: [6, 4], pointRadius: 0, spanGaps: false, order: 0 },
                    { type: 'line', label: 'Net profit budget', data: bv.trend.netProfit, borderColor: '#fbbf24', backgroundColor: '#fbbf24', borderDash: [6, 4], pointRadius: 0, spanGaps: false, order: 0 },
                ] : []),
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
        if (state.view === 'budgets' && view !== 'budgets' && !confirmLeaveBudget()) return;
        if (state.view === 'targets' && view !== 'targets' && !confirmLeaveTargets()) return;
        state.view = view;
        $('viewCompany').classList.toggle('active', view === 'company');
        $('viewGroup').classList.toggle('active', view === 'group');
        $('viewPacks').classList.toggle('active', view === 'packs');
        $('viewBudgets').classList.toggle('active', view === 'budgets');
        $('viewTargets').classList.toggle('active', view === 'targets');
        $('viewForecast').classList.toggle('active', view === 'forecast');
        var packs = view === 'packs', budgetsView = view === 'budgets', targetsView = view === 'targets', forecastView = view === 'forecast';
        var own = packs || budgetsView || targetsView || forecastView;   // views without the period picker
        document.body.classList.toggle('pack-mode', packs);
        $('presetLabel').hidden = own;
        if (own) $('customRange').hidden = true; else $('customRange').hidden = $('preset').value !== 'custom';
        $('packsSection').hidden = !packs;
        $('budgetsSection').hidden = !budgetsView;
        $('targetsSection').hidden = !targetsView;
        $('forecastSection').hidden = !forecastView;
        if (!own) {
            $('packCommentsSection').hidden = true;
            Array.prototype.forEach.call(document.querySelectorAll('.pack-note'), function (el) { el.hidden = true; });
            load();
        } else if (packs) {
            showPackList();
        } else if (budgetsView) {
            showBudgetList();
        } else if (forecastView) {
            showForecast();
        } else {
            showTargets();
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
        if (fin.available) { renderFinance(fin, label); markDrillable(!notes); }   // Phase 8: live dashboard only
        if (sal.available) renderSales(sal, label);
        if (people.available) renderPeople(people, label);
        if (fleet.available) renderFleet(fleet, label);
        var kp = data.kpis || none;
        $('kpiSection').hidden = !kp.available;
        if (kp.available) renderKpis(kp, label);
        // Phase 5: commentary (live or frozen) + the forecast frozen in a pack
        renderCommentary(data.commentary);
        $('packForecastSection').hidden = !renderFrozenForecast(data.forecast, 'packForecastBody');
        $('packForecastSource').textContent = data.forecast && data.forecast.asOf ? 'As at publishing (' + niceDate(data.forecast.asOf) + '), base scenario, incl. own lines' : '';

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
        if (state.view === 'packs' || state.view === 'budgets' || state.view === 'targets' || state.view === 'forecast') return; // these views load themselves
        var q = new URLSearchParams({ from: state.from, to: state.to });
        Object.keys(state.filters).forEach(function (k) { if (state.filters[k]) q.set(k, state.filters[k]); });
        var ticket = ++state.loading;
        showStatus('Loading…');
        var companySections = ['financeSection', 'salesSection', 'peopleSection', 'fleetSection', 'kpiSection', 'packForecastSection', 'gsPanel'];
        if (state.view === 'group') {
            $('groupBar').hidden = false;
            companySections.concat(['nothing']).forEach(function (id) { $(id).hidden = true; });
            if (state.groupId) { loadConsolidation(ticket); return; }
            $('cgSection').hidden = true;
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
        $('groupBar').hidden = true;
        $('cgSection').hidden = true;
        loadGettingStarted();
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
    var SECTION_KEYS = ['finance', 'sales', 'people', 'fleet', 'forecast'];
    var SECTION_IDS = { finance: 'Finance', sales: 'Sales', people: 'People', fleet: 'Fleet', forecast: 'Forecast' };
    var SECTION_NAMES = { summary: 'Summary', finance: 'Financial performance', sales: 'Till sales', people: 'People & payroll', fleet: 'Fleet & equipment', forecast: 'Forecast' };
    var STATUS_LABEL = { draft: 'Draft', published: 'Published', withdrawn: 'Withdrawn' };

    function hideOverviewSections() {
        ['financeSection', 'salesSection', 'peopleSection', 'fleetSection', 'kpiSection', 'packForecastSection', 'groupSection', 'groupBar', 'cgSection', 'nothing', 'packCommentsSection', 'gsPanel'].forEach(function (id) { $(id).hidden = true; });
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
        loadPackAutomation();
        api('/api/insights/packs').then(function (r) {
            if (state.view !== 'packs') return;
            $('packRows').innerHTML = r.packs.length === 0
                ? '<tr><td colspan="5" class="muted">' + (perms.managePacks ? 'No packs yet — click “New pack”.' : 'Your accountant has not published a report pack yet.') + '</td></tr>'
                : r.packs.map(function (p) {
                    return '<tr class="pack-list-row" data-id="' + p.id + '"><td>' + esc(p.title) + '</td><td class="muted">' + esc(niceDate(p.period_from)) + ' – ' + esc(niceDate(p.period_to)) +
                        '</td><td><span class="pill ' + esc(p.status) + '">' + esc(STATUS_LABEL[p.status] || p.status) + '</span>' + (p.auto_drafted && p.status === 'draft' ? ' <span class="muted small">made automatically</span>' : '') + '</td><td class="muted">' +
                        esc(p.published_at ? niceDateTime(p.published_at) + (p.published_by_name ? ' · ' + p.published_by_name : '') : '—') +
                        '</td><td class="num">' + count.format(p.comment_count || 0) + '</td></tr>';
                }).join('');
            Array.prototype.forEach.call($('packRows').querySelectorAll('tr[data-id]'), function (tr) {
                tr.addEventListener('click', function () { openPack(+tr.getAttribute('data-id')); });
            });
        }).catch(function (err) { $('packRows').innerHTML = ''; showStatus(errText(err, 'Could not load the report packs.'), true); });
    }

    // ── Pack automation (Phase 8) — settings live on the server ──
    function loadPackAutomation() {
        $('packAutoPanel').hidden = !perms.managePacks;
        if (!perms.managePacks) return;
        $('paError').hidden = true; $('paPreviewText').textContent = '';
        api('/api/insights/packs/automation').then(function (r) {
            var s = r.settings || {};
            $('paDraftOn').checked = !!s.auto_draft_enabled; $('paDraftDay').value = s.auto_draft_day || 3;
            $('paOwnerOn').checked = !!s.owner_summary_enabled; $('paOwnerDay').value = s.owner_summary_day || 7;
            $('paRecipients').value = (s.owner_recipients || []).join(', ');
            Array.prototype.forEach.call(document.querySelectorAll('#paSections input[data-sec]'), function (cb) {
                cb.checked = !!(s.draft_sections || {})[cb.getAttribute('data-sec')];
            });
        }).catch(function () { $('packAutoPanel').hidden = true; });
    }
    function savePackAutomation() {
        var secs = {};
        Array.prototype.forEach.call(document.querySelectorAll('#paSections input[data-sec]'), function (cb) { secs[cb.getAttribute('data-sec')] = cb.checked; });
        var body = { auto_draft_enabled: $('paDraftOn').checked, auto_draft_day: Number($('paDraftDay').value), draft_sections: secs,
            owner_summary_enabled: $('paOwnerOn').checked, owner_summary_day: Number($('paOwnerDay').value), owner_recipients: $('paRecipients').value };
        $('paSave').disabled = true; $('paError').hidden = true;
        api('/api/insights/packs/automation', { method: 'PUT', body: body }).then(function () {
            $('paSave').disabled = false; showStatus('Saved.');
        }).catch(function (err) { $('paSave').disabled = false; $('paError').textContent = errText(err, 'Could not save.'); $('paError').hidden = false; });
    }
    function wirePackAutomation() {
        $('paSave').addEventListener('click', savePackAutomation);
        $('paPreview').addEventListener('click', function () {
            $('paPreviewText').textContent = 'Checking…';
            api('/api/insights/packs/automation/preview', { method: 'POST' }).then(function (r) {
                var d = r.draft || {}, o = r.ownerSummary || {};
                var dt = d.status === 'exists' ? 'a pack for ' + monthLabel(d.month) + ' already exists — no draft' : d.status === 'dry_run' ? 'a draft "' + d.title + '" would be made' : 'no draft';
                var ot = o.wouldSend ? 'the owner e-mail would go to ' + o.recipients.join(', ') : 'no owner e-mail (' + (o.recipients && o.recipients.length ? 'no figures for the month' : 'no owner e-mail addresses') + ')';
                $('paPreviewText').textContent = 'This month: ' + dt + '; ' + ot + '.';
            }).catch(function (err) { $('paPreviewText').textContent = errText(err, 'Could not check.'); });
        });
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

    // ── Budgets (Phase 3) ────────────────────────────────────────────────────
    // Captured by the accountant/practice or the business owner; owner_viewer
    // reads. The grid lives in memory until Save — never in browser storage.
    var bg = { list: null, data: null, original: {}, cells: {}, canManage: false, tab: 'grid', lastYear: null, fyStartMonth: 3, segments: [] };
    var BUDGET_SECTIONS = [
        ['operating_income', 'Revenue'], ['cost_of_sales', 'Cost of sales'], ['other_income', 'Other income'],
        ['operating_expense', 'Operating expenses'], ['depreciation_amort', 'Depreciation & amortisation'], ['finance_cost', 'Finance costs'],
    ];
    var MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
    function cellKey(acc, mi) { return acc + ':' + mi; }
    function sectionOf(a) {
        for (var i = 0; i < BUDGET_SECTIONS.length; i++) if (BUDGET_SECTIONS[i][0] === a.section) return a.section;
        return a.type === 'income' ? 'operating_income' : 'operating_expense';
    }
    function fyLabelFor(startYear, startMonth) { return 'FY' + (startMonth === 1 ? startYear : startYear + 1); }
    function monthYearLabel(key) {
        var p = key.split('-');
        return MONTHS_SHORT[+p[1] - 1] + ' ' + p[0].slice(2);
    }
    function cellVal(map, k) { return map[k] == null ? null : map[k]; }
    function budgetDirty() {
        if (!bg.data) return false;
        if (bg.canManage && $('beName').value.trim() !== bg.data.budget.name) return true;
        return Object.keys(bg.cells).some(function (k) { return cellVal(bg.cells, k) !== cellVal(bg.original, k); });
    }
    function confirmLeaveBudget() {
        if (!budgetDirty()) return true;
        return window.confirm('You have unsaved budget changes. Leave without saving?');
    }
    function showBudgetPanel(which) {
        $('budgetList').hidden = which !== 'list';
        $('budgetEditor').hidden = which !== 'editor';
    }

    function showBudgetList() {
        hideOverviewSections();
        showBudgetPanel('list');
        bg.data = null;
        $('budgetRows').innerHTML = '<tr><td colspan="5" class="muted">Loading…</td></tr>';
        showStatus('');
        api('/api/insights/budgets').then(function (r) {
            if (state.view !== 'budgets') return;
            bg.list = r.budgets; bg.canManage = !!r.canManage; bg.fyStartMonth = r.fyStartMonth || 3; bg.segments = r.segments || [];
            $('newBudget').hidden = !bg.canManage;
            $('budgetListIntro').textContent = bg.canManage
                ? 'Capture a budget per financial year (per account, per month). The dashboard and report packs then show actual against budget.'
                : 'Budgets captured for this company, and how the actual figures compare.';
            $('budgetRows').innerHTML = r.budgets.length === 0
                ? '<tr><td colspan="5" class="muted">' + (bg.canManage ? 'No budgets yet — click “New budget”.' : 'No budget has been captured for this company yet.') + '</td></tr>'
                : r.budgets.map(function (b) {
                    return '<tr class="pack-list-row" data-id="' + b.id + '"><td>' + esc(b.fy_label) + '</td><td>' + esc(b.name) + '</td><td class="muted">' +
                        esc(b.segment_name || 'Whole company') + '</td><td class="num">' + count.format(b.line_count) + '</td><td class="muted">' + esc(niceDateTime(b.updated_at)) + '</td></tr>';
                }).join('');
            Array.prototype.forEach.call($('budgetRows').querySelectorAll('tr[data-id]'), function (tr) {
                tr.addEventListener('click', function () { openBudget(+tr.getAttribute('data-id')); });
            });
        }).catch(function (err) { $('budgetRows').innerHTML = ''; showStatus(errText(err, 'Could not load the budgets.'), true); });
    }

    function openBudgetDialog() {
        var now = new Date(), sm = bg.fyStartMonth;
        var curStart = (now.getMonth() + 1) >= sm ? now.getFullYear() : now.getFullYear() - 1;
        var opts = [];
        for (var y = curStart - 1; y <= curStart + 2; y++) {
            var from = new Date(y, sm - 1, 1), to = new Date(y, sm - 1 + 11, 1);
            opts.push('<option value="' + y + '-' + String(sm).padStart(2, '0') + '-01"' + (y === curStart + 1 ? ' selected' : '') + '>' +
                fyLabelFor(y, sm) + ' (' + MONTHS_SHORT[from.getMonth()] + ' ' + from.getFullYear() + ' – ' + MONTHS_SHORT[to.getMonth()] + ' ' + to.getFullYear() + ')</option>');
        }
        $('bdYear').innerHTML = opts.join('');
        $('bdSegment').innerHTML = '<option value="">The whole company</option>' + bg.segments.map(function (s) {
            return s.values.map(function (v) { return '<option value="' + v.id + '">' + esc(s.name + ': ' + v.name) + '</option>'; }).join('');
        }).join('');
        $('bdName').value = '';
        $('bdError').hidden = true;
        $('budgetDialog').showModal();
    }

    function createBudget() {
        var body = { fyStart: $('bdYear').value, segmentValueId: $('bdSegment').value || null, name: $('bdName').value.trim() || undefined };
        $('bdConfirm').disabled = true;
        api('/api/insights/budgets', { method: 'POST', body: body }).then(function (r) {
            $('budgetDialog').close();
            loadBudgetIntoEditor(r);
        }).catch(function (err) {
            $('bdError').textContent = errText(err, 'Could not create the budget.'); $('bdError').hidden = false;
        }).then(function () { $('bdConfirm').disabled = false; });
    }

    function openBudget(id) {
        showStatus('Loading…');
        api('/api/insights/budgets/' + id).then(function (r) {
            if (state.view !== 'budgets') return;
            showStatus('');
            loadBudgetIntoEditor(r);
        }).catch(function (err) { showStatus(errText(err, 'Could not open the budget.'), true); });
    }

    function loadBudgetIntoEditor(r) {
        bg.data = r;
        bg.lastYear = null;
        if (r.canManage !== undefined) bg.canManage = !!r.canManage;
        bg.original = {}; bg.cells = {};
        r.lines.forEach(function (l) { bg.original[cellKey(l.accountId, l.monthIndex)] = l.amount; bg.cells[cellKey(l.accountId, l.monthIndex)] = l.amount; });
        var b = r.budget;
        $('beTitle').textContent = b.name;
        $('beMeta').textContent = b.fy_label + ' · ' + niceDate(b.fy_start) + ' – ' + niceDate(b.fy_end) + ' · ' + (b.segment_name || 'Whole company');
        $('beName').value = b.name;
        $('beName').readOnly = !bg.canManage;
        ['beFill', 'beSave', 'beDelete'].forEach(function (id) { $(id).hidden = !bg.canManage; });
        $('beShowAll').checked = bg.canManage && r.lines.length === 0;
        $('beShowAll').parentElement.hidden = !bg.canManage;
        $('beHelp').textContent = bg.canManage
            ? 'Amounts excl. VAT, positive in the normal direction (an expense of R1 000 = 1000). Type an annual total in the Total column to spread it evenly over 12 months; ⇉ copies the first month across. Nothing is saved until you click Save.'
            : 'Read-only. Amounts excl. VAT.';
        showBudgetPanel('editor');
        setBudgetTab('grid');
        renderBudgetGrid();
        updateBudgetDirty();
    }

    function visibleAccounts() {
        var showAll = $('beShowAll').checked;
        return bg.data.accounts.filter(function (a) {
            if (showAll && a.active) return true;
            for (var i = 0; i < 12; i++) if (bg.cells[cellKey(a.id, i)] != null) return true;
            return false;
        });
    }

    function subRow(label, key, months) {
        return '<tr class="sub"><td>' + esc(label) + '</td>' + months.map(function (_, i) { return '<td class="num" data-sub="' + key + ':' + i + '"></td>'; }).join('') +
            '<td class="num" data-sub="' + key + ':t"></td></tr>';
    }

    function renderBudgetGrid() {
        var months = bg.data.budget.months, ro = !bg.canManage;
        var head = '<thead><tr><th>Account</th>' + months.map(function (m) { return '<th>' + esc(monthYearLabel(m)) + '</th>'; }).join('') + '<th>Total</th></tr></thead>';
        var rowsHtml = [];
        var accs = visibleAccounts();
        var hasCos = accs.some(function (a) { return sectionOf(a) === 'cost_of_sales'; });
        BUDGET_SECTIONS.forEach(function (sec) {
            var list = accs.filter(function (a) { return sectionOf(a) === sec[0]; });
            if (list.length) {
                rowsHtml.push('<tr class="sec"><td colspan="14">' + esc(sec[1]) + '</td></tr>');
                list.forEach(function (a) {
                    var cells = '';
                    for (var i = 0; i < 12; i++) {
                        var v = bg.cells[cellKey(a.id, i)];
                        cells += '<td><input type="text" inputmode="decimal" data-k="' + cellKey(a.id, i) + '" value="' + (v == null ? '' : v) + '"' + (ro ? ' readonly' : '') + '></td>';
                    }
                    var btns = ro ? '' : ' <button class="row-btn" data-copy="' + a.id + '" title="Copy the first month to all months">⇉</button><button class="row-btn" data-clear="' + a.id + '" title="Clear this row">✕</button>';
                    rowsHtml.push('<tr' + (a.active ? '' : ' class="inactive"') + '><td title="' + esc(a.code + ' ' + a.name) + '">' + esc(a.code + ' ' + a.name) + (a.active ? '' : ' (inactive)') + btns + '</td>' + cells +
                        '<td><input type="text" inputmode="decimal" class="total" data-total="' + a.id + '"' + (ro ? ' readonly' : '') + '></td></tr>');
                });
                rowsHtml.push(subRow('Total ' + sec[1].toLowerCase(), sec[0], months));
            }
            if ((sec[0] === 'cost_of_sales' && (hasCos || list.length)) || (sec[0] === 'operating_income' && !hasCos && list.length)) {
                rowsHtml.push(subRow('Gross profit', 'gp', months));
            }
        });
        if (!accs.length) {
            rowsHtml.push('<tr><td colspan="14" class="muted">' + (bg.canManage ? 'No amounts yet. Tick “Show all accounts” to type amounts, or use “Fill from last year”.' : 'This budget has no amounts yet.') + '</td></tr>');
        } else {
            rowsHtml.push('<tr class="net"><td>Net profit</td>' + months.map(function (_, i) { return '<td class="num" data-sub="np:' + i + '"></td>'; }).join('') + '<td class="num" data-sub="np:t"></td></tr>');
        }
        $('beGrid').innerHTML = head + '<tbody>' + rowsHtml.join('') + '</tbody>';
        updateBudgetTotals();
        markChangedInputs();
    }

    function parseAmount(raw) {
        var s = String(raw == null ? '' : raw).replace(/[\s R]/g, '');
        if (s === '') return null;
        if (s.indexOf('.') === -1) s = s.replace(',', '.'); else s = s.replace(/,/g, '');
        var n = Number(s);
        return Number.isFinite(n) && Math.abs(n) < 1e13 ? r2(n) : NaN;
    }

    function rowTotal(accId) {
        var t = 0;
        for (var i = 0; i < 12; i++) t += Number(bg.cells[cellKey(accId, i)]) || 0;
        return r2(t);
    }

    function updateBudgetTotals() {
        var sums = {};
        BUDGET_SECTIONS.forEach(function (s) { sums[s[0]] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; });
        bg.data.accounts.forEach(function (a) {
            var sec = sums[sectionOf(a)];
            for (var i = 0; i < 12; i++) { var v = Number(bg.cells[cellKey(a.id, i)]) || 0; sec[i] += v; sec[12] += v; }
            var tin = $('beGrid').querySelector('input[data-total="' + a.id + '"]');
            if (tin && document.activeElement !== tin) { var t = rowTotal(a.id); tin.value = t ? t.toFixed(2) : ''; }
        });
        var put = function (key, i, v) {
            var el = $('beGrid').querySelector('[data-sub="' + key + ':' + (i === 12 ? 't' : i) + '"]');
            if (el) el.textContent = money.format(r2(v));
        };
        for (var i = 0; i <= 12; i++) {
            BUDGET_SECTIONS.forEach(function (s) { put(s[0], i, sums[s[0]][i]); });
            var gp = sums.operating_income[i] - sums.cost_of_sales[i];
            put('gp', i, gp);
            put('np', i, gp + sums.other_income[i] - sums.operating_expense[i] - sums.depreciation_amort[i] - sums.finance_cost[i]);
        }
    }

    function markChangedInputs() {
        Array.prototype.forEach.call($('beGrid').querySelectorAll('input[data-k]'), function (el) {
            var k = el.getAttribute('data-k');
            el.classList.toggle('changed', cellVal(bg.cells, k) !== cellVal(bg.original, k) || Number.isNaN(parseAmount(el.value)));
        });
    }

    function updateBudgetDirty() { $('beDirty').hidden = !budgetDirty(); }

    // values: 12 numbers or nulls; a 0 becomes "empty" so the grid stays readable
    function setRow(accId, values) {
        for (var i = 0; i < 12; i++) {
            var v = values[i];
            bg.cells[cellKey(accId, i)] = (v == null || v === 0) ? null : r2(v);
        }
    }

    function onGridInput(e) {
        var el = e.target;
        if (!el.hasAttribute('data-k')) return;
        var v = parseAmount(el.value);
        if (Number.isNaN(v)) { el.classList.add('changed'); return; }
        bg.cells[el.getAttribute('data-k')] = v;
        updateBudgetTotals(); markChangedInputs(); updateBudgetDirty();
    }

    function onGridChange(e) {
        var el = e.target;
        if (el.hasAttribute('data-total')) {
            var acc = +el.getAttribute('data-total'), total = parseAmount(el.value);
            if (Number.isNaN(total)) { el.value = rowTotal(acc) || ''; return; }
            var vals = [];
            if (total == null) vals = [null, null, null, null, null, null, null, null, null, null, null, null];
            else {
                var each = Math.floor((total / 12) * 100) / 100;
                for (var i = 0; i < 12; i++) vals.push(each);
                vals[11] = r2(total - each * 11);   // the rounding remainder goes to the last month
            }
            setRow(acc, vals);
            renderBudgetGrid(); updateBudgetDirty();
        } else if (el.hasAttribute('data-k')) {
            var v = parseAmount(el.value);
            if (Number.isNaN(v)) { showStatus('“' + el.value + '” is not an amount.', true); return; }
            el.value = v == null ? '' : v;
            showStatus('');
        }
    }

    function onGridClick(e) {
        var t = e.target, empty = [null, null, null, null, null, null, null, null, null, null, null, null];
        if (t.hasAttribute('data-copy')) {
            var acc = +t.getAttribute('data-copy'), first = bg.cells[cellKey(acc, 0)];
            setRow(acc, empty.map(function () { return first; }));
            renderBudgetGrid(); updateBudgetDirty();
        } else if (t.hasAttribute('data-clear')) {
            setRow(+t.getAttribute('data-clear'), empty);
            renderBudgetGrid(); updateBudgetDirty();
        }
    }

    // Enter = next row, same month (like a spreadsheet)
    function onGridKey(e) {
        if (e.key !== 'Enter' || !e.target.hasAttribute('data-k')) return;
        e.preventDefault();
        var inputs = Array.prototype.slice.call($('beGrid').querySelectorAll('input[data-k]'));
        var col = e.target.getAttribute('data-k').split(':')[1];
        for (var i = inputs.indexOf(e.target) + 1; i < inputs.length; i++) {
            if (inputs[i].getAttribute('data-k').split(':')[1] === col) { inputs[i].focus(); inputs[i].select(); return; }
        }
    }

    function openFillDialog() {
        $('fdError').hidden = true;
        $('fdConfirm').disabled = false;
        $('fillDialog').showModal();
    }

    function applyFill() {
        var g = Number(String($('fdGrowth').value).replace(',', '.'));
        if (!Number.isFinite(g) || g < -100 || g > 1000) { $('fdError').textContent = 'Give a growth % between -100 and 1000.'; $('fdError').hidden = false; return; }
        var scope = $('fdScope').value;
        $('fdConfirm').disabled = true;
        var go = bg.lastYear ? Promise.resolve(bg.lastYear) : api('/api/insights/budgets/' + bg.data.budget.id + '/last-year');
        go.then(function (ly) {
            bg.lastYear = ly;
            var filled = 0;
            bg.data.accounts.forEach(function (a) {
                var vals = ly.actuals[a.id];
                if (!vals || !a.active) return;
                if (scope === 'income' && a.type !== 'income') return;
                if (scope === 'expense' && a.type !== 'expense') return;
                if (scope === 'empty') { for (var i = 0; i < 12; i++) if (bg.cells[cellKey(a.id, i)] != null) return; }
                setRow(a.id, vals.map(function (v) { return v ? r2(v * (1 + g / 100)) : null; }));
                filled++;
            });
            $('fillDialog').close();
            renderBudgetGrid(); updateBudgetDirty();
            showStatus(filled ? filled + ' account(s) filled from ' + ly.fyLabel + ' actuals' + (g ? ' ' + (g > 0 ? '+' : '') + g + '%' : '') + '. Check the amounts, then click Save.'
                : 'Nothing to fill: no ' + ly.fyLabel + ' actuals for the chosen accounts' + (scope === 'empty' ? ' that have no budget yet' : '') + '.');
        }).catch(function (err) {
            $('fdError').textContent = errText(err, "Could not load last year's figures."); $('fdError').hidden = false;
            $('fdConfirm').disabled = false;
        });
    }

    function saveBudget() {
        var bad = Array.prototype.some.call($('beGrid').querySelectorAll('input[data-k]'), function (el) { return Number.isNaN(parseAmount(el.value)); });
        if (bad) { showStatus('Some cells do not hold a valid amount (marked yellow). Fix them first.', true); return; }
        var cells = [];
        Object.keys(bg.cells).forEach(function (k) {
            var cur = cellVal(bg.cells, k);
            if (cur !== cellVal(bg.original, k)) { var p = k.split(':'); cells.push({ accountId: +p[0], monthIndex: +p[1], amount: cur }); }
        });
        var name = $('beName').value.trim();
        if (!name) { showStatus('Give the budget a name.', true); return; }
        $('beSave').disabled = true;
        showStatus('Saving…');
        api('/api/insights/budgets/' + bg.data.budget.id, { method: 'PUT', body: { cells: cells, name: name } }).then(function (r) {
            loadBudgetIntoEditor(r);
            showStatus(r.changed || r.renamed ? 'Saved (' + r.changed + ' amount' + (r.changed === 1 ? '' : 's') + ' changed).' : 'Nothing had changed.');
        }).catch(function (err) { showStatus(errText(err, 'Could not save the budget.'), true); })
          .then(function () { $('beSave').disabled = false; });
    }

    function deleteBudget() {
        if (!window.confirm('Delete the budget “' + bg.data.budget.name + '”? Report packs that were already published keep their frozen budget figures. The change log stays.')) return;
        api('/api/insights/budgets/' + bg.data.budget.id, { method: 'DELETE' }).then(function () {
            bg.data = null;
            showBudgetList();
            showStatus('Budget deleted.');
        }).catch(function (err) { showStatus(errText(err, 'Could not delete the budget.'), true); });
    }

    function setBudgetTab(tab) {
        if (tab !== 'grid' && budgetDirty() && !window.confirm('You have unsaved changes. The comparison uses the SAVED budget. Continue without saving?')) return;
        bg.tab = tab;
        $('beTabGrid').classList.toggle('active', tab === 'grid');
        $('beTabActual').classList.toggle('active', tab === 'actual');
        $('beTabChanges').classList.toggle('active', tab === 'changes');
        $('bePaneGrid').hidden = tab !== 'grid';
        $('bePaneActual').hidden = tab !== 'actual';
        $('bePaneChanges').hidden = tab !== 'changes';
        if (tab === 'actual') loadVsActual();
        if (tab === 'changes') loadBudgetChanges();
    }

    function varianceCells(v) {
        var cls = v.favourable == null ? '' : (v.favourable ? 'good' : 'bad');
        return '<td class="num">' + money.format(v.budget) + '</td><td class="num">' + money.format(v.actual) + '</td><td class="num ' + cls + '">' +
            (v.variance > 0 ? '+' : '') + money.format(v.variance) + '</td><td class="num ' + cls + '">' +
            (v.variancePct == null ? '—' : (v.variancePct > 0 ? '+' : '') + v.variancePct.toFixed(1) + '%') + '</td>';
    }

    function loadVsActual(through) {
        var q = through === undefined ? '' : '?through=' + through;
        $('beSummary').innerHTML = '<tbody><tr><td class="muted">Loading…</td></tr></tbody>';
        $('beAccounts').innerHTML = '';
        api('/api/insights/budgets/' + bg.data.budget.id + '/vs-actual' + q).then(function (r) {
            if (bg.tab !== 'actual') return;
            $('beThrough').innerHTML = r.months.map(function (m, i) {
                return '<option value="' + i + '"' + (i === r.throughMonth ? ' selected' : '') + '>' + esc(monthYearLabel(m)) + '</option>';
            }).join('');
            $('beSegNote').textContent = r.budget.segment_name ? ', only entries tagged ' + r.budget.segment_name : '';
            if (r.throughMonth < 0) {
                $('beSummary').innerHTML = '<tbody><tr><td class="muted">This financial year has not started yet, so there are no actual figures to compare with.</td></tr></tbody>';
                return;
            }
            var head = '<thead><tr><th></th><th class="num">Budget to date</th><th class="num">Actual to date</th><th class="num">Difference</th><th class="num">%</th><th class="num">Full-year budget</th></tr></thead>';
            $('beSummary').innerHTML = head + '<tbody>' + r.summary.map(function (s) {
                var strong = s.key === 'grossProfit' || s.key === 'netProfit';
                return '<tr' + (strong ? ' class="total"' : '') + '><td>' + esc(s.label) + '</td>' + varianceCells(s.ytd) + '<td class="num muted">' + money.format(s.fullYearBudget) + '</td></tr>';
            }).join('') + '</tbody>';
            $('beAccounts').innerHTML = r.rows.length === 0 ? '<tbody><tr><td class="muted">No budget amounts or actual figures yet.</td></tr></tbody>'
                : head.replace('<th></th>', '<th>Account</th>') + '<tbody>' + r.rows.map(function (a) {
                    return '<tr><td>' + esc(a.code + ' ' + a.name) + '</td>' + varianceCells(a.ytd) + '<td class="num muted">' + money.format(a.fullYearBudget) + '</td></tr>';
                }).join('') + '</tbody>';
            var find = function (k) { return r.summary.filter(function (s) { return s.key === k; })[0]; };
            var rev = find('operatingIncome'), np = find('netProfit');
            drawChart('budgetChart', {
                data: {
                    labels: r.months.map(monthYearLabel),
                    datasets: [
                        { type: 'bar', label: 'Revenue (actual)', data: rev.actual, backgroundColor: 'rgba(52,211,153,0.55)', borderRadius: 4, order: 3 },
                        { type: 'line', label: 'Revenue budget', data: rev.budget, borderColor: '#34d399', backgroundColor: '#34d399', borderDash: [6, 4], pointRadius: 0, order: 1 },
                        { type: 'line', label: 'Net profit (actual)', data: np.actual, borderColor: '#fbbf24', backgroundColor: '#fbbf24', tension: 0.3, order: 2 },
                        { type: 'line', label: 'Net profit budget', data: np.budget, borderColor: '#fbbf24', backgroundColor: '#fbbf24', borderDash: [6, 4], pointRadius: 0, order: 1 },
                    ],
                },
                options: { scales: { y: moneyAxis() } },
            });
        }).catch(function (err) { $('beSummary').innerHTML = ''; showStatus(errText(err, 'Could not compare the budget with actuals.'), true); });
    }

    function loadBudgetChanges() {
        $('beChanges').innerHTML = '<tr><td colspan="5" class="muted">Loading…</td></tr>';
        api('/api/insights/budgets/' + bg.data.budget.id + '/changes').then(function (r) {
            var months = bg.data.budget.months;
            var amt = function (v) { return v == null ? '<span class="muted">—</span>' : money2.format(v); };
            $('beChanges').innerHTML = r.changes.length === 0 ? '<tr><td colspan="5" class="muted">No changes yet.</td></tr>'
                : r.changes.map(function (c) {
                    var what = c.event === 'line' ? esc((c.account_code || '') + ' ' + (c.account_name || 'account ' + c.account_id)) + ' · ' + esc(monthYearLabel(months[c.month_index]))
                        : c.event === 'created' ? 'Budget created' + (c.detail ? ' (' + esc(c.detail) + ')' : '')
                        : c.event === 'renamed' ? 'Renamed to “' + esc(c.budget_name) + '” ' + esc(c.detail || '') : esc(c.event);
                    return '<tr><td class="muted">' + esc(niceDateTime(c.created_at)) + '</td><td>' + esc(c.user_name) + '</td><td>' + what + '</td><td class="num">' +
                        (c.event === 'line' ? amt(c.old_amount) : '') + '</td><td class="num">' + (c.event === 'line' ? amt(c.new_amount) : '') + '</td></tr>';
                }).join('');
        }).catch(function (err) { $('beChanges').innerHTML = ''; showStatus(errText(err, 'Could not load the change log.'), true); });
    }

    function wireBudgets() {
        $('viewBudgets').addEventListener('click', function () { setView('budgets'); });
        $('newBudget').addEventListener('click', openBudgetDialog);
        $('bdCancel').addEventListener('click', function () { $('budgetDialog').close(); });
        $('bdConfirm').addEventListener('click', createBudget);
        $('beBack').addEventListener('click', function () { if (confirmLeaveBudget()) showBudgetList(); });
        $('beTabGrid').addEventListener('click', function () { setBudgetTab('grid'); });
        $('beTabActual').addEventListener('click', function () { setBudgetTab('actual'); });
        $('beTabChanges').addEventListener('click', function () { setBudgetTab('changes'); });
        $('beThrough').addEventListener('change', function () { loadVsActual(+$('beThrough').value); });
        $('beShowAll').addEventListener('change', renderBudgetGrid);
        $('beName').addEventListener('input', updateBudgetDirty);
        $('beFill').addEventListener('click', openFillDialog);
        $('fdCancel').addEventListener('click', function () { $('fillDialog').close(); });
        $('fdConfirm').addEventListener('click', applyFill);
        $('beSave').addEventListener('click', saveBudget);
        $('beDelete').addEventListener('click', deleteBudget);
        var grid = $('beGrid');
        grid.addEventListener('input', onGridInput);
        grid.addEventListener('change', onGridChange);
        grid.addEventListener('click', onGridClick);
        grid.addEventListener('keydown', onGridKey);
        window.addEventListener('beforeunload', function (e) {
            if (state.view === 'budgets' && budgetDirty()) { e.preventDefault(); e.returnValue = ''; }
        });
    }

    // ── Key ratios (Phase 3b) ────────────────────────────────────────────────
    // Values come with the overview (live, or frozen in a pack); targets and
    // settings are edited on the Targets tab and saved to SQL — never locally.
    var KPI_STATUS = { green: 'On target', amber: 'Warning', red: 'Off target', none: 'No target', na: 'n/a' };
    var KPI_PACKS = { general: 'General', retail: 'Retail' };

    function fmtKpi(v, unit) {
        if (v == null || isNaN(v)) return '—';
        switch (unit) {
            case 'pct': return v.toFixed(1) + '%';
            case 'days': return Math.round(v) + ' days';
            case 'months': return v.toFixed(1) + ' months';
            case 'ratio': return v.toFixed(2);
            case 'times': return v.toFixed(1) + '×';
            case 'money': return money.format(v);
            default: return count.format(v);
        }
    }

    function sparkline(series, status) {
        if (!series) return '';
        var pts = series.map(function (v, i) { return v == null ? null : [i, v]; }).filter(Boolean);
        if (pts.length < 2) return '';
        var w = 180, h = 28, xs = series.length - 1 || 1;
        var vals = pts.map(function (p) { return p[1]; });
        var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals), span = max - min || 1;
        var color = status === 'red' ? '#f87171' : status === 'amber' ? '#facc15' : status === 'green' ? '#4ade80' : '#38bdf8';
        var d = pts.map(function (p) { return (p[0] / xs * w).toFixed(1) + ',' + (h - 2 - (p[1] - min) / span * (h - 4)).toFixed(1); }).join(' ');
        return '<svg width="100%" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">' +
            '<polyline fill="none" stroke="' + color + '" stroke-width="1.6" points="' + d + '"/></svg>';
    }

    function renderKpis(kp, compareLabel) {
        $('kpiSource').textContent = kp.source;
        var c = kp.counts || {};
        $('kpiSummary').textContent = 'Targets for ' + kp.fyLabel + ': ' + (c.green || 0) + ' on target · ' + (c.amber || 0) + ' warning · ' + (c.red || 0) + ' off target' +
            (perms.manageTargets ? ' — set targets on the Targets tab.' : '.');
        var packs = {};
        kp.items.forEach(function (i) { (packs[i.pack] = packs[i.pack] || []).push(i); });
        $('kpiPacks').innerHTML = Object.keys(packs).map(function (p) {
            return '<div class="kpi-pack-title">' + esc(KPI_PACKS[p] || p) + '</div><div class="ratio-grid">' + packs[p].map(function (i) {
                var meta = i.target == null ? '<span>No target</span>'
                    : '<span>Target ' + esc(fmtKpi(i.target, i.unit)) + (i.warning != null ? ' · warn ' + esc(fmtKpi(i.warning, i.unit)) : '') + '</span>';
                var prev = i.previous == null ? '' : ' Previous period: ' + fmtKpi(i.previous, i.unit) + ' (' + compareLabel + ').';
                var tip = i.how + ' ' + (i.direction === 'higher' ? 'Higher is better.' : 'Lower is better.') + prev + (i.series ? ' Line: last 12 months.' : '');
                return '<div class="ratio s-' + i.status + '"><div class="r-top"><span class="r-label">' + esc(i.label) + '</span>' +
                    '<span class="info" tabindex="0" data-tip="' + esc(tip) + '">i</span></div>' +
                    '<div class="r-value">' + esc(fmtKpi(i.value, i.unit)) + '</div>' +
                    '<div class="r-meta">' + meta + '<span class="pill s-' + i.status + '">' + esc(KPI_STATUS[i.status] || '') + '</span></div>' +
                    sparkline(i.series, i.status) + '</div>';
            }).join('') + '</div>';
        }).join('');
    }

    // ── Targets tab ──
    var tg = { config: null, canManage: false, snapshot: null };

    function tgCollect() {
        var targets = [], enabled = {};
        Array.prototype.forEach.call($('tgRows').querySelectorAll('tr[data-key]'), function (tr) {
            var key = tr.getAttribute('data-key');
            enabled[key] = tr.querySelector('input[data-f="on"]').checked;
            targets.push({ key: key, target: tr.querySelector('input[data-f="target"]').value.trim(), warning: tr.querySelector('input[data-f="warning"]').value.trim() });
        });
        var recipients = $('tgRecipients').value.split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
        return {
            fyStart: tg.config.fyStart, targets: targets, enabled: enabled,
            alerts: { enabled: $('tgAlertsOn').checked, recipients: recipients, day: Number($('tgAlertDay').value || 5) },
        };
    }
    function tgDirty() { return !!(tg.config && tg.canManage && JSON.stringify(tgCollect()) !== tg.snapshot); }
    function confirmLeaveTargets() { return !tgDirty() || window.confirm('You have unsaved target changes. Leave without saving?'); }
    function tgUpdateDirty() { $('tgDirty').hidden = !tgDirty(); }

    function showTargets(fyStart) {
        hideOverviewSections();
        $('tgRows').innerHTML = '<tr><td colspan="6" class="muted">Loading…</td></tr>';
        showStatus('');
        api('/api/insights/kpis/config' + (fyStart ? '?fyStart=' + encodeURIComponent(fyStart) : '')).then(function (r) {
            if (state.view !== 'targets') return;
            renderTargets(r);
            loadTargetChanges();
        }).catch(function (err) { $('tgRows').innerHTML = ''; showStatus(errText(err, 'Could not load the KPI targets.'), true); });
    }

    function renderTargets(r) {
        tg.config = r; tg.canManage = !!r.canManage;
        var cur = Number(r.fyStart.slice(0, 4)), sm = r.fyStartMonth, opts = [];
        var nowY = new Date().getFullYear();
        for (var y = Math.min(cur, nowY) - 2; y <= Math.max(cur, nowY) + 1; y++) {
            var v = y + '-' + String(sm).padStart(2, '0') + '-01';
            opts.push('<option value="' + v + '"' + (v === r.fyStart ? ' selected' : '') + '>' + fyLabelFor(y, sm) + '</option>');
        }
        $('tgYear').innerHTML = opts.join('');
        $('tgIntro').textContent = tg.canManage
            ? 'Set a target per ratio for ' + r.fyLabel + '. The optional warning level gives an amber band between on target (green) and off target (red). Switch off ratios that do not apply to this business.'
            : 'Targets set by the accountant or business owner for ' + r.fyLabel + '.';
        var ro = tg.canManage ? '' : ' disabled';
        var lastPack = null, rows = [];
        r.kpis.forEach(function (k) {
            if (k.pack !== lastPack) { rows.push('<tr><td colspan="6" class="pack">' + esc((r.packs && r.packs[k.pack]) || k.pack) + '</td></tr>'); lastPack = k.pack; }
            var unitHint = { pct: '%', days: 'days', months: 'months', ratio: '', times: '×', money: 'R', count: '' }[k.unit] || '';
            rows.push('<tr data-key="' + esc(k.key) + '"' + (k.enabled ? '' : ' class="off"') + '>' +
                '<td><input type="checkbox" data-f="on"' + (k.enabled ? ' checked' : '') + ro + '></td>' +
                '<td>' + esc(k.label) + ' <span class="info" tabindex="0" data-tip="' + esc(k.how) + '">i</span></td>' +
                '<td class="muted">' + (k.direction === 'higher' ? 'higher ▲' : 'lower ▼') + '</td>' +
                '<td class="num"><input type="number" step="any" data-f="target" value="' + (k.target == null ? '' : k.target) + '"' + ro + '></td>' +
                '<td class="num"><input type="number" step="any" data-f="warning" value="' + (k.warning == null ? '' : k.warning) + '"' + ro + '></td>' +
                '<td class="muted small">' + esc(unitHint) + '</td></tr>');
        });
        $('tgRows').innerHTML = rows.join('');
        $('tgAlertsOn').checked = !!r.settings.alertsEnabled;
        $('tgAlertDay').value = r.settings.alertDay || 5;
        $('tgRecipients').value = (r.settings.alertRecipients || []).join(', ');
        ['tgAlertsOn', 'tgAlertDay', 'tgRecipients'].forEach(function (id) { $(id).disabled = !tg.canManage; });
        $('tgSave').hidden = !tg.canManage;
        $('tgPreview').hidden = !tg.canManage;
        $('tgPreviewText').textContent = '';
        tg.snapshot = JSON.stringify(tgCollect());
        tgUpdateDirty();
    }

    function saveTargets() {
        var body = tgCollect();
        // light client-side check; the server validates everything again
        for (var i = 0; i < body.targets.length; i++) {
            var t = body.targets[i];
            if (t.warning !== '' && t.target === '') { showStatus('A warning level needs a target (' + t.key.replace(/_/g, ' ') + ').', true); return; }
        }
        $('tgSave').disabled = true;
        showStatus('Saving…');
        api('/api/insights/kpis/config', { method: 'PUT', body: body }).then(function (r) {
            renderTargets(r);
            loadTargetChanges();
            showStatus(r.changed ? 'Saved.' : 'Nothing had changed.');
        }).catch(function (err) { showStatus(errText(err, 'Could not save the targets.'), true); })
          .then(function () { $('tgSave').disabled = false; });
    }

    function previewAlert() {
        $('tgPreviewText').textContent = 'Building…';
        api('/api/insights/kpis/alerts/preview', { method: 'POST', body: {} }).then(function (r) {
            $('tgPreviewText').textContent = r.red.length
                ? 'For ' + r.month + ': ' + r.red.length + ' off target (' + r.red.join(', ') + ')' + (r.amber.length ? ', ' + r.amber.length + ' warning' : '') +
                  '. ' + (r.recipients.length ? 'Would go to ' + r.recipients.length + ' recipient(s).' : 'No recipients found — add addresses above.')
                : 'For ' + r.month + ': nothing off target — no e-mail would be sent.';
        }).catch(function (err) { $('tgPreviewText').textContent = errText(err, 'Could not build the preview.'); });
    }

    function loadTargetChanges() {
        api('/api/insights/kpis/changes').then(function (r) {
            var fmt = function (v) { return v == null ? '—' : String(v); };
            $('tgChanges').innerHTML = r.changes.length === 0 ? '<tr><td colspan="3" class="muted">No changes yet.</td></tr>'
                : r.changes.map(function (c) {
                    var what = c.event === 'target' ? esc(c.label) + ' ' + esc(c.fy_start ? '(' + c.fy_start.slice(0, 7) + ')' : '') + ': target ' + esc(fmt(c.old_target)) + ' → ' + esc(fmt(c.new_target)) +
                            (c.old_warning != null || c.new_warning != null ? ', warning ' + esc(fmt(c.old_warning)) + ' → ' + esc(fmt(c.new_warning)) : '')
                        : c.event === 'removed' ? esc(c.label) + ': target removed (was ' + esc(fmt(c.old_target)) + ')'
                        : 'Settings: ' + esc(c.detail || '');
                    return '<tr><td class="muted">' + esc(niceDateTime(c.created_at)) + '</td><td>' + esc(c.user_name) + '</td><td>' + what + '</td></tr>';
                }).join('');
        }).catch(function () { $('tgChanges').innerHTML = ''; });
    }

    function wireTargets() {
        $('viewTargets').addEventListener('click', function () { setView('targets'); });
        $('tgYear').addEventListener('change', function () {
            if (!confirmLeaveTargets()) { $('tgYear').value = tg.config.fyStart; return; }
            showTargets($('tgYear').value);
        });
        $('tgSave').addEventListener('click', saveTargets);
        $('tgPreview').addEventListener('click', previewAlert);
        $('tgRows').addEventListener('input', tgUpdateDirty);
        $('tgRows').addEventListener('change', function (e) {
            if (e.target.getAttribute('data-f') === 'on') e.target.closest('tr').classList.toggle('off', !e.target.checked);
            tgUpdateDirty();
        });
        ['tgAlertsOn', 'tgAlertDay', 'tgRecipients'].forEach(function (id) { $(id).addEventListener('input', tgUpdateDirty); $(id).addEventListener('change', tgUpdateDirty); });
        window.addEventListener('beforeunload', function (e) {
            if (state.view === 'targets' && tgDirty()) { e.preventDefault(); e.returnValue = ''; }
        });
    }

    // ── Saved groups + consolidation (Phase 4) ───────────────────────────────
    // Everything comes from /api/insights/groups…; nothing is kept in the browser.
    var gs = { groups: [], candidates: [], current: null, consolidation: null, frozenPack: null, elimAccounts: {} };

    function cgMoney(v) { return v == null ? '—' : money.format(v); }

    function refreshGroupList(selectId) {
        return Promise.all([
            api('/api/insights/groups').catch(function () { return { groups: [] }; }),
            api('/api/insights/groups/candidates').catch(function () { return { companies: [] }; }),
        ]).then(function (r) {
            gs.groups = r[0].groups || [];
            gs.candidates = r[1].companies || [];
            var sel = $('groupSelect');
            sel.innerHTML = '<option value="">My companies (simple sum)</option>' + gs.groups.map(function (g) {
                return '<option value="' + g.id + '">' + esc(g.name) + (g.is_active ? '' : ' (inactive)') + '</option>';
            }).join('');
            if (selectId !== undefined) state.groupId = selectId;
            sel.value = state.groupId ? String(state.groupId) : '';
            if (state.groupId && !gs.groups.some(function (g) { return g.id === state.groupId; })) { state.groupId = null; sel.value = ''; }
            $('cgNewGroup').hidden = gs.candidates.length < 2;
            return gs;
        });
    }

    function currentGroup() { return gs.groups.filter(function (g) { return g.id === state.groupId; })[0] || null; }

    function updateGroupButtons() {
        var g = currentGroup();
        $('cgEditGroup').hidden = !(g && g.canManage);
        $('cgShowElims').hidden = !g;
        $('cgShowPacks').hidden = !g;
        $('cgShowTargets').hidden = !g;
        if (!g) $('cgTargetsPanel').hidden = true;
    }

    function loadConsolidation(ticket) {
        var q = new URLSearchParams({ from: state.from, to: state.to });
        $('groupSection').hidden = true;
        gs.frozenPack = null;
        api('/api/insights/groups/' + state.groupId + '/consolidation?' + q.toString()).then(function (c) {
            if (ticket !== state.loading || state.view !== 'group') return;
            showStatus('');
            gs.consolidation = c;
            renderConsolidation(c, null);
        }).catch(function (err) { if (ticket === state.loading) handleError(err); });
    }

    function renderConsolidation(c, frozen) {
        $('cgSection').hidden = false;
        $('cgFrozen').hidden = !frozen;
        if (frozen) $('cgFrozen').textContent = 'Frozen figures from the group pack “' + frozen.title + '” — published ' + niceDateTime(frozen.published_at) +
            (frozen.status === 'withdrawn' ? ' · WITHDRAWN: ' + (frozen.withdraw_reason || '') : '') + '.';
        var note = $('periodNote');
        note.hidden = false;
        note.textContent = niceDate(c.period.from) + ' – ' + niceDate(c.period.to) + '  ·  consolidated  ·  balance sheet at ' + niceDate(c.period.to);
        $('cgTitle').textContent = c.group.name + ' — consolidated';
        $('cgSource').textContent = 'Ledger Leo, all group companies, after eliminations';
        $('cgMembers').textContent = c.members.map(function (m) { return m.name + (m.isParent ? ' (parent)' : ' — ' + m.ownershipPct + '%'); }).join(' · ');
        $('cgWarnings').innerHTML = (c.warnings || []).map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('');
        renderFrozenForecast(frozen ? c.forecast : null, 'cgForecast');   // Phase 5: only a group pack carries a frozen forecast

        var d = c.dashboard;
        $('cgKpis').innerHTML = [
            card({ label: 'Group revenue', value: cgMoney(d.revenue), color: '#34d399', change: '<span class="flat">after eliminations</span>', tip: 'Sum of every group company\'s revenue (Ledger Leo P&L) less sales between group companies.' }),
            card({ label: 'Group gross profit', value: cgMoney(d.grossProfit), color: '#38bdf8', change: '<span class="flat">after eliminations</span>', tip: 'Revenue − cost of sales for the group.' }),
            card({ label: 'Group net profit', value: cgMoney(d.netProfit), color: d.netProfit >= 0 ? '#4ade80' : '#f87171',
                change: '<span class="flat">owners ' + cgMoney(d.netProfitParent) + ' · minority ' + cgMoney(d.nci) + '</span>', tip: 'Full consolidation: 100% of every company. The part of the subsidiaries not owned by the group belongs to minority shareholders.' }),
            card({ label: 'Group cash', value: cgMoney(d.cash), color: '#a78bfa', change: '<span class="flat">net of overdrafts</span>', tip: 'All bank and cash accounts of the group at the period end, less overdrafts.' }),
            card({ label: 'Debtors (outside the group)', value: cgMoney(d.debtors), color: '#fbbf24', change: '<span class="flat">intercompany removed</span>', tip: 'Debtors at the period end, without amounts owed by other group companies.' }),
            card({ label: 'Creditors (outside the group)', value: cgMoney(d.creditors), color: '#fb923c', change: '<span class="flat">intercompany removed</span>', tip: 'Creditors at the period end, without amounts owed to other group companies.' }),
        ].join('');
        drawChart('cgTrend', {
            data: { labels: d.trend.map(function (t) { return monthLabel(t.month); }),
                datasets: [
                    { type: 'bar', label: 'Revenue', data: d.trend.map(function (t) { return t.revenue; }), backgroundColor: 'rgba(52,211,153,0.55)', borderRadius: 4, order: 2 },
                    { type: 'line', label: 'Net profit', data: d.trend.map(function (t) { return t.netProfit; }), borderColor: '#fbbf24', backgroundColor: '#fbbf24', tension: 0.3, order: 1 },
                ] },
            options: { scales: { y: moneyAxis() } },
        });
        renderCgTables(c);
        $('cgIcPanel').hidden = !(c.intercompany && c.intercompany.pairs.length);
        $('cgIc').innerHTML = (c.intercompany.pairs || []).map(function (p) {
            var diffCls = function (v) { return Math.abs(v) >= 0.01 ? ' class="num bad"' : ' class="num"'; };
            return '<tr><td>' + esc(p.sellerName + ' → ' + p.buyerName) + '</td><td class="num">' + cgMoney(p.sellerPl) + '</td><td class="num">' + cgMoney(p.buyerPl) +
                '</td><td' + diffCls(p.plDifference) + '>' + cgMoney(p.plDifference) + '</td><td class="num">' + cgMoney(p.receivable) + '</td><td class="num">' + cgMoney(p.payable) +
                '</td><td' + diffCls(p.bsDifference) + '>' + cgMoney(p.bsDifference) + '</td></tr>';
        }).join('');
        $('cgRatiosWrap').hidden = !(c.ratios && c.ratios.length);
        $('cgRatios').innerHTML = (c.ratios || []).map(cgRatioHtml).join('');
        renderCgPhase7(c);
        $('cgNotes').innerHTML = (c.notes || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
    }

    function renderCgTables(c) {
        var per = $('cgPerCompany').checked;
        var cols = per ? c.members : [];
        var head = '<thead><tr><th></th>' + cols.map(function (m) { return '<th class="num">' + esc(m.name) + '</th>'; }).join('') +
            '<th class="num">Companies</th><th class="num">Eliminations</th><th class="num">Group</th></tr></thead>';
        var row = function (label, l, strong) {
            return '<tr' + (strong ? ' class="total"' : '') + '><td>' + esc(label) + '</td>' + cols.map(function (m) { return '<td class="num">' + cgMoney(l.values ? l.values[m.companyId] : null) + '</td>'; }).join('') +
                '<td class="num">' + cgMoney(l.own) + '</td><td class="num' + (l.elim ? ' elim' : '') + '">' + (l.elim ? cgMoney(l.elim) : '—') + '</td><td class="num"><strong>' + cgMoney(l.group) + '</strong></td></tr>';
        };
        var blank = function (label, value) {
            return '<tr><td class="muted">' + esc(label) + '</td>' + cols.map(function () { return '<td></td>'; }).join('') + '<td></td><td></td><td class="num muted">' + cgMoney(value) + '</td></tr>';
        };
        $('cgPl').innerHTML = head + '<tbody>' + c.pl.lines.map(function (l) { return row(l.label, l, l.strong); }).join('') +
            blank('of which: owners of the parent', c.pl.parentShare) + blank('of which: minority shareholders', c.pl.nci) + '</tbody>';
        var bsRows = [];
        c.bs.sections.forEach(function (s) {
            s.lines.forEach(function (l) { bsRows.push(row(l.label, l, false)); });
            bsRows.push(row('Total ' + s.label.toLowerCase(), s.total, true));
        });
        bsRows.push(blank('Equity: owners of the parent', c.bs.parentEquity));
        bsRows.push(blank('Equity: minority shareholders', c.bs.nciEquity));
        $('cgBs').innerHTML = head + '<tbody>' + bsRows.join('') + '</tbody>';
        $('cgBsTitle').textContent = 'Consolidated balance sheet at ' + niceDate(c.period.to);
        $('cgBalanced').textContent = c.bs.balanced ? 'Balances' : 'Does not balance';
        $('cgBalanced').className = 'pill ' + (c.bs.balanced ? 's-green' : 's-red');
    }

    // ── Group editor ──
    function openGroupDialog(editing) {
        var g = editing ? currentGroup() : null;
        $('gdlgTitle').textContent = g ? 'Edit group' : 'New group';
        $('gdlgName').value = g ? g.name : '';
        var pool = gs.candidates.slice();
        if (g) g.members.forEach(function (m) { if (!pool.some(function (p) { return p.companyId === m.companyId; })) pool.push({ companyId: m.companyId, name: m.name }); });
        pool.sort(function (a, b) { return a.name.localeCompare(b.name); });
        $('gdlgParent').innerHTML = pool.map(function (p) { return '<option value="' + p.companyId + '">' + esc(p.name) + '</option>'; }).join('');
        if (g) $('gdlgParent').value = String(g.parent_company_id);
        $('gdlgParent').disabled = !!g;
        var memberOf = function (id) { return g ? g.members.filter(function (m) { return m.companyId === id; })[0] : null; };
        $('gdlgMembers').innerHTML = pool.map(function (p) {
            var m = memberOf(p.companyId);
            return '<div class="gm-row" data-id="' + p.companyId + '"><label class="inline"><input type="checkbox" data-f="in"' + (m ? ' checked' : '') + '> ' + esc(p.name) + '</label>' +
                '<input type="number" data-f="pct" min="0.01" max="100" step="0.01" value="' + (m ? m.ownershipPct : 100) + '"> %</div>';
        }).join('');
        $('gdlgError').hidden = true;
        syncParentRow();
        $('groupDialog').showModal();
    }
    function syncParentRow() {
        var parent = $('gdlgParent').value;
        Array.prototype.forEach.call($('gdlgMembers').querySelectorAll('.gm-row'), function (r) {
            var isP = r.getAttribute('data-id') === parent;
            var cb = r.querySelector('input[data-f="in"]'), pct = r.querySelector('input[data-f="pct"]');
            if (isP) { cb.checked = true; pct.value = 100; }
            cb.disabled = isP; pct.disabled = isP;
        });
    }
    function saveGroupDialog() {
        var editing = $('gdlgTitle').textContent === 'Edit group';
        var members = [];
        Array.prototype.forEach.call($('gdlgMembers').querySelectorAll('.gm-row'), function (r) {
            if (r.querySelector('input[data-f="in"]').checked) members.push({ companyId: +r.getAttribute('data-id'), ownershipPct: Number(r.querySelector('input[data-f="pct"]').value) });
        });
        var body = { name: $('gdlgName').value.trim(), parentCompanyId: +$('gdlgParent').value, members: members };
        var req = editing ? api('/api/insights/groups/' + state.groupId, { method: 'PUT', body: body }) : api('/api/insights/groups', { method: 'POST', body: body });
        $('gdlgSave').disabled = true;
        req.then(function (r) {
            $('groupDialog').close();
            return refreshGroupList(r.group.id);
        }).then(function () { updateGroupButtons(); load(); })
          .catch(function (err) { $('gdlgError').textContent = errText(err, 'Could not save the group.'); $('gdlgError').hidden = false; })
          .then(function () { $('gdlgSave').disabled = false; });
    }

    // ── Eliminations ──
    function showElims() {
        $('cgElimPanel').hidden = false;
        $('cgPackPanel').hidden = true;
        var g = currentGroup();
        $('cgElimForm').hidden = !(g && g.canManage);
        $('cgElimRows').innerHTML = '<tr><td colspan="7" class="muted">Loading…</td></tr>';
        api('/api/insights/groups/' + state.groupId + '/eliminations').then(function (r) {
            $('cgElimRows').innerHTML = r.eliminations.length === 0 ? '<tr><td colspan="7" class="muted">No manual eliminations yet.</td></tr>'
                : r.eliminations.map(function (e) {
                    var amt = e.lines.reduce(function (s, l) { return s + l.debit; }, 0);
                    var applies = e.kind === 'pl' ? e.month : e.month + ' → ' + (e.to_month || 'open');
                    var lines = e.lines.map(function (l) { return esc(l.company_name + ' · ' + l.code + ' ' + l.account_name + ' ' + (l.debit ? 'Dr ' + money2.format(l.debit) : 'Cr ' + money2.format(l.credit))); }).join('<br>');
                    return '<tr' + (e.status === 'cancelled' ? ' class="cancelled"' : '') + '><td>' + e.id + '</td><td>' + (e.kind === 'pl' ? 'P&amp;L' : 'Balance sheet') + '</td><td>' + esc(applies) +
                        '</td><td>' + esc(e.description) + '<div class="muted small">' + lines + '</div>' + (e.status === 'cancelled' ? '<div class="small bad">Cancelled: ' + esc(e.cancel_reason || '') + '</div>' : '') +
                        '</td><td class="num">' + money2.format(amt) + '</td><td class="muted small">' + esc(e.created_by_name) + '<br>' + esc(niceDateTime(e.created_at)) + '</td><td>' +
                        (g && g.canManage && e.status === 'active' ? '<button class="btn btn-sm btn-danger" data-cancel="' + e.id + '">Cancel</button>' : '') + '</td></tr>';
                }).join('');
        }).catch(function (err) { $('cgElimRows').innerHTML = ''; showStatus(errText(err, 'Could not load the eliminations.'), true); });
        if (g && g.canManage && !$('elLines').children.length) { addElimLine(); addElimLine(); }
    }
    function memberOptions() {
        var g = currentGroup();
        return (g ? g.members : []).map(function (m) { return '<option value="' + m.companyId + '">' + esc(m.name) + '</option>'; }).join('');
    }
    function loadAccountsInto(sel, companyId) {
        var kind = $('elKind').value, key = companyId + '|' + kind;
        var fill = function (list) { sel.innerHTML = '<option value="">Account…</option>' + list.map(function (a) { return '<option value="' + a.id + '">' + esc(a.code + ' ' + a.name) + '</option>'; }).join(''); };
        if (gs.elimAccounts[key]) { fill(gs.elimAccounts[key]); return; }
        sel.innerHTML = '<option value="">Loading…</option>';
        api('/api/insights/groups/' + state.groupId + '/accounts?companyId=' + companyId + '&kind=' + kind).then(function (r) { gs.elimAccounts[key] = r.accounts; fill(r.accounts); })
            .catch(function () { sel.innerHTML = '<option value="">Could not load accounts</option>'; });
    }
    function addElimLine() {
        var tr = document.createElement('tr');
        tr.innerHTML = '<td><select data-f="co">' + memberOptions() + '</select></td><td><select data-f="acc"></select></td>' +
            '<td class="num"><input type="number" step="0.01" min="0" data-f="dr"></td><td class="num"><input type="number" step="0.01" min="0" data-f="cr"></td>' +
            '<td><button class="row-btn" data-f="rm" title="Remove line">✕</button></td>';
        $('elLines').appendChild(tr);
        loadAccountsInto(tr.querySelector('[data-f="acc"]'), tr.querySelector('[data-f="co"]').value);
        elimTotals();
    }
    function elimTotals() {
        var d = 0, c = 0;
        Array.prototype.forEach.call($('elLines').querySelectorAll('tr'), function (tr) { d += Number(tr.querySelector('[data-f="dr"]').value) || 0; c += Number(tr.querySelector('[data-f="cr"]').value) || 0; });
        $('elTotD').textContent = money2.format(d); $('elTotC').textContent = money2.format(c);
        $('elTotD').className = $('elTotC').className = 'num' + (Math.round(d * 100) === Math.round(c * 100) && d > 0 ? ' good' : ' bad');
    }
    function saveElim() {
        var lines = Array.prototype.map.call($('elLines').querySelectorAll('tr'), function (tr) {
            return { companyId: +tr.querySelector('[data-f="co"]').value, accountId: +tr.querySelector('[data-f="acc"]').value,
                debit: Number(tr.querySelector('[data-f="dr"]').value) || 0, credit: Number(tr.querySelector('[data-f="cr"]').value) || 0 };
        });
        var body = { kind: $('elKind').value, month: $('elMonth').value, toMonth: $('elKind').value === 'bs' ? ($('elTo').value || null) : null, description: $('elDesc').value.trim(), lines: lines };
        $('elError').hidden = true;
        api('/api/insights/groups/' + state.groupId + '/eliminations', { method: 'POST', body: body }).then(function () {
            $('elLines').innerHTML = ''; $('elDesc').value = '';
            showElims();
            load();
            showStatus('Elimination saved.');
        }).catch(function (err) { $('elError').textContent = errText(err, 'Could not save the elimination.'); $('elError').hidden = false; });
    }
    function cancelElim(id) {
        var reason = window.prompt('Why are you cancelling this elimination? (kept in the change log)');
        if (!reason) return;
        api('/api/insights/groups/' + state.groupId + '/eliminations/' + id + '/cancel', { method: 'POST', body: { reason: reason } })
            .then(function () { showElims(); load(); }).catch(function (err) { showStatus(errText(err, 'Could not cancel.'), true); });
    }

    // ── Group packs ──
    var gp = { editing: null, recipients: [] };
    function showGroupPacks() {
        $('cgPackPanel').hidden = false;
        $('cgElimPanel').hidden = true;
        $('cgPackForm').hidden = true;
        var g = currentGroup();
        $('gpNew').hidden = !(g && g.canManage);
        $('cgPackRows').innerHTML = '<tr><td colspan="5" class="muted">Loading…</td></tr>';
        api('/api/insights/groups/' + state.groupId + '/packs').then(function (r) {
            $('cgPackRows').innerHTML = r.packs.length === 0 ? '<tr><td colspan="5" class="muted">No group packs yet.</td></tr>'
                : r.packs.map(function (p) {
                    return '<tr class="pack-list-row" data-id="' + p.id + '"><td>' + esc(p.title) + '</td><td class="muted">' + esc(niceDate(p.period_from)) + ' – ' + esc(niceDate(p.period_to)) +
                        '</td><td><span class="pill ' + esc(p.status) + '">' + esc(STATUS_LABEL[p.status] || p.status) + '</span></td><td class="muted">' + esc(p.published_at ? niceDateTime(p.published_at) : '—') +
                        '</td><td class="num">' + count.format(p.comment_count || 0) + '</td></tr>';
                }).join('');
            Array.prototype.forEach.call($('cgPackRows').querySelectorAll('tr[data-id]'), function (tr) { tr.addEventListener('click', function () { openGroupPack(+tr.getAttribute('data-id')); }); });
        }).catch(function (err) { $('cgPackRows').innerHTML = ''; showStatus(errText(err, 'Could not load the group packs.'), true); });
    }
    function openGroupPackForm(pack) {
        gp.editing = pack || null;
        var lm = lastFullMonth();
        $('gpFormTitle').textContent = pack ? 'Draft: ' + pack.title : 'New group pack';
        $('gpTitle').value = pack ? pack.title : 'Group report — ' + lm.label;
        $('gpFrom').value = pack ? pack.period_from : lm.from;
        $('gpTo').value = pack ? pack.period_to : lm.to;
        $('gpSummary').value = pack ? (pack.summary || '') : '';
        $('gpNote').value = pack ? ((pack.section_notes || {}).finance || '') : '';
        $('gpDelete').hidden = !pack;
        $('gpNotify').checked = false;
        $('gpRecipients').innerHTML = '';
        $('gpError').hidden = true;
        $('cgPackForm').hidden = false;
        api('/api/insights/groups/' + state.groupId + '/packs/recipients').then(function (r) {
            gp.recipients = r.recipients;
            $('gpRecipients').innerHTML = r.recipients.length === 0 ? '<span class="muted small">No owners with an e-mail address can see the whole group.</span>'
                : r.recipients.map(function (x) { return '<label><input type="checkbox" value="' + x.userId + '" checked> ' + esc(x.name) + ' <span class="muted small">' + esc(x.email) + '</span></label>'; }).join('');
        }).catch(function () { /* recipients optional */ });
    }
    function groupPackBody() {
        return { title: $('gpTitle').value.trim(), periodFrom: $('gpFrom').value, periodTo: $('gpTo').value, summary: $('gpSummary').value, sectionNotes: { finance: $('gpNote').value } };
    }
    function saveGroupPack() {
        var base = '/api/insights/groups/' + state.groupId + '/packs';
        var req = gp.editing ? api(base + '/' + gp.editing.id, { method: 'PUT', body: groupPackBody() }) : api(base, { method: 'POST', body: groupPackBody() });
        return req.then(function (r) { gp.editing = r.pack; $('gpDelete').hidden = false; showStatus('Draft saved.'); return r.pack; })
            .catch(function (err) { $('gpError').textContent = errText(err, 'Could not save the draft.'); $('gpError').hidden = false; throw err; });
    }
    function publishGroupPack() {
        var notify = $('gpNotify').checked;
        var ids = Array.prototype.filter.call($('gpRecipients').querySelectorAll('input'), function (x) { return x.checked; }).map(function (x) { return +x.value; });
        if (!window.confirm('Publish now? The consolidated figures are frozen and the group owners can see the pack.')) return;
        saveGroupPack().then(function (pack) {
            return api('/api/insights/groups/' + state.groupId + '/packs/' + pack.id + '/publish', { method: 'POST', body: { notify: notify, recipientUserIds: ids } });
        }).then(function (r) {
            showStatus('Group pack published' + (r.notification ? ' — e-mail: ' + r.notification.status : '') + '.');
            showGroupPacks();
        }).catch(function (err) { $('gpError').textContent = errText(err, 'Could not publish.'); $('gpError').hidden = false; });
    }
    function deleteGroupPack() {
        if (!gp.editing || !window.confirm('Delete this draft?')) return;
        api('/api/insights/groups/' + state.groupId + '/packs/' + gp.editing.id, { method: 'DELETE' }).then(function () { showGroupPacks(); })
            .catch(function (err) { showStatus(errText(err, 'Could not delete.'), true); });
    }
    function openGroupPack(id) {
        api('/api/insights/groups/' + state.groupId + '/packs/' + id).then(function (r) {
            if (r.pack.status === 'draft') { openGroupPackForm(r.pack); return; }
            gs.frozenPack = r;
            renderConsolidation(r.pack.snapshot, r.pack);
            $('cgPackPanel').hidden = true;
            $('cgPackDetail').hidden = false;
            $('gdTitle').textContent = r.pack.title;
            $('gdMeta').textContent = 'Published by ' + (r.pack.published_by_name || '—') + ' on ' + niceDateTime(r.pack.published_at) + (r.pack.status === 'withdrawn' ? ' · Withdrawn: ' + (r.pack.withdraw_reason || '') : '');
            $('gdSummary').textContent = r.pack.summary || '';
            var n = (r.pack.section_notes || {}).finance;
            $('gdNote').hidden = !n; $('gdNote').textContent = n || '';
            $('gdWithdraw').hidden = !(r.permissions.manage && r.pack.status === 'published');
            $('gdCommentForm').hidden = !r.permissions.comment;
            $('gdComments').innerHTML = r.comments.length === 0 ? '<p class="muted small">No comments yet.</p>' : r.comments.map(function (c) {
                return '<div class="comment' + (c.parent_id ? ' reply' : '') + '"><div class="who"><strong>' + esc(c.user_name) + '</strong> · ' + esc(niceDateTime(c.created_at)) + '</div><div class="body">' + esc(c.body) + '</div></div>';
            }).join('');
        }).catch(function (err) { showStatus(errText(err, 'Could not open the group pack.'), true); });
    }
    function backToLive() {
        $('cgPackDetail').hidden = true;
        gs.frozenPack = null;
        load();
    }

    function wireGroups() {
        $('groupSelect').addEventListener('change', function () {
            state.groupId = $('groupSelect').value ? +$('groupSelect').value : null;
            $('cgElimPanel').hidden = true; $('cgPackPanel').hidden = true; $('cgPackDetail').hidden = true;
            gs.elimAccounts = {}; $('elLines').innerHTML = '';
            updateGroupButtons();
            load();
        });
        $('cgPerCompany').addEventListener('change', function () { var c = gs.frozenPack ? gs.frozenPack.pack.snapshot : gs.consolidation; if (c) renderCgTables(c); });
        $('cgNewGroup').addEventListener('click', function () { openGroupDialog(false); });
        $('cgEditGroup').addEventListener('click', function () { openGroupDialog(true); });
        $('gdlgParent').addEventListener('change', syncParentRow);
        $('gdlgCancel').addEventListener('click', function () { $('groupDialog').close(); });
        $('gdlgSave').addEventListener('click', saveGroupDialog);
        $('cgShowElims').addEventListener('click', showElims);
        $('cgElimClose').addEventListener('click', function () { $('cgElimPanel').hidden = true; });
        $('elKind').addEventListener('change', function () {
            $('elToWrap').hidden = $('elKind').value !== 'bs';
            Array.prototype.forEach.call($('elLines').querySelectorAll('tr'), function (tr) { loadAccountsInto(tr.querySelector('[data-f="acc"]'), tr.querySelector('[data-f="co"]').value); });
        });
        $('elAddLine').addEventListener('click', addElimLine);
        $('elLines').addEventListener('change', function (e) {
            if (e.target.getAttribute('data-f') === 'co') loadAccountsInto(e.target.closest('tr').querySelector('[data-f="acc"]'), e.target.value);
            elimTotals();
        });
        $('elLines').addEventListener('input', elimTotals);
        $('elLines').addEventListener('click', function (e) { if (e.target.getAttribute('data-f') === 'rm') { e.target.closest('tr').remove(); elimTotals(); } });
        $('elSave').addEventListener('click', saveElim);
        $('cgElimRows').addEventListener('click', function (e) { var id = e.target.getAttribute('data-cancel'); if (id) cancelElim(+id); });
        $('cgShowPacks').addEventListener('click', showGroupPacks);
        $('cgPackClose').addEventListener('click', function () { $('cgPackPanel').hidden = true; });
        $('gpNew').addEventListener('click', function () { openGroupPackForm(null); });
        $('gpSave').addEventListener('click', function () { saveGroupPack().catch(function () {}); });
        $('gpPublish').addEventListener('click', publishGroupPack);
        $('gpDelete').addEventListener('click', deleteGroupPack);
        $('gdBack').addEventListener('click', backToLive);
        $('gdPdf').addEventListener('click', function () {
            var p = gs.frozenPack && gs.frozenPack.pack; if (!p) return;
            api('/api/insights/groups/' + state.groupId + '/packs/' + p.id + '/pdf', { blob: true }).then(function (blob) {
                var url = URL.createObjectURL(blob), a = document.createElement('a');
                a.href = url; a.download = (p.title || 'group_pack').replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '_') + '.pdf';
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
            }).catch(function (err) { showStatus(errText(err, 'Could not download the PDF.'), true); });
        });
        $('gdWithdraw').addEventListener('click', function () {
            var p = gs.frozenPack && gs.frozenPack.pack; if (!p) return;
            var reason = window.prompt('Why are you withdrawing this group pack? (the owners see it)');
            if (!reason) return;
            api('/api/insights/groups/' + state.groupId + '/packs/' + p.id + '/withdraw', { method: 'POST', body: { reason: reason } })
                .then(function () { openGroupPack(p.id); }).catch(function (err) { showStatus(errText(err, 'Could not withdraw.'), true); });
        });
        $('gdCommentPost').addEventListener('click', function () {
            var p = gs.frozenPack && gs.frozenPack.pack; var text = $('gdCommentText').value.trim();
            if (!p || !text) return;
            api('/api/insights/groups/' + state.groupId + '/packs/' + p.id + '/comments', { method: 'POST', body: { body: text, section: 'finance' } })
                .then(function () { $('gdCommentText').value = ''; openGroupPack(p.id); }).catch(function (err) { showStatus(errText(err, 'Could not post the comment.'), true); });
        });
    }

    // ── Forecast + commentary (Phase 5) ──────────────────────────────────────
    // Every figure is built on the server from Ledger Leo; the people's own
    // lines and settings are saved there too — nothing is kept in the browser.
    var fc = { scenario: 'base', data: null, editingLineId: null, detail: false };
    var FC_PATTERN = { weekly: 'every week', monthly: 'every month', bimonthly: 'every 2nd month' };

    function fcScopeUrl() {
        var v = $('fcScope').value;
        return v && v.indexOf('g:') === 0 ? '/api/insights/groups/' + v.slice(2) + '/forecast' : '/api/insights/forecast';
    }
    function shortDate(s) {
        var p = s.split('-');
        return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });
    }
    function fcCard(o) {
        return '<div class="kpi" style="--kpi-color:' + (o.cls === 'bad' ? '#f87171' : '#38bdf8') + '"><div class="kpi-top"><span class="kpi-label">' + esc(o.label) + '</span></div>' +
            '<div class="kpi-value' + (o.cls ? ' ' + o.cls : '') + '">' + esc(o.value) + '</div><div class="kpi-change">' + esc(o.sub || '') + '</div></div>';
    }
    function fcCell(v, cls) { return '<td class="num' + (cls ? ' ' + cls : '') + '">' + (v ? money.format(v) : '—') + '</td>'; }

    /** 13-week table: weeks as columns (live tab) — detail adds one row per account / own line. */
    function fc13Html(c, detail) {
        var head = '<thead><tr><th></th>' + c.weeks.map(function (w) { return '<th class="num">w/c ' + esc(shortDate(w.start)) + '</th>'; }).join('') + '<th class="num">13 weeks</th></tr></thead>';
        var tot = function (fn) { return c.weeks.reduce(function (t, w) { return t + fn(w); }, 0); };
        var row = function (label, fn, cls, noTotal) {
            return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + label + '</td>' + c.weeks.map(function (w) { return fcCell(fn(w)); }).join('') + (noTotal ? '<td></td>' : fcCell(tot(fn))) + '</tr>';
        };
        var detailRows = function (rows, sign) {
            if (!detail) return '';
            return rows.map(function (r) {
                var name = (r.companyName ? r.companyName + ': ' : '') + (r.code ? r.code + ' ' : '') + (r.name || r.label) + (r.pattern ? ' <span class="muted small">(' + esc(FC_PATTERN[r.pattern] || r.pattern) + ')</span>' : '');
                return '<tr class="sub"><td>&nbsp;&nbsp;' + (r.pattern ? name : esc(name)) + '</td>' + r.amounts.map(function (v) { return fcCell(v * sign); }).join('') +
                    fcCell(r.amounts.reduce(function (t, v) { return t + v; }, 0) * sign) + '</tr>';
            }).join('');
        };
        var manualIn = c.rows.manual.filter(function (r) { return r.amounts.some(function (v) { return v > 0; }); });
        var manualOut = c.rows.manual.filter(function (r) { return r.amounts.some(function (v) { return v < 0; }); });
        var body = [
            row('<strong>Cash at the start</strong>', function (w) { return w.opening; }, 'total', true),
            row('Customers — open invoices', function (w) { return w.receipts.customers; }),
            row('Other money in', function (w) { return w.receipts.other; }),
            detailRows(c.rows.otherReceipts, 1),
            row('Your own lines — in', function (w) { return w.receipts.manual; }),
            detailRows(manualIn.map(function (r) { return { label: r.label, companyName: r.companyName, amounts: r.amounts.map(function (v) { return Math.max(0, v); }) }; }), 1),
            row('Suppliers — open invoices', function (w) { return -w.payments.suppliers; }),
            row('Other money out', function (w) { return -w.payments.other; }),
            detailRows(c.rows.otherPayments, 1),
            row('Your own lines — out', function (w) { return -w.payments.manual; }),
            detailRows(manualOut.map(function (r) { return { label: r.label, companyName: r.companyName, amounts: r.amounts.map(function (v) { return Math.min(0, v); }) }; }), 1),
            row('Net movement', function (w) { return w.net; }, 'total'),
        ].join('');
        var closing = '<tr class="total"><td><strong>Cash at the end</strong></td>' + c.weeks.map(function (w) {
            var bad = w.closing < 0 || (c.minCash != null && w.closing < c.minCash);
            return '<td class="num' + (bad ? ' bad' : '') + '"><strong>' + money.format(w.closing) + '</strong></td>';
        }).join('') + '<td></td></tr>';
        return head + '<tbody>' + body + closing + '</tbody>';
    }

    /** 13-week summary with weeks as rows (frozen packs). */
    function fc13CompactHtml(c) {
        return '<thead><tr><th>Week</th><th class="num">Money in</th><th class="num">Money out</th><th class="num">Cash at the end</th></tr></thead><tbody>' +
            '<tr class="total"><td>Cash in the bank now</td><td></td><td></td><td class="num">' + money.format(c.openingCash) + '</td></tr>' +
            c.weeks.map(function (w) {
                var bad = w.closing < 0 || (c.minCash != null && w.closing < c.minCash);
                return '<tr><td>w/c ' + esc(niceDate(w.start)) + '</td>' + fcCell(w.totalIn) + fcCell(w.totalOut) + '<td class="num' + (bad ? ' bad' : '') + '">' + money.format(w.closing) + '</td></tr>';
            }).join('') + '</tbody>';
    }

    /** 12-month 3-way table, months as columns. */
    function fc3Html(t) {
        var head = '<thead><tr><th></th>' + t.months.map(function (m) { return '<th class="num">' + esc(m.label) + '</th>'; }).join('') + '</tr></thead>';
        var row = function (label, fn, cls) {
            return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + label + '</td>' + t.months.map(function (m) { var v = fn(m); return '<td class="num' + (v < 0 && cls === 'total' ? ' bad' : '') + '">' + money.format(v) + '</td>'; }).join('') + '</tr>';
        };
        var sec = function (label) { return '<tr class="sec"><td colspan="' + (t.months.length + 1) + '">' + label + '</td></tr>'; };
        return head + '<tbody>' +
            sec('Profit &amp; loss') +
            row('Revenue', function (m) { return m.pl.operatingIncome; }) +
            row('Gross profit', function (m) { return m.pl.grossProfit; }) +
            row('Operating expenses', function (m) { return -m.pl.operatingExpenses; }) +
            row('Depreciation', function (m) { return -m.pl.depreciation; }) +
            row('Net profit', function (m) { return m.pl.netProfit; }, 'total') +
            sec('Cash flow') +
            row('From operations', function (m) { return m.cashFlow.operating; }) +
            row('Assets bought / sold', function (m) { return m.cashFlow.investing; }) +
            row('Loans, capital, drawings', function (m) { return m.cashFlow.financing; }) +
            row('Cash at the end', function (m) { return m.cashFlow.closingCash; }, 'total') +
            sec('Balance sheet (month end)') +
            row('Debtors', function (m) { return m.bs.debtors; }) +
            row('Creditors', function (m) { return m.bs.creditors; }) +
            row('Total assets', function (m) { return m.totals.assets; }) +
            row('Total liabilities', function (m) { return m.totals.liabilities; }) +
            row('Equity', function (m) { return m.totals.equity; }, 'total') +
            '<tr class="sub"><td>Based on</td>' + t.months.map(function (m) { return '<td class="num muted small">' + esc(m.basisLabel) + '</td>'; }).join('') + '</tr>' +
            '</tbody>';
    }

    function fcCards(c) {
        var lowBad = c.lowest.closing < 0 || (c.minCash != null && c.lowest.closing < c.minCash);
        return [
            fcCard({ label: 'Cash in the bank now', value: money.format(c.openingCash), sub: 'Ledger Leo, posted bank lines' }),
            fcCard({ label: 'Lowest point', value: money.format(c.lowest.closing), sub: 'week of ' + niceDate(c.lowest.start), cls: lowBad ? 'bad' : '' }),
            fcCard({ label: 'Cash in 13 weeks', value: money.format(c.totals.closing), sub: money.format(c.totals.in) + ' in · ' + money.format(c.totals.out) + ' out' }),
            fcCard({ label: 'Minimum to keep', value: c.minCash == null ? '—' : money.format(c.minCash),
                sub: c.minCash == null ? 'not set' : (c.belowMin.length ? 'below in ' + c.belowMin.length + ' of 13 weeks' : 'never below') }),
        ].join('');
    }

    function showForecast() {
        hideOverviewSections();
        $('forecastSection').hidden = false;
        // scope list: this company + saved groups the user can see (Phase 4 list)
        var sel = $('fcScope'), cur = sel.value;
        sel.innerHTML = '<option value="company">This company</option>' + (gs.groups || []).filter(function (g) { return g.is_active !== false; })
            .map(function (g) { return '<option value="g:' + g.id + '">Group: ' + esc(g.name) + '</option>'; }).join('');
        if (Array.prototype.some.call(sel.options, function (o) { return o.value === cur; })) sel.value = cur;
        loadForecast();
    }

    function loadForecast() {
        if (state.view !== 'forecast') return;
        showStatus('Building the forecast…');
        var ticket = ++state.loading;
        api(fcScopeUrl() + '?scenario=' + encodeURIComponent(fc.scenario)).then(function (r) {
            if (ticket !== state.loading || state.view !== 'forecast') return;
            showStatus('');
            renderForecast(r);
            loadForecastChanges();
        }).catch(function (err) { if (ticket === state.loading) showStatus(errText(err, 'Could not build the forecast.'), true); });
    }

    function renderForecast(r) {
        fc.data = r;
        ['Base', 'Best', 'Worst'].forEach(function (n) { $('fcScen' + n).classList.toggle('active', fc.scenario === n.toLowerCase()); });
        var c = r.cash13;
        var p = c && c.scenario && c.scenario.params;
        $('fcScenText').textContent = fc.scenario === 'base' || !p ? 'Figures as they are in Ledger Leo.'
            : 'Other money in ' + p.receiptsPct + '%, other money out ' + p.paymentsPct + '%, customer invoices collected ' + p.collectionPct + '%' + (p.delayWeeks ? ', ' + p.delayWeeks + ' week(s) later' : '') + '.';
        if (!c || !c.available) {
            $('fcCards').innerHTML = '';
            $('fcWeeks').innerHTML = '<tbody><tr><td class="muted">' + (c && c.reason === 'no_data' ? 'There are no posted Ledger Leo entries yet, so there is nothing to forecast from.' : 'No forecast available.') + '</td></tr></tbody>';
            $('fcNotes').innerHTML = ''; $('fcIrregular').textContent = ''; $('fcThreeWay').hidden = true;
            if (charts.fcChart) { charts.fcChart.destroy(); delete charts.fcChart; }
        } else {
            $('fcSource').textContent = c.source + (c.lookback ? ' (' + niceDate(c.lookback.from) + ' – ' + niceDate(c.lookback.to) + ')' : '');
            $('fcCards').innerHTML = fcCards(c);
            $('fcWeeks').innerHTML = fc13Html(c, fc.detail);
            var notes = (c.notes || []).slice();
            if (c.afterForecast.customers || c.afterForecast.suppliers) notes.push('Due after the 13 weeks (not in the table): ' + money.format(c.afterForecast.customers) + ' from customers, ' + money.format(c.afterForecast.suppliers) + ' to suppliers.');
            $('fcNotes').innerHTML = notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
            $('fcIrregular').textContent = c.irregular && c.irregular.length
                ? 'Seen only once or twice in the last 6 months, so not repeated: ' + c.irregular.map(function (x) { return (x.companyName ? x.companyName + ': ' : '') + x.name + ' (' + money.format(x.total) + ')'; }).join(', ') + '. Add a line below if one of these will happen again.'
                : '';
            $('fcChartNote').textContent = c.minCash != null ? 'red line = your minimum' : '';
            var ds = [{ label: 'Cash at the end of the week', data: c.weeks.map(function (w) { return w.closing; }), borderColor: '#38bdf8', backgroundColor: 'rgba(56,189,248,0.15)', fill: true, tension: 0.25 }];
            if (c.minCash != null) ds.push({ label: 'Minimum', data: c.weeks.map(function () { return c.minCash; }), borderColor: '#f87171', borderDash: [6, 4], pointRadius: 0, fill: false });
            drawChart('fcChart', { type: 'line', data: { labels: c.weeks.map(function (w) { return shortDate(w.start); }), datasets: ds }, options: { scales: { y: moneyAxis() } } });
        }
        var t = r.threeWay;
        $('fcThreeWay').hidden = !(t && t.available);
        if (t && t.available) {
            $('fc3Source').textContent = t.source;
            $('fc3Cards').innerHTML = [
                fcCard({ label: 'Revenue — 12 months', value: money.format(t.year.revenue) }),
                fcCard({ label: 'Net profit — 12 months', value: money.format(t.year.netProfit), cls: t.year.netProfit < 0 ? 'bad' : '' }),
                fcCard({ label: 'Cash after 12 months', value: money.format(t.year.closingCash), sub: t.lowestCash ? 'lowest ' + money.format(t.lowestCash.closingCash) + ' (' + t.lowestCash.label + ')' : '' }),
                fcCard({ label: 'Debtor / creditor days', value: (t.ratios.debtorDays == null ? '—' : t.ratios.debtorDays) + ' / ' + (t.ratios.creditorDays == null ? '—' : t.ratios.creditorDays), sub: 'from today’s Leo balances' }),
            ].join('');
            $('fc3Table').innerHTML = fc3Html(t);
            $('fc3Notes').innerHTML = (t.notes || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
        }
        renderForecastLines(r);
        renderForecastSettings(r);
    }

    function fcWhen(l) {
        if (l.recurrence === 'once') return niceDate(l.start_date);
        return (l.recurrence === 'weekly' ? 'Weekly' : 'Monthly') + ' from ' + niceDate(l.start_date) + (l.end_date ? ' to ' + niceDate(l.end_date) : '');
    }

    function renderForecastLines(r) {
        var kinds = {};
        (r.meta.kinds || []).forEach(function (k) { kinds[k.key] = k; });
        var can = !!r.canManage;
        $('fcLines').innerHTML = (r.lines || []).length ? r.lines.map(function (l) {
            var k = kinds[l.kind] || { label: l.kind, direction: 'in' };
            return '<tr data-id="' + l.id + '"><td>' + esc(l.label) + '</td><td>' + esc(k.label) + '</td>' +
                '<td class="num ' + (k.direction === 'in' ? 'good' : 'bad') + '">' + (k.direction === 'in' ? '+' : '−') + money.format(l.amount) + '</td>' +
                '<td>' + esc(fcWhen(l)) + '</td><td>' + esc(l.scenarios.join(', ')) + '</td>' +
                '<td>' + (can ? '<button class="btn btn-sm" data-act="edit">Edit</button> <button class="btn btn-sm btn-danger" data-act="remove">Remove</button>' : '') + '</td></tr>';
        }).join('') : '<tr><td colspan="6" class="muted">No own lines yet.' + (can ? ' Add a loan, a purchase, a new contract or drawings below.' : '') + '</td></tr>';
        $('fcLineForm').hidden = !can;
        if (can && !$('flKind').options.length) {
            $('flKind').innerHTML = r.meta.kinds.map(function (k) { return '<option value="' + esc(k.key) + '">' + esc(k.label) + (k.direction === 'in' ? ' (money in)' : ' (money out)') + '</option>'; }).join('');
        }
        if (!fc.editingLineId) resetLineForm();
    }

    function resetLineForm() {
        fc.editingLineId = null;
        $('flLabel').value = ''; $('flAmount').value = ''; $('flStart').value = ymd(new Date()); $('flEnd').value = '';
        $('flRecurrence').value = 'once'; $('flEnd').disabled = true;
        ['Base', 'Best', 'Worst'].forEach(function (n) { $('flScen' + n).checked = true; });
        $('flSave').textContent = 'Add line'; $('flCancel').hidden = true; $('flError').hidden = true;
    }

    function editLine(id) {
        var l = (fc.data.lines || []).find(function (x) { return x.id === id; });
        if (!l) return;
        fc.editingLineId = id;
        $('flLabel').value = l.label; $('flKind').value = l.kind; $('flAmount').value = l.amount;
        $('flStart').value = l.start_date; $('flRecurrence').value = l.recurrence; $('flEnd').value = l.end_date || ''; $('flEnd').disabled = l.recurrence === 'once';
        ['base', 'best', 'worst'].forEach(function (s) { $('flScen' + s.charAt(0).toUpperCase() + s.slice(1)).checked = l.scenarios.indexOf(s) >= 0; });
        $('flSave').textContent = 'Save line'; $('flCancel').hidden = false; $('flError').hidden = true;
        $('flLabel').focus();
    }

    function saveLine() {
        var scen = ['base', 'best', 'worst'].filter(function (s) { return $('flScen' + s.charAt(0).toUpperCase() + s.slice(1)).checked; });
        var body = { label: $('flLabel').value, kind: $('flKind').value, amount: Number($('flAmount').value), start_date: $('flStart').value,
            recurrence: $('flRecurrence').value, end_date: $('flEnd').disabled ? null : ($('flEnd').value || null), scenarios: scen };
        if (!scen.length) { $('flError').textContent = 'Choose at least one scenario.'; $('flError').hidden = false; return; }
        var id = fc.editingLineId;
        $('flSave').disabled = true;
        api(fcScopeUrl() + '/lines' + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body: body }).then(function () {
            $('flSave').disabled = false; fc.editingLineId = null; loadForecast();
        }).catch(function (err) { $('flSave').disabled = false; $('flError').textContent = errText(err, 'Could not save the line.'); $('flError').hidden = false; });
    }

    function removeLine(id) {
        var l = (fc.data.lines || []).find(function (x) { return x.id === id; });
        if (!l || !window.confirm('Remove "' + l.label + '" from the forecast? (It stays in the change log.)')) return;
        api(fcScopeUrl() + '/lines/' + id, { method: 'DELETE' }).then(function () { if (fc.editingLineId === id) fc.editingLineId = null; loadForecast(); })
            .catch(function (err) { showStatus(errText(err, 'Could not remove the line.'), true); });
    }

    var FS_KEYS = ['receiptsPct', 'paymentsPct', 'collectionPct', 'delayWeeks'];
    function renderForecastSettings(r) {
        var can = !!r.canManage, s = r.settings || {};
        $('fcSettingsPanel').hidden = !can;
        if (!can) return;
        // Phase 7: a group has the minimum + Monday e-mail too (default recipients: the parent's people)
        $('fcCompanySettings').hidden = false;
        $('fsPreview').hidden = false; $('fsPreviewText').textContent = '';
        $('fsMinCash').value = s.min_cash == null ? '' : s.min_cash;
        $('fsAlertsOn').checked = !!s.alerts_enabled;
        $('fsRecipients').value = (s.alert_recipients || []).join(', ');
        $('fsBasis').innerHTML = (r.meta.bases || []).map(function (b) { return '<option value="' + esc(b.key) + '"' + (b.key === s.basis ? ' selected' : '') + '>' + esc(b.label) + '</option>'; }).join('');
        var def = r.meta.defaults || {};
        $('fsScenarios').innerHTML = ['base', 'best', 'worst'].map(function (name) {
            var v = Object.assign({}, def[name] || {}, (s.scenarios || {})[name] || {});
            var label = { base: 'Base', best: 'Best case', worst: 'Worst case' }[name];
            return '<tr data-scen="' + name + '"><td>' + label + '</td>' + FS_KEYS.map(function (k) {
                var max = k === 'delayWeeks' ? 12 : (k === 'collectionPct' ? 100 : 200);
                return '<td class="num"><input type="number" data-k="' + k + '" min="0" max="' + max + '" step="' + (k === 'delayWeeks' ? 1 : 0.1) + '" value="' + esc(v[k]) + '"' + (name === 'base' ? ' disabled' : '') + '></td>';
            }).join('') + '</tr>';
        }).join('');
        $('fsError').hidden = true;
    }

    function saveForecastSettings() {
        var body = { scenarios: {} };
        Array.prototype.forEach.call(document.querySelectorAll('#fsScenarios tr[data-scen]'), function (tr) {
            var name = tr.getAttribute('data-scen');
            if (name === 'base') return;
            body.scenarios[name] = {};
            Array.prototype.forEach.call(tr.querySelectorAll('input[data-k]'), function (inp) { body.scenarios[name][inp.getAttribute('data-k')] = Number(inp.value); });
        });
        body.basis = $('fsBasis').value;
        body.min_cash = $('fsMinCash').value === '' ? null : Number($('fsMinCash').value);
        body.alerts_enabled = $('fsAlertsOn').checked;
        body.alert_recipients = $('fsRecipients').value;
        $('fsSave').disabled = true;
        api(fcScopeUrl() + '/settings', { method: 'PUT', body: body }).then(function () {
            $('fsSave').disabled = false; showStatus('Forecast settings saved.'); loadForecast();
        }).catch(function (err) { $('fsSave').disabled = false; $('fsError').textContent = errText(err, 'Could not save the settings.'); $('fsError').hidden = false; });
    }

    function loadForecastChanges() {
        api(fcScopeUrl() + '/changes').then(function (r) {
            $('fcChanges').innerHTML = (r.changes || []).length ? r.changes.map(function (c) {
                return '<tr><td>' + esc(niceDateTime(c.created_at)) + '</td><td>' + esc(c.user_name) + '</td><td>' + esc(c.detail || c.event) + '</td></tr>';
            }).join('') : '<tr><td colspan="3" class="muted">No changes yet.</td></tr>';
        }).catch(function () { $('fcChanges').innerHTML = ''; });
    }

    function wireForecast() {
        $('viewForecast').addEventListener('click', function () { setView('forecast'); });
        $('fcScope').addEventListener('change', function () { fc.editingLineId = null; loadForecast(); });
        ['Base', 'Best', 'Worst'].forEach(function (n) {
            $('fcScen' + n).addEventListener('click', function () { fc.scenario = n.toLowerCase(); loadForecast(); });
        });
        $('fcDetail').addEventListener('change', function (e) {
            fc.detail = e.target.checked;
            if (fc.data && fc.data.cash13 && fc.data.cash13.available) $('fcWeeks').innerHTML = fc13Html(fc.data.cash13, fc.detail);
        });
        $('flRecurrence').addEventListener('change', function (e) { $('flEnd').disabled = e.target.value === 'once'; if ($('flEnd').disabled) $('flEnd').value = ''; });
        $('flSave').addEventListener('click', saveLine);
        $('flCancel').addEventListener('click', resetLineForm);
        $('fcLines').addEventListener('click', function (e) {
            var b = e.target.closest('button[data-act]');
            if (!b) return;
            var id = Number(b.closest('tr').getAttribute('data-id'));
            if (b.getAttribute('data-act') === 'edit') editLine(id); else removeLine(id);
        });
        $('fsSave').addEventListener('click', saveForecastSettings);
        $('fsPreview').addEventListener('click', function () {
            $('fsPreviewText').textContent = 'Checking…';
            api(fcScopeUrl() + '/alerts/preview', { method: 'POST' }).then(function (r) {
                $('fsPreviewText').textContent = r.status === 'no_minimum' ? 'Set and save a minimum first.'
                    : r.status === 'no_data' ? 'No Ledger Leo figures to forecast from.'
                    : r.firstLowWeek ? 'Would e-mail ' + (r.recipients.length ? r.recipients.join(', ') : 'nobody (no recipients)') + ': below the minimum from the week of ' + niceDate(r.firstLowWeek) + '.'
                    : 'Nothing to send: the forecast stays above the minimum for 13 weeks.';
            }).catch(function (err) { $('fsPreviewText').textContent = errText(err, 'Could not check.'); });
        });
    }

    /** Dashboard + frozen packs: the "What changed" panel. */
    function renderCommentary(cm, prefix) {
        var p = prefix || 'commentary';
        var on = !!(cm && cm.available);
        $(p + 'Panel').hidden = !on;
        if (!on) return;
        var facts = cm.facts || [];
        $(p + 'Facts').innerHTML = facts.map(function (f) { return '<li>' + esc(f.text) + '</li>'; }).join('');
        if (cm.rewrite && cm.rewrite.text) {
            $(p + 'Text').hidden = false;
            $(p + 'Text').textContent = cm.rewrite.text;
            $(p + 'Facts').hidden = true;
            $(p + 'Toggle').hidden = false;
            $(p + 'Toggle').textContent = 'Show the facts';
            $(p + 'Source').textContent = cm.rewrite.by;
        } else {
            $(p + 'Text').hidden = true;
            $(p + 'Facts').hidden = false;
            $(p + 'Toggle').hidden = true;
            $(p + 'Source').textContent = cm.source + (cm.rewriteStatus === 'queued' ? ' · a smoother version is being written by Sean (local AI)' : '');
        }
    }

    /** Frozen packs: the forecast as at publishing (company and group packs). */
    function renderFrozenForecast(fcSnap, targetId) {
        var el = $(targetId);
        if (!fcSnap || !fcSnap.available) { el.innerHTML = ''; return false; }
        var html = '';
        var c = fcSnap.cash13;
        if (c && c.available) {
            html += '<div class="panel"><div class="panel-head"><h3>13-week cash forecast</h3><span class="muted small">from ' + esc(niceDate(c.asOf)) + ' · ' + esc((c.scenario && c.scenario.label) || 'Base') +
                ' · lowest ' + esc(money.format(c.lowest.closing)) + ' (week of ' + esc(niceDate(c.lowest.start)) + ')</span></div>' +
                '<div class="table-wrap"><table class="data">' + fc13CompactHtml(c) + '</table></div>' +
                ((c.notes || []).length ? '<ul class="cg-warnings fc-notes">' + c.notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' : '') + '</div>';
        }
        var t = fcSnap.threeWay;
        if (t && t.available) {
            html += '<div class="panel"><div class="panel-head"><h3>12-month forecast</h3><span class="muted small">' + esc((t.scenario && t.scenario.label) || 'Base') + ' · net profit ' + esc(money.format(t.year.netProfit)) + ' · cash after 12 months ' + esc(money.format(t.year.closingCash)) + '</span></div>' +
                '<div class="table-wrap"><table class="data fc-table">' + fc3Html(t) + '</table></div></div>';
        }
        el.innerHTML = html;
        return !!html;
    }

    // ── Getting started (Phase 6) ────────────────────────────────────────────
    // Worked out on the server from what exists — nothing is ticked or stored here.
    var gsOpen = true;
    function loadGettingStarted() {
        if (!perms.setup || state.view !== 'company') { $('gsPanel').hidden = true; return; }
        api('/api/insights/getting-started').then(function (r) {
            if (state.view !== 'company') return;
            $('gsPanel').hidden = !!r.complete;
            if (r.complete) return;
            $('gsCount').textContent = r.done + ' of ' + r.total + ' done';
            $('gsBarFill').style.width = Math.round(r.done / r.total * 100) + '%';
            $('gsList').innerHTML = r.items.map(function (i) {
                var btn = i.done ? '' : (i.action.kind === 'view'
                    ? '<button class="btn btn-sm" data-view="' + esc(i.action.target) + '">' + esc(i.action.label) + '</button>'
                    : '<a class="btn btn-sm" href="' + esc(i.action.target) + '" target="_blank" rel="noopener">' + esc(i.action.label) + '</a>');
                return '<li class="' + (i.done ? 'done' : '') + '"><span class="gs-mark" aria-hidden="true">' + (i.done ? '\u2714' : '\u25CB') + '</span>' +
                    '<div><div class="gs-item-title">' + esc(i.title) + (i.done ? ' <span class="sr-only">(done)</span>' : '') + '</div><div class="gs-item-detail">' + esc(i.detail) + '</div></div>' + btn + '</li>';
            }).join('');
            setGsOpen(gsOpen);
        }).catch(function () { $('gsPanel').hidden = true; });
    }
    function setGsOpen(open) {
        gsOpen = open;
        $('gsList').hidden = !open;
        $('gsToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
        $('gsToggleText').textContent = open ? 'Hide' : 'Show';
    }
    function wireGettingStarted() {
        $('gsToggle').addEventListener('click', function () { setGsOpen(!gsOpen); });
        $('gsList').addEventListener('click', function (e) {
            var b = e.target.closest('button[data-view]');
            if (b) setView(b.getAttribute('data-view'));
        });
    }

    // ── Wolfie, the Insights help assistant (Phase 6) ───────────────────────
    // Shared SEVCO help widget (/dashboard/js/app-help-chat.js, like Lenny in Leo).
    // It stays hidden until a super user has approved at least one Insights article.
    function loadWolfie() {
        if (document.getElementById('app-help-chat-script')) return;
        window.APP_HELP_CHAT = {
            app: 'insights',
            actions: {
                'begroting/skep':         { url: '/insights/?do=budget', AF: "➕ Maak nou 'n begroting", EN: '➕ Create a budget now' },
                'pakke/bou-en-publiseer': { url: '/insights/?do=pack', AF: "➕ Bou nou 'n report pack", EN: '➕ Build a report pack now' },
                'groep/skep':             { url: '/insights/?do=group', AF: "➕ Maak nou 'n groep", EN: '➕ Create a group now' }
            },
            tokenKey: TOKEN_KEY,
            emoji: '\uD83D\uDC3A',
            accent: '#38bdf8',
            accentSoft: 'rgba(56,189,248,.5)',
            bottom: 20,
            text: {
                AF: { title: 'WOLFIE — Insights se assistent', aria: 'Wolfie, jou Insights-assistent',
                      explaining: 'Wolfie dink hoe om dit eenvoudiger te verduidelik…', disclaimer: 'Hulp met hoe Insights werk — nie finansiële, belasting- of rekeningkundige advies nie.',
                      thinking: 'Wolfie skryf ook \'n kort antwoord…', offline: 'Wolfie se AI-helper is tans af — hier is die hulpartikel wat die beste pas.',
                      hint: 'Hallo! Ek is Wolfie, jou Insights-assistent — die leier van die pak.\nVra my hoe om iets in Insights te doen, bv. "Hoe publiseer ek \'n report pack?"',
                      advice: 'Dit klink na \'n finansiële adviesvraag. Ek help met hoe Insights werk — waar om te klik en wat die syfers beteken.\nVir advies oor jou besigheid, vra jou rekenmeester.' },
                EN: { title: "WOLFIE — Insights' assistant", aria: 'Wolfie, your Insights assistant',
                      explaining: 'Wolfie is working out a simpler way to explain it…', disclaimer: 'Help with how Insights works — not financial, tax or accounting advice.',
                      thinking: 'Wolfie is also writing a short answer…', offline: "Wolfie's AI helper is offline right now — here is the help article that fits best.",
                      hint: 'Hi! I\'m Wolfie, your Insights assistant — leader of the pack.\nAsk me how to do something in Insights, e.g. "How do I publish a report pack?"\nJy kan ook in Afrikaans vra.',
                      advice: 'That sounds like a financial advice question. I help with how Insights works — where to click and what the figures mean.\nFor advice about your business, ask your accountant.' }
            }
        };
        var script = document.createElement('script');
        script.id = 'app-help-chat-script';
        script.src = '/dashboard/js/app-help-chat.js?v=20261207b';
        document.head.appendChild(script);
    }

    // ── Groups, Phase 7: targets, budget, commentary ─────────────────────────
    // All figures and settings live on the server; nothing is kept in the browser.
    var cgt = { config: null };

    function cgRatioHtml(i) {
        var st = i.status || 'none';
        var meta = i.target == null ? '<span>No target</span>'
            : '<span>Target ' + esc(fmtKpi(i.target, i.unit)) + (i.warning != null ? ' · warn ' + esc(fmtKpi(i.warning, i.unit)) : '') + '</span>';
        return '<div class="ratio s-' + esc(st) + '"><div class="r-top"><span class="r-label">' + esc(i.label) + '</span><span class="info" tabindex="0" data-tip="' + esc(i.how) + '">i</span></div>' +
            '<div class="r-value">' + esc(fmtKpi(i.value, i.unit)) + '</div><div class="r-meta">' + meta +
            (st === 'green' || st === 'amber' || st === 'red' ? '<span class="pill s-' + esc(st) + '">' + esc(KPI_STATUS[st] || '') + '</span>' : '') + '</div></div>';
    }

    function cgBudgetHtml(b) {
        if (!b) return '';
        var row = function (label, v) {
            var cls = v.favourable == null ? '' : (v.favourable ? 'good' : 'bad');
            return '<tr><td>' + label + '</td><td class="num">' + money.format(v.budget) + '</td><td class="num">' + money.format(v.actual) + '</td>' +
                '<td class="num ' + cls + '">' + money.format(v.variance) + (v.variancePct != null ? ' (' + (v.variancePct > 0 ? '+' : '') + v.variancePct.toFixed(1) + '%)' : '') + '</td></tr>';
        };
        return '<thead><tr><th></th><th class="num">Budget</th><th class="num">Actual</th><th class="num">Actual vs budget</th></tr></thead><tbody>' +
            row('Revenue', b.revenue) + row('Gross profit', b.grossProfit) + row('Operating expenses', b.operatingExpenses) + row('Net profit', b.netProfit) + '</tbody>';
    }

    function renderCgPhase7(c) {
        renderCommentary(c.commentary, 'cgCommentary');
        $('cgBudgetPanel').hidden = !c.budget;
        if (c.budget) {
            $('cgBudget').innerHTML = cgBudgetHtml(c.budget);
            $('cgBudgetNote').textContent = c.budget.basis + (c.budget.missing && c.budget.missing.length ? ' No budget yet for: ' + c.budget.missing.join(', ') + ' (left out).' : '') +
                (c.budget.coverage < 1 ? ' A budget covers ' + Math.round(c.budget.coverage * 100) + '% of this period.' : '');
        }
        var meta = c.ratiosMeta;
        var counts = { green: 0, amber: 0, red: 0 };
        (c.ratios || []).forEach(function (r) { if (counts[r.status] != null) counts[r.status]++; });
        $('cgRatiosSummary').textContent = meta && meta.targets
            ? 'Group targets for ' + meta.fyLabel + ': ' + counts.green + ' on target · ' + counts.amber + ' warning · ' + counts.red + ' off target.'
            : 'No group targets yet' + (meta ? ' for ' + meta.fyLabel : '') + (currentGroup() && currentGroup().canManage ? ' — set them with Targets.' : '.');
    }

    function showCgTargets(fyStart) {
        var g = currentGroup();
        if (!g) return;
        $('cgTargetsPanel').hidden = false;
        $('cgTgRows').innerHTML = '<tr><td colspan="5" class="muted">Loading…</td></tr>';
        $('cgTgError').hidden = true; $('cgTgPreviewText').textContent = '';
        api('/api/insights/groups/' + g.id + '/kpis/config' + (fyStart ? '?fyStart=' + encodeURIComponent(fyStart) : '')).then(function (r) {
            cgt.config = r;
            var cur = Number(r.fyStart.slice(0, 4)), sm = r.fyStartMonth, opts = [], nowY = new Date().getFullYear();
            for (var y = Math.min(cur, nowY) - 2; y <= Math.max(cur, nowY) + 1; y++) {
                var v = y + '-' + String(sm).padStart(2, '0') + '-01';
                opts.push('<option value="' + v + '"' + (v === r.fyStart ? ' selected' : '') + '>' + fyLabelFor(y, sm) + '</option>');
            }
            $('cgTgYear').innerHTML = opts.join('');
            var ro = r.canManage ? '' : ' disabled';
            $('cgTgRows').innerHTML = r.kpis.map(function (k) {
                return '<tr data-key="' + esc(k.key) + '"' + (k.enabled ? '' : ' class="off"') + '><td><input type="checkbox" data-f="on"' + (k.enabled ? ' checked' : '') + ro + '></td>' +
                    '<td>' + esc(k.label) + ' <span class="info" tabindex="0" data-tip="' + esc(k.how) + '">i</span></td><td>' + (k.direction === 'higher' ? 'Higher' : 'Lower') + '</td>' +
                    '<td class="num"><input type="number" step="any" data-f="target" value="' + (k.target == null ? '' : esc(k.target)) + '"' + ro + '></td>' +
                    '<td class="num"><input type="number" step="any" data-f="warning" value="' + (k.warning == null ? '' : esc(k.warning)) + '"' + ro + '></td></tr>';
            }).join('');
            $('cgTgAlertsOn').checked = !!r.settings.alertsEnabled; $('cgTgAlertsOn').disabled = !r.canManage;
            $('cgTgDay').value = r.settings.alertDay; $('cgTgDay').disabled = !r.canManage;
            $('cgTgRecipients').value = (r.settings.alertRecipients || []).join(', '); $('cgTgRecipients').disabled = !r.canManage;
            $('cgTgSave').hidden = !r.canManage; $('cgTgPreview').hidden = !r.canManage;
        }).catch(function (err) { $('cgTgRows').innerHTML = ''; $('cgTgError').textContent = errText(err, 'Could not load the group targets.'); $('cgTgError').hidden = false; });
    }

    function saveCgTargets() {
        var g = currentGroup();
        if (!g || !cgt.config) return;
        var targets = [], enabled = {};
        Array.prototype.forEach.call(document.querySelectorAll('#cgTgRows tr[data-key]'), function (tr) {
            var key = tr.getAttribute('data-key');
            enabled[key] = tr.querySelector('input[data-f="on"]').checked;
            targets.push({ key: key, target: tr.querySelector('input[data-f="target"]').value.trim(), warning: tr.querySelector('input[data-f="warning"]').value.trim() });
        });
        var body = { fyStart: $('cgTgYear').value, targets: targets, enabled: enabled,
            alerts: { enabled: $('cgTgAlertsOn').checked, day: Number($('cgTgDay').value), recipients: $('cgTgRecipients').value.split(/[,;\s]+/).filter(Boolean) } };
        $('cgTgSave').disabled = true; $('cgTgError').hidden = true;
        api('/api/insights/groups/' + g.id + '/kpis/config', { method: 'PUT', body: body }).then(function () {
            $('cgTgSave').disabled = false; showStatus('Group targets saved.');
            $('cgTargetsPanel').hidden = true; load();
        }).catch(function (err) { $('cgTgSave').disabled = false; $('cgTgError').textContent = errText(err, 'Could not save the group targets.'); $('cgTgError').hidden = false; });
    }

    function wireCgPhase7() {
        $('cgShowTargets').addEventListener('click', function () { showCgTargets(); });
        $('cgTgClose').addEventListener('click', function () { $('cgTargetsPanel').hidden = true; });
        $('cgTgYear').addEventListener('change', function (e) { showCgTargets(e.target.value); });
        $('cgTgSave').addEventListener('click', saveCgTargets);
        $('cgTgPreview').addEventListener('click', function () {
            var g = currentGroup(); if (!g) return;
            $('cgTgPreviewText').textContent = 'Checking…';
            api('/api/insights/groups/' + g.id + '/kpis/alerts/preview', { method: 'POST' }).then(function (r) {
                $('cgTgPreviewText').textContent = r.red && r.red.length
                    ? 'Would e-mail ' + (r.recipients.length ? r.recipients.join(', ') : 'nobody (no recipients)') + ': off target in ' + monthLabel(r.month) + ': ' + r.red.join(', ') + '.'
                    : 'Nothing to send for ' + monthLabel(r.month) + ': no group ratio was off target.';
            }).catch(function (err) { $('cgTgPreviewText').textContent = errText(err, 'Could not check.'); });
        });
        $('cgCommentaryToggle').addEventListener('click', function () {
            var show = $('cgCommentaryFacts').hidden;
            $('cgCommentaryFacts').hidden = !show;
            $('cgCommentaryToggle').textContent = show ? 'Hide the facts' : 'Show the facts';
        });
    }

    // ── Drill-down (Phase 8): figure → accounts → Leo journal lines ──────────
    // Live dashboard only (a frozen pack's figures may have changed since).
    // Everything is read from the server; nothing is kept in the browser.
    var DRILL_LINES = { 'Revenue': 'revenue', 'Gross profit': 'grossProfit', 'Net profit': 'netProfit',
        'Cash in bank': 'cash', 'Debtors (owed to you)': 'debtors', 'Creditors (you owe)': 'creditors' };
    var dr = { line: null, label: null, from: null, to: null, account: null, offset: 0, total: 0 };

    function markDrillable(live) {
        Array.prototype.forEach.call(document.querySelectorAll('#financeKpis .kpi'), function (el) {
            var labelEl = el.querySelector('.kpi-label');
            var line = live && labelEl ? DRILL_LINES[labelEl.textContent.trim()] : null;
            el.classList.toggle('drillable', !!line);
            if (line) {
                el.setAttribute('data-drill', line);
                el.setAttribute('role', 'button');
                el.setAttribute('tabindex', '0');
                el.setAttribute('aria-label', labelEl.textContent.trim() + ' — show what makes up this figure');
            } else {
                el.removeAttribute('data-drill'); el.removeAttribute('role'); el.removeAttribute('tabindex'); el.removeAttribute('aria-label');
            }
        });
    }

    function drillCrumbs() {
        var parts = ['<button class="linkish" data-crumb="accounts">' + esc(dr.label) + '</button>'];
        if (dr.account) parts.push('<span>' + esc((dr.account.code ? dr.account.code + ' ' : '') + dr.account.name) + '</span>');
        $('drillCrumbs').innerHTML = parts.join(' <span class="muted">›</span> ');
    }

    function openDrill(line) {
        dr.line = line; dr.account = null; dr.from = state.from; dr.to = state.to;
        dr.label = Object.keys(DRILL_LINES).find(function (k) { return DRILL_LINES[k] === line; }) || line;
        if (!$('drillDialog').open) $('drillDialog').showModal();
        loadDrillAccounts();
    }

    function loadDrillAccounts() {
        dr.account = null; drillCrumbs();
        $('drillMore').hidden = true;
        $('drillMeta').textContent = 'Loading…';
        $('drillTable').innerHTML = '';
        api('/api/insights/drill/accounts?' + new URLSearchParams({ line: dr.line, from: dr.from, to: dr.to }).toString()).then(function (r) {
            $('drillMeta').textContent = (r.balance ? 'Balance at ' + niceDate(r.period.to) : niceDate(r.period.from) + ' – ' + niceDate(r.period.to)) +
                ' · live from Ledger Leo · tap an account to see its transactions';
            $('drillTable').innerHTML = '<thead><tr><th>Account</th><th class="num">Amount</th></tr></thead><tbody>' +
                (r.accounts.length ? r.accounts.map(function (a) {
                    return '<tr class="drill-row" tabindex="0" data-acc="' + a.id + '" data-code="' + esc(a.code || '') + '" data-name="' + esc(a.name) + '"><td>' +
                        esc((a.code ? a.code + ' ' : '') + a.name) + '</td><td class="num">' + money2.format(a.amount) + '</td></tr>';
                }).join('') : '<tr><td colspan="2" class="muted">Nothing posted for this figure in the period.</td></tr>') +
                '</tbody><tfoot><tr class="total"><td>Total</td><td class="num">' + money2.format(r.total) + '</td></tr></tfoot>';
        }).catch(function (err) { $('drillMeta').textContent = errText(err, 'Could not load the accounts.'); });
    }

    function loadDrillLines(more) {
        if (!more) { dr.offset = 0; $('drillTable').innerHTML = ''; }
        $('drillMore').hidden = true;
        drillCrumbs();
        $('drillMeta').textContent = more ? $('drillMeta').textContent : 'Loading…';
        api('/api/insights/drill/lines?' + new URLSearchParams({ accountId: dr.account.id, from: dr.from, to: dr.to, offset: dr.offset }).toString()).then(function (r) {
            dr.total = r.total;
            var rows = r.lines.map(function (l) {
                var tags = (l.reversal ? ' <span class="pill">reversal</span>' : '') + (l.reversed ? ' <span class="pill">reversed</span>' : '');
                return '<tr><td>' + esc(niceDate(l.date)) + '</td><td>' + esc(l.reference || '') + '</td><td>' + esc(l.description) + tags + '</td>' +
                    '<td class="num">' + (l.debit ? money2.format(l.debit) : '') + '</td><td class="num">' + (l.credit ? money2.format(l.credit) : '') + '</td></tr>';
            }).join('');
            if (!more) {
                var open = r.opening != null ? '<tr class="total"><td colspan="3">Opening balance ' + esc(niceDate(r.period.from)) + '</td><td class="num" colspan="2">' + money2.format(r.opening) + '</td></tr>' : '';
                $('drillTable').innerHTML = '<thead><tr><th>Date</th><th>Ref</th><th>Description</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody id="drillBody">' + open + rows + '</tbody>' +
                    '<tfoot><tr class="total"><td colspan="3">' + (r.closing != null ? 'Closing balance ' + esc(niceDate(r.period.to)) : 'Total for the period') + '</td><td class="num" colspan="2">' +
                    money2.format(r.closing != null ? r.closing : r.movement) + '</td></tr></tfoot>';
            } else {
                $('drillBody').insertAdjacentHTML('beforeend', rows);
            }
            dr.offset = r.offset + r.lines.length;
            $('drillMeta').textContent = r.total + ' transaction' + (r.total === 1 ? '' : 's') + ' · ' + niceDate(r.period.from) + ' – ' + niceDate(r.period.to) + ' · live from Ledger Leo';
            $('drillMore').hidden = dr.offset >= r.total;
            $('drillMore').textContent = 'Show more (' + (r.total - dr.offset) + ' left)';
        }).catch(function (err) { $('drillMeta').textContent = errText(err, 'Could not load the transactions.'); });
    }

    function wireDrill() {
        var openFrom = function (e) {
            var card = e.target.closest('#financeKpis .kpi.drillable');
            if (!card || e.target.closest('.info')) return;
            if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
            if (e.type === 'keydown') e.preventDefault();
            openDrill(card.getAttribute('data-drill'));
        };
        $('financeKpis').addEventListener('click', openFrom);
        $('financeKpis').addEventListener('keydown', openFrom);
        var pickAccount = function (e) {
            var row = e.target.closest('tr.drill-row');
            if (!row) return;
            if (e.type === 'keydown' && e.key !== 'Enter') return;
            dr.account = { id: Number(row.getAttribute('data-acc')), code: row.getAttribute('data-code'), name: row.getAttribute('data-name') };
            loadDrillLines(false);
        };
        $('drillTable').addEventListener('click', pickAccount);
        $('drillTable').addEventListener('keydown', pickAccount);
        $('drillCrumbs').addEventListener('click', function (e) { if (e.target.closest('[data-crumb="accounts"]')) loadDrillAccounts(); });
        $('drillMore').addEventListener('click', function () { loadDrillLines(true); });
        $('drillClose').addEventListener('click', function () { $('drillDialog').close(); });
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
            $('viewBudgets').hidden = !perms.viewBudgets;
            $('viewTargets').hidden = !perms.viewBudgets;
            $('viewForecast').hidden = !perms.viewBudgets;
            if (state.view === 'company') loadGettingStarted();
        }).catch(function () { /* overview call reports the error */ });
        wirePacks();
        wireBudgets();
        wireTargets();
        wireForecast();
        wireCgPhase7();
        wireDrill();
        wirePackAutomation();
        wireGettingStarted();
        loadWolfie();
        $('commentaryToggle').addEventListener('click', function () {
            var show = $('commentaryFacts').hidden;
            $('commentaryFacts').hidden = !show;
            $('commentaryToggle').textContent = show ? 'Hide the facts' : 'Show the facts';
        });

        $('viewCompany').addEventListener('click', function () { setView('company'); });
        $('viewGroup').addEventListener('click', function () { setView('group'); });
        // Show the Group button only for users with more than one company to consolidate.
        Promise.all([
            api('/api/insights/group?candidatesOnly=1').catch(function () { return { candidates: [] }; }),
            refreshGroupList(),
        ]).then(function (r) {
            var adhoc = r[0].candidates && r[0].candidates.length > 1;
            $('viewGroup').hidden = !(adhoc || gs.groups.length > 0 || gs.candidates.length > 1);
            updateGroupButtons();
        });
        wireGroups();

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
