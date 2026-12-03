(function () {
    'use strict';

    // Firmflow — Dividends + Dividends Tax cycle (2026-12-03, migration 207).
    // All figures are calculated on the server (modules/practice/lib/dividend-tax.js);
    // this page only shows them. No browser storage — everything goes to the API.

    var BASE = '/api/practice/dividends';
    var STEPS = ['declared', 'resolution_signed', 'paid_to_shareholders', 'return_submitted', 'tax_paid', 'completed'];
    var LABELS = {
        declared: 'Declared', resolution_signed: 'Resolution signed', paid_to_shareholders: 'Paid to shareholders',
        return_submitted: 'DTR01 submitted', tax_paid: 'Tax paid to SARS', completed: 'Completed', cancelled: 'Cancelled',
    };
    var TYPE_LABELS = { individual: 'Individual', company: 'Company', trust: 'Trust', other: 'Other' };
    var TREAT_LABELS = { taxable: 'Taxable', exempt: 'Exempt', reduced: 'Reduced' };

    var _clients = [];
    var _editId = null;          // null = new
    var _lines = [];             // editable input lines
    var _previewTimer = null;
    var _current = null;         // dividend shown in the detail modal
    var _action = null;          // { kind: 'step'|'undo'|'cancel', to }
    var _busy = false;

    // ── helpers ────────────────────────────────────────────────────────────────
    function h(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function money(v) { return v == null ? '—' : 'R ' + Number(v).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    function d(s) { if (!s) return '—'; var p = String(s).slice(0, 10).split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }
    function today() { var t = new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); }
    function pill(s) { return '<span class="status-pill st-' + h(s) + '">' + h(LABELS[s] || s) + '</span>'; }
    function toast(m, err) { PracticeAPI.showToast(m, err); }
    function msg(id, text, kind) {
        var el = document.getElementById(id);
        if (!text) { el.style.display = 'none'; el.innerHTML = ''; return; }
        el.className = 'inline-msg ' + (kind || 'error'); el.style.display = 'block'; el.textContent = text;
    }
    function open(id) { document.getElementById(id).classList.add('open'); }
    function close(id) { document.getElementById(id).classList.remove('open'); }

    // apiJson that keeps the server's error code (409 confirmations)
    async function call(path, opts) {
        var res = await PracticeAPI.fetch(path, opts);
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) { var e = new Error(data.error || ('Request failed (' + res.status + ')')); e.code = data.code; e.status = res.status; throw e; }
        return data;
    }
    function post(path, body) { return call(path, { method: 'POST', body: JSON.stringify(body || {}) }); }

    // ── list ───────────────────────────────────────────────────────────────────
    async function loadSummary() {
        try {
            var s = await call(BASE + '/summary');
            var open = ['declared', 'resolution_signed', 'paid_to_shareholders', 'return_submitted', 'tax_paid']
                .reduce(function (t, k) { return t + (s.by_status[k] || 0); }, 0);
            document.getElementById('summaryGrid').innerHTML =
                card(open, 'Open', 'c-info') + card(s.overdue, 'Overdue', s.overdue ? 'c-alert' : '') +
                card(s.due_within_30_days, 'Due in 30 days', s.due_within_30_days ? 'c-warn' : '') +
                card(money(s.tax_outstanding), 'Tax still to pay', '') + card(s.by_status.completed || 0, 'Completed', 'c-ok');
        } catch (e) { document.getElementById('summaryGrid').innerHTML = '<div class="inline-msg error">' + h(e.message) + '</div>'; }
    }
    function card(v, label, cls) {
        return '<div class="sum-card" style="cursor:default"><div class="sum-card-count ' + (cls || '') + '">' + h(v) + '</div><div class="sum-card-label">' + h(label) + '</div></div>';
    }

    async function loadList() {
        var body = document.getElementById('tableBody');
        var qs = [];
        var c = document.getElementById('filterClient').value;
        var s = document.getElementById('filterStatus').value;
        if (c) qs.push('client_id=' + encodeURIComponent(c));
        if (s === 'open') qs.push('open=true'); else if (s) qs.push('status=' + encodeURIComponent(s));
        try {
            var r = await call(BASE + (qs.length ? '?' + qs.join('&') : ''));
            var rows = r.dividends || [];
            if (!rows.length) {
                body.innerHTML = '<tr><td colspan="8"><div class="empty-state"><div class="empty-state-icon">💰</div>No dividends here yet. Click “+ Declare dividend”.</div></td></tr>';
                return;
            }
            body.innerHTML = rows.map(function (x) {
                return '<tr onclick="DIV.openDetail(' + x.id + ')">' +
                    '<td>' + h(x.reference) + '</td><td>' + h(x.client_name) + '</td>' +
                    '<td>' + d(x.declaration_date) + '</td><td>' + d(x.paid_date || x.payment_date) + (x.paid_date ? '' : ' <span style="color:#718096">(planned)</span>') + '</td>' +
                    '<td style="text-align:right;font-family:monospace">' + money(x.total_amount) + '</td>' +
                    '<td style="text-align:right;font-family:monospace">' + money(x.total_tax) + '</td>' +
                    '<td>' + pill(x.status) + '</td>' +
                    '<td>' + d(x.due_date) + (x.overdue ? '<span class="overdue-tag">OVERDUE</span>' : '') + '</td></tr>';
            }).join('');
        } catch (e) { body.innerHTML = '<tr><td colspan="8"><div class="inline-msg error">' + h(e.message) + '</div></td></tr>'; }
    }

    async function loadClients() {
        try {
            var r = await call('/api/practice/clients?is_active=true');
            _clients = (r.clients || []).slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
        } catch (e) { _clients = []; }
        var opts = _clients.map(function (c) { return '<option value="' + c.id + '">' + h(c.name) + '</option>'; }).join('');
        document.getElementById('filterClient').innerHTML = '<option value="">All clients</option>' + opts;
        document.getElementById('editClient').innerHTML = '<option value="">— Choose a client —</option>' + opts;
    }

    // ── declare / edit ─────────────────────────────────────────────────────────
    function openCreate() {
        _editId = null; _lines = [];
        document.getElementById('editTitle').textContent = 'Declare dividend';
        document.getElementById('editClient').disabled = false;
        var fc = document.getElementById('filterClient').value;
        document.getElementById('editClient').value = fc || '';
        document.getElementById('editAmount').value = '';
        document.getElementById('editDeclared').value = today();
        document.getElementById('editPayment').value = today();
        document.getElementById('editDescription').value = '';
        msg('editMsg'); renderLines(null); open('editModal');
        if (fc) loadShareholders();
    }

    function openEdit() {
        var x = _current; if (!x) return;
        _editId = x.id;
        _lines = x.lines.map(function (l) {
            return { shareholder_id: l.shareholder_id, shareholder_name: l.shareholder_name, shareholder_type: l.shareholder_type,
                percentage: l.percentage, treatment: l.treatment, tax_rate: l.treatment === 'reduced' ? l.tax_rate : '',
                exemption_reason: l.exemption_reason || '', declaration_received: l.declaration_received };
        });
        document.getElementById('editTitle').textContent = 'Change ' + x.reference;
        document.getElementById('editClient').value = String(x.client_id);
        document.getElementById('editClient').disabled = true;
        document.getElementById('editAmount').value = x.total_amount;
        document.getElementById('editDeclared').value = x.declaration_date;
        document.getElementById('editPayment').value = x.payment_date;
        document.getElementById('editDescription').value = x.description || '';
        msg('editMsg'); close('detailModal'); open('editModal'); preview();
    }

    async function loadShareholders() {
        var cid = document.getElementById('editClient').value;
        _lines = [];
        if (!cid) { renderLines(null); return; }
        try {
            var r = await call(BASE + '/client/' + encodeURIComponent(cid) + '/shareholders');
            _lines = (r.suggested_lines || []).map(function (l) {
                return { shareholder_id: l.shareholder_id, shareholder_name: l.shareholder_name, shareholder_type: l.shareholder_type,
                    percentage: l.percentage, treatment: l.shareholder_type === 'company' ? 'exempt' : 'taxable',
                    tax_rate: '', exemption_reason: '', declaration_received: false };
            });
            if (!_lines.length) {
                msg('previewMsg', 'This client has no active shareholders with a percentage under Secretarial. Add them there, or add the shareholders here.', 'info');
                addLine();
                return;
            }
            msg('previewMsg');
            preview();
        } catch (e) { msg('previewMsg', e.message); }
    }

    function addLine() {
        _lines.push({ shareholder_id: null, shareholder_name: '', shareholder_type: 'individual', percentage: '', treatment: 'taxable', tax_rate: '', exemption_reason: '', declaration_received: false });
        renderLines(null);
    }
    function removeLine(i) { _lines.splice(i, 1); schedulePreview(); renderLines(null); }
    function setLine(i, key, el) {
        var l = _lines[i]; if (!l) return;
        l[key] = el.type === 'checkbox' ? el.checked : el.value;
        if (key === 'shareholder_type') l.treatment = el.value === 'company' ? 'exempt' : 'taxable';
        if (key === 'shareholder_type' || key === 'treatment') renderLines(null);
        schedulePreview();
    }

    function renderLines(calc) {
        var byIdx = calc ? calc.lines : null;
        document.getElementById('linesBody').innerHTML = _lines.map(function (l, i) {
            var c = byIdx && byIdx[i];
            var typeSel = ['individual', 'company', 'trust', 'other'].map(function (t) { return '<option value="' + t + '"' + (l.shareholder_type === t ? ' selected' : '') + '>' + TYPE_LABELS[t] + '</option>'; }).join('');
            var trSel = ['taxable', 'exempt', 'reduced'].map(function (t) { return '<option value="' + t + '"' + (l.treatment === t ? ' selected' : '') + '>' + TREAT_LABELS[t] + '</option>'; }).join('');
            return '<tr>' +
                '<td><input value="' + h(l.shareholder_name) + '" oninput="DIV.setLine(' + i + ',\'shareholder_name\',this)" maxlength="200"></td>' +
                '<td><select onchange="DIV.setLine(' + i + ',\'shareholder_type\',this)">' + typeSel + '</select></td>' +
                '<td><input type="number" step="0.0001" min="0" max="100" value="' + h(l.percentage) + '" oninput="DIV.setLine(' + i + ',\'percentage\',this)"></td>' +
                '<td><select onchange="DIV.setLine(' + i + ',\'treatment\',this)">' + trSel + '</select></td>' +
                '<td>' + (l.treatment === 'reduced'
                    ? '<input type="number" step="0.01" min="0" value="' + h(l.tax_rate) + '" oninput="DIV.setLine(' + i + ',\'tax_rate\',this)" placeholder="%">'
                    : '<span style="color:#718096">' + (c ? h(c.tax_rate) + '%' : '') + '</span>') + '</td>' +
                '<td>' + (l.treatment === 'taxable' ? '' : '<input value="' + h(l.exemption_reason) + '" oninput="DIV.setLine(' + i + ',\'exemption_reason\',this)" placeholder="' + (l.shareholder_type === 'company' && l.treatment === 'exempt' ? 'SA resident company' : 'Reason') + '" maxlength="200">') + '</td>' +
                '<td style="text-align:center">' + (l.treatment === 'taxable' ? '' : '<input type="checkbox" style="width:auto"' + (l.declaration_received ? ' checked' : '') + ' onchange="DIV.setLine(' + i + ',\'declaration_received\',this)">') + '</td>' +
                '<td class="num">' + (c ? money(c.gross_amount) : '') + '</td>' +
                '<td class="num">' + (c ? money(c.tax_amount) : '') + '</td>' +
                '<td class="num">' + (c ? money(c.net_amount) : '') + '</td>' +
                '<td><button type="button" class="btn-x" title="Remove" onclick="DIV.removeLine(' + i + ')">&#x2715;</button></td></tr>';
        }).join('');
        var pct = _lines.reduce(function (t, l) { return t + (Number(l.percentage) || 0); }, 0);
        document.getElementById('linesFoot').innerHTML = '<tr><td colspan="2">Total</td><td class="num" style="color:' + (Math.abs(pct - 100) < 0.01 ? '#68d391' : '#fc8181') + '">' + (Math.round(pct * 10000) / 10000) + '%</td>' +
            '<td colspan="4">' + (calc ? 'Rate ' + h(calc.standardRate) + '% · due ' + d(calc.dueDate) : '') + '</td>' +
            '<td class="num">' + (calc ? money(document.getElementById('editAmount').value) : '') + '</td>' +
            '<td class="num">' + (calc ? money(calc.totalTax) : '') + '</td>' +
            '<td class="num">' + (calc ? money(calc.totalNet) : '') + '</td><td></td></tr>';
    }

    function schedulePreview() { clearTimeout(_previewTimer); _previewTimer = setTimeout(preview, 350); }

    function inputLines() {
        return _lines.map(function (l) {
            return { shareholder_id: l.shareholder_id, shareholder_name: l.shareholder_name, shareholder_type: l.shareholder_type,
                percentage: l.percentage, treatment: l.treatment, tax_rate: l.tax_rate, exemption_reason: l.exemption_reason,
                declaration_received: !!l.declaration_received };
        });
    }

    async function preview() {
        var cid = document.getElementById('editClient').value;
        var amount = document.getElementById('editAmount').value;
        var pay = document.getElementById('editPayment').value;
        if (!cid || !amount || !pay || !_lines.length) { renderLines(null); return; }
        try {
            var r = await post(BASE + '/preview', { client_id: cid, total_amount: amount, payment_date: pay, lines: inputLines() });
            renderLines(r);
            msg('previewMsg', (r.warnings || []).join(' '), 'info');
        } catch (e) { renderLines(null); msg('previewMsg', e.message); }
    }

    async function save() {
        if (_busy) return;
        var body = {
            client_id: document.getElementById('editClient').value,
            total_amount: document.getElementById('editAmount').value,
            declaration_date: document.getElementById('editDeclared').value,
            payment_date: document.getElementById('editPayment').value,
            description: document.getElementById('editDescription').value,
            lines: inputLines(),
        };
        if (!body.client_id) { msg('editMsg', 'Choose a client'); return; }
        _busy = true; document.getElementById('editSaveBtn').disabled = true;
        try {
            var r = _editId
                ? await call(BASE + '/' + _editId, { method: 'PUT', body: JSON.stringify(body) })
                : await post(BASE, body);
            close('editModal');
            toast(_editId ? 'Dividend changed' : 'Dividend ' + r.dividend.reference + ' declared');
            await refresh();
            openDetail(r.dividend.id);
        } catch (e) { msg('editMsg', e.message); }
        finally { _busy = false; document.getElementById('editSaveBtn').disabled = false; }
    }

    // ── detail ─────────────────────────────────────────────────────────────────
    async function openDetail(id) {
        open('detailModal');
        document.getElementById('detailBody').innerHTML = '<div class="loading-state">Loading…</div>';
        document.getElementById('detailFooter').innerHTML = '';
        try {
            var r = await call(BASE + '/' + id);
            _current = r.dividend;
            renderDetail(r.dividend, r.events || []);
        } catch (e) { document.getElementById('detailBody').innerHTML = '<div class="inline-msg error">' + h(e.message) + '</div>'; }
    }

    function field(label, value, amount) {
        return '<div class="detail-field"><div class="detail-label">' + h(label) + '</div><div class="detail-value' + (amount ? ' amount' : '') + '">' + value + '</div></div>';
    }

    function renderDetail(x, events) {
        document.getElementById('detailTitle').textContent = x.reference + ' — ' + (x.client_name || '');
        var idx = STEPS.indexOf(x.status);
        var stepInfo = {
            declared: d(x.declaration_date),
            resolution_signed: x.resolution_date ? d(x.resolution_date) + (x.resolution_reference ? ' · ' + h(x.resolution_reference) : '') : '',
            paid_to_shareholders: x.paid_date ? d(x.paid_date) : 'planned ' + d(x.payment_date),
            return_submitted: x.return_submitted_date ? d(x.return_submitted_date) + (x.return_reference ? ' · ' + h(x.return_reference) : '') : 'due ' + d(x.due_date),
            tax_paid: x.tax_paid_date ? d(x.tax_paid_date) + ' · ' + money(x.tax_paid_amount) : 'due ' + d(x.due_date),
            completed: x.completed_at ? d(String(x.completed_at).slice(0, 10)) : '',
        };
        var stepper = '<div class="stepper">' + STEPS.map(function (s, i) {
            // done = this step has happened; current = the next thing to do
            var cls = x.status === 'cancelled' ? '' : i <= idx ? 'done' : i === idx + 1 ? 'current' : '';
            return '<div class="step ' + cls + '"><b>' + (i <= idx && x.status !== 'cancelled' ? '✓ ' : '') + h(LABELS[s]) + '</b>' + (stepInfo[s] || '') + '</div>';
        }).join('') + '</div>';

        var lines = '<table class="lines-table"><thead><tr><th>Shareholder</th><th>Type</th><th class="num">%</th><th>Tax</th><th class="num">Rate</th><th>Reason / declaration</th>' +
            '<th class="num">Dividend</th><th class="num">Tax</th><th class="num">Net</th></tr></thead><tbody>' +
            x.lines.map(function (l) {
                return '<tr><td>' + h(l.shareholder_name) + '</td><td>' + h(TYPE_LABELS[l.shareholder_type]) + '</td><td class="num">' + h(l.percentage) + '%</td>' +
                    '<td>' + h(TREAT_LABELS[l.treatment]) + '</td><td class="num">' + h(l.tax_rate) + '%</td>' +
                    '<td>' + (l.treatment === 'taxable' ? '' : h(l.exemption_reason) + (l.declaration_received ? ' <span style="color:#68d391">· declaration ✓</span>' : ' <span style="color:#f6ad55">· no declaration yet</span>')) + '</td>' +
                    '<td class="num">' + money(l.gross_amount) + '</td><td class="num">' + money(l.tax_amount) + '</td><td class="num">' + money(l.net_amount) + '</td></tr>';
            }).join('') +
            '</tbody><tfoot><tr><td colspan="6">Total</td><td class="num">' + money(x.total_amount) + '</td><td class="num">' + money(x.total_tax) + '</td><td class="num">' + money(x.total_net) + '</td></tr></tfoot></table>';

        var ev = events.map(function (e) {
            var what = e.event_type === 'step' ? LABELS[e.to_status] : e.event_type === 'undo' ? 'Stepped back to ' + LABELS[e.to_status]
                : e.event_type === 'declared' ? 'Declared' : e.event_type === 'updated' ? 'Changed' : e.event_type === 'cancelled' ? 'Cancelled' : e.event_type;
            return '<div class="evidence-item"><div class="evidence-item-header"><span class="evidence-title">' + h(what) + '</span>' +
                '<span class="evidence-meta">' + h(new Date(e.created_at).toLocaleString('en-ZA')) + '</span></div>' +
                (e.notes ? '<div class="evidence-meta">' + h(e.notes) + '</div>' : '') + '</div>';
        }).join('');

        document.getElementById('detailBody').innerHTML =
            (x.status === 'cancelled' ? '<div class="inline-msg error">Cancelled: ' + h(x.cancel_reason) + '</div>' : '') +
            (x.overdue ? '<div class="inline-msg error">The DTR01 return and payment were due on ' + d(x.due_date) + '.</div>' : '') +
            stepper +
            '<div class="detail-grid">' +
            field('Dividend', money(x.total_amount), true) + field('Dividends Tax (' + h(x.standard_rate) + '% standard)', money(x.total_tax), true) +
            field('Net to shareholders', money(x.total_net), true) + field('DTR01 + payment due', d(x.due_date)) +
            (x.description ? field('Description', h(x.description)) : '') + field('Status', pill(x.status)) +
            '</div><div class="section-label">Shareholders</div>' + lines +
            '<div class="section-label">Check against Ledger Leo (read-only)</div><div id="leoRecon"><div class="loading-state">Checking the client’s books…</div></div>' +
            '<div class="section-label">History</div>' + (ev || '<div class="evidence-meta">—</div>');

        var f = '<button type="button" class="btn-action btn-secondary" onclick="DIV.closeDetail()">Close</button>';
        if (x.status !== 'cancelled' && x.status !== 'completed') f = '<button type="button" class="btn-action btn-danger" onclick="DIV.openAction(\'cancel\')">Cancel dividend</button>' + f;
        if (x.status !== 'cancelled' && x.status !== 'declared') f = '<button type="button" class="btn-action btn-secondary" onclick="DIV.openAction(\'undo\')">Step back</button>' + f;
        if (x.status === 'declared') f = '<button type="button" class="btn-action btn-secondary" onclick="DIV.openEdit()">Change</button>' + f;
        if (x.next_step) f += '<button type="button" class="btn-action btn-success" onclick="DIV.openAction(\'step\')">' + h(LABELS[x.next_step]) + ' →</button>';
        document.getElementById('detailFooter').innerHTML = f;
        if (x.status !== 'cancelled') loadRecon(x.id); else document.getElementById('leoRecon').innerHTML = '<div class="evidence-meta">—</div>';
    }

    // ── Phase 2: check against the client's Leo books (nothing is changed there) ──
    var RECON_LABEL = { match: 'Agrees', difference: 'Differs', possible: 'Possible match', missing: 'Not found', waiting: 'Not yet', not_set_up: 'Not set up', not_needed: 'Not needed' };
    var RECON_COLOR = { match: '#68d391', difference: '#f6ad55', possible: '#f6e05e', missing: '#fc8181', waiting: '#718096', not_set_up: '#718096', not_needed: '#718096' };
    var RECON_TITLE = { declared: 'Dividend declared in the books', paid: 'Paid to shareholders (net, from the bank)', tax_paid: 'Dividends Tax paid to SARS (from the bank)' };
    async function loadRecon(id) {
        var el = document.getElementById('leoRecon');
        try {
            var r = await call(BASE + '/' + id + '/leo-recon');
            if (!el || !_current || _current.id !== id) return;
            if (r.status !== 'checked') { el.innerHTML = '<div class="inline-msg info">' + h(r.message) + '</div>'; return; }
            var head = r.overall === 'reconciled' ? '<div class="inline-msg success">Everything agrees with the client’s Leo books.</div>'
                : r.overall === 'attention' ? '<div class="inline-msg error">Something in the client’s Leo books does not agree — see below.</div>' : '';
            var rows = ['declared', 'paid', 'tax_paid'].map(function (k) {
                var c = r.checks[k];
                var ent = (c.entries || []).map(function (e) { return '<div class="evidence-meta">' + d(e.date) + ' · ' + h(e.reference || '') + ' ' + h(e.description || '') + ' · ' + money(e.amount) + '</div>'; }).join('');
                return '<div class="evidence-item"><div class="evidence-item-header"><span class="evidence-title">' + h(RECON_TITLE[k]) + '</span>' +
                    '<span style="font-weight:700;font-size:0.78rem;color:' + RECON_COLOR[c.status] + '">' + h(RECON_LABEL[c.status] || c.status) + '</span></div>' +
                    '<div class="evidence-meta">Expected ' + money(c.expected) + (c.found != null && (c.entries || []).length ? ' · in Leo ' + money(c.found) : '') +
                    (c.difference ? ' · difference ' + money(c.difference) : '') + (c.by_description ? ' · found by description only' : '') + '</div>' +
                    (c.message ? '<div class="evidence-meta">' + h(c.message) + '</div>' : '') + ent + '</div>';
            }).join('');
            var setup = [];
            if (!r.roles.dividends_payable) setup.push('Dividends Payable');
            if (!r.roles.dividends_tax_payable) setup.push('Dividends Tax Payable');
            var tip = setup.length ? '<p class="help-text">For an exact check, choose the ' + setup.join(' and ') + ' account' + (setup.length > 1 ? 's' : '') + ' in the client’s Leo under Chart of Accounts → Account roles. Until then Firmflow looks for bank lines that mention dividends.</p>' : '';
            el.innerHTML = head + rows + tip;
        } catch (e) { if (el) el.innerHTML = '<div class="inline-msg error">' + h(e.message) + '</div>'; }
    }

    // ── step / undo / cancel ───────────────────────────────────────────────────
    function openAction(kind) {
        var x = _current; if (!x) return;
        _action = { kind: kind, to: x.next_step };
        msg('actionMsg');
        var f = '';
        var dateField = function (label, val) { return '<div class="form-group"><label class="form-label">' + label + ' *</label><input type="date" class="form-input" id="actDate" value="' + (val || today()) + '"></div>'; };
        var refField = function (label) { return '<div class="form-group"><label class="form-label">' + label + '</label><input type="text" class="form-input" id="actRef" maxlength="200"></div>'; };
        if (kind === 'step') {
            document.getElementById('actionTitle').textContent = LABELS[x.next_step];
            if (x.next_step === 'resolution_signed') f = dateField('Date the resolution was signed') + refField('Resolution reference');
            else if (x.next_step === 'paid_to_shareholders') f = dateField('Date the dividend was paid', x.payment_date) +
                '<p class="help-text">The due date for the DTR01 and the tax moves to the end of the month after this date.</p>';
            else if (x.next_step === 'return_submitted') f = dateField('Date the DTR01 was submitted') + refField('eFiling reference');
            else if (x.next_step === 'tax_paid') f = dateField('Date the tax was paid to SARS') +
                '<div class="form-group"><label class="form-label">Amount paid (R)</label><input type="number" step="0.01" min="0" class="form-input" id="actAmount" value="' + x.total_tax + '"></div>' + refField('Payment reference (PRN)');
            else if (x.next_step === 'completed') f = '<p class="help-text">Mark this dividend as completed. Everything is done: resolution, payment, DTR01 and the tax.</p>';
            f += '<div class="form-group" style="margin-top:10px"><label class="form-label">Note</label><textarea class="form-textarea" id="actNotes" rows="2"></textarea></div>';
            document.getElementById('actionBtn').textContent = 'Save';
        } else {
            document.getElementById('actionTitle').textContent = kind === 'undo' ? 'Step back to ' + LABELS[STEPS[STEPS.indexOf(x.status) - 1]] : 'Cancel ' + x.reference;
            f = '<div class="form-group"><label class="form-label">Reason *</label><textarea class="form-textarea" id="actReason" rows="3"></textarea></div>';
            document.getElementById('actionBtn').textContent = kind === 'undo' ? 'Step back' : 'Cancel dividend';
        }
        document.getElementById('actionForm').innerHTML = '<div class="form-grid full">' + f + '</div>';
        open('actionModal');
    }

    async function submitAction(confirm) {
        if (_busy || !_current || !_action) return;
        var x = _current;
        var val = function (id) { var el = document.getElementById(id); return el ? el.value : undefined; };
        var body, path;
        if (_action.kind === 'step') {
            path = BASE + '/' + x.id + '/advance';
            body = { expected_status: x.status, date: val('actDate'), reference: val('actRef'), amount: val('actAmount'), notes: val('actNotes') };
            if (confirm === 'DECLARATIONS_MISSING') body.confirm_without_declarations = true;
            if (confirm === 'AMOUNT_DIFFERS') body.confirm_difference = true;
        } else {
            path = BASE + '/' + x.id + '/' + _action.kind;
            body = { reason: val('actReason') };
        }
        _busy = true; document.getElementById('actionBtn').disabled = true;
        try {
            var r = await post(path, body);
            close('actionModal');
            toast('Saved');
            _current = r.dividend;
            await refresh();
            openDetail(x.id);
        } catch (e) {
            if (e.status === 409 && (e.code === 'DECLARATIONS_MISSING' || e.code === 'AMOUNT_DIFFERS')) {
                document.getElementById('actionMsg').className = 'inline-msg error';
                document.getElementById('actionMsg').style.display = 'block';
                document.getElementById('actionMsg').innerHTML = h(e.message) +
                    ' <button type="button" class="btn-sm btn-ghost-sm" style="margin-left:8px" onclick="DIV.submitAction(\'' + e.code + '\')">Confirm and continue</button>';
            } else msg('actionMsg', e.message);
        } finally { _busy = false; document.getElementById('actionBtn').disabled = false; }
    }

    async function refresh() { await Promise.all([loadSummary(), loadList()]); }

    async function init() {
        await loadClients();
        var q = new URLSearchParams(window.location.search);
        if (q.get('client_id')) document.getElementById('filterClient').value = q.get('client_id');
        await refresh();
        if (q.get('id')) openDetail(parseInt(q.get('id'), 10));
    }

    window.DIV = {
        init: init, loadList: loadList, openCreate: openCreate, openEdit: openEdit, closeEdit: function () { close('editModal'); },
        loadShareholders: loadShareholders, addLine: addLine, removeLine: removeLine, setLine: setLine,
        schedulePreview: schedulePreview, save: save, openDetail: openDetail, closeDetail: function () { close('detailModal'); },
        openAction: openAction, closeAction: function () { close('actionModal'); }, submitAction: submitAction,
    };
})();
