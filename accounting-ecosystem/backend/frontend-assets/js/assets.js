/* ============================================================================
 * Assets — Phase 1 single-page app (fleet & equipment register)
 * ============================================================================
 * Browser storage: ONLY the auth token is read ('assets_token', written by the
 * Eco dashboard's SSO launch). Every record comes from /api/assets and is saved
 * there (SQL tables) — nothing is stored in the browser (CLAUDE.md Part D).
 *
 * openForm() is the same small helper as in frontend-hr/js/hr.js. Follow-up:
 * move it to a shared frontend library once a shared static path exists.
 * ========================================================================== */
(function () {
    'use strict';

    var TOKEN_KEY = 'assets_token';
    var ctx = null;
    var p2 = { settings: null, sars: {}, perms: { canPostToLeo: false, isOwner: false }, usesStockton: false, accounts: null };

    var L = {
        asset_type: { vehicle: 'Vehicle', truck: 'Truck', trailer: 'Trailer', motorcycle: 'Motorcycle', forklift: 'Forklift', machinery: 'Machinery', equipment: 'Equipment', generator: 'Generator', it: 'IT equipment', furniture: 'Furniture', other: 'Other' },
        status: { active: 'Active', in_repair: 'In repair', out_of_service: 'Out of service', disposed: 'Disposed', sold: 'Sold' },
        fuel_type: { petrol: 'Petrol', diesel: 'Diesel', electric: 'Electric', hybrid: 'Hybrid', lpg: 'LPG', none: 'None' },
        meter_unit: { km: 'Kilometres', hours: 'Hours', none: 'No meter' },
        renewal_type: { licence_disc: 'Licence disc', roadworthy: 'Roadworthy (COR)', insurance: 'Insurance', operating_permit: 'Operating permit', cross_border_permit: 'Cross-border permit', warranty: 'Warranty', service_plan: 'Service / maintenance plan', tracker: 'Tracker', inspection: 'Inspection', calibration: 'Calibration', other: 'Other' },
        service_type: { scheduled: 'Scheduled service', repair: 'Repair', tyres: 'Tyres', breakdown: 'Breakdown', inspection: 'Inspection', accident: 'Accident repair', other: 'Other' },
        doc_category: { registration: 'Registration papers', licence_disc: 'Licence disc', roadworthy: 'Roadworthy', insurance: 'Insurance', invoice: 'Invoice', service_record: 'Service record', warranty: 'Warranty', manual: 'Manual', photo: 'Photo', other: 'Other' },
    };

    var money = new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
    var money0 = new Intl.NumberFormat('en-ZA', { style: 'currency', currency: 'ZAR', maximumFractionDigits: 0 });
    var num = new Intl.NumberFormat('en-ZA', { maximumFractionDigits: 1 });

    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function lab(group, key) { return (L[group] && L[group][key]) || key || ''; }
    function opts(group) { return Object.keys(L[group]).map(function (k) { return { value: k, text: L[group][k] }; }); }
    function niceDate(s) {
        if (!s) return '—';
        var p = String(s).slice(0, 10).split('-');
        return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    function meterText(v, unit) {
        if (v == null || unit === 'none') return '—';
        return num.format(v) + (unit === 'hours' ? ' h' : ' km');
    }
    function getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
    function label(a) { return [a.name, a.registration_number].filter(Boolean).join(' · '); }

    // ── API ──────────────────────────────────────────────────────────────────
    function api(method, path, body, isForm) {
        var token = getToken();
        if (!token) return Promise.reject({ status: 401, body: {} });
        var o = { method: method, headers: { 'Authorization': 'Bearer ' + token } };
        if (body && isForm) o.body = body;
        else if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
        return fetch('/api/assets' + path, o).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
                if (!res.ok) return Promise.reject({ status: res.status, body: data });
                return data;
            });
        });
    }
    function errText(err) { return (err && err.body && (err.body.error || err.body.message)) || 'Something went wrong. Please try again.'; }
    function showStatus(msg, isError) {
        var el = $('status');
        el.textContent = msg || '';
        el.className = 'status' + (isError ? ' error' : '');
        el.hidden = !msg;
    }
    function handleLoadError(err) {
        if (err && err.status === 401) showStatus('Your session has expired. Open Assets again from the Eco dashboard.', true);
        else showStatus(errText(err), true);
    }

    // ── Dialog (generic form) ────────────────────────────────────────────────
    function openForm(title, fields, onSubmit) {
        $('dialogTitle').textContent = title;
        $('dialogError').hidden = true;
        var html = '', pendingHalf = null;
        function fieldHtml(f) {
            var req = f.required ? ' required' : '';
            var v = f.value == null ? '' : f.value;
            var input;
            if (f.type === 'textarea') input = '<textarea name="' + f.name + '"' + req + '>' + esc(v) + '</textarea>';
            else if (f.type === 'select') {
                input = '<select name="' + f.name + '"' + req + '>' + (f.required ? '' : '<option value="">—</option>') +
                    f.options.map(function (o) { return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(v) ? ' selected' : '') + '>' + esc(o.text) + '</option>'; }).join('') + '</select>';
            } else if (f.type === 'checkbox') {
                return '<label class="check"><input type="checkbox" name="' + f.name + '"' + (v ? ' checked' : '') + '> ' + esc(f.label) + '</label>';
            } else if (f.type === 'file') input = '<input type="file" name="' + f.name + '"' + req + ' accept=".pdf,.jpg,.jpeg,.png,.heic,.heif,.webp,.doc,.docx">';
            else input = '<input type="' + (f.type || 'text') + '" name="' + f.name + '" value="' + esc(v) + '"' + req + (f.type === 'number' ? ' step="any" min="0"' : '') + (f.max ? ' max="' + f.max + '"' : '') + '>';
            return '<label>' + esc(f.label) + (f.required ? ' *' : '') + input + '</label>';
        }
        fields.forEach(function (f) {
            if (f.half) {
                if (pendingHalf) { html += '<div class="field-row">' + fieldHtml(pendingHalf) + fieldHtml(f) + '</div>'; pendingHalf = null; }
                else pendingHalf = f;
            } else {
                if (pendingHalf) { html += fieldHtml(pendingHalf); pendingHalf = null; }
                html += fieldHtml(f);
            }
        });
        if (pendingHalf) html += fieldHtml(pendingHalf);
        $('dialogFields').innerHTML = html;

        var dlg = $('formDialog'), form = $('dialogForm');
        form.onsubmit = function (e) {
            e.preventDefault();
            var missing = fields.filter(function (f) {
                var el = form.elements[f.name];
                return f.required && el && (f.type === 'file' ? !el.files.length : !String(el.value).trim());
            });
            if (missing.length) {
                $('dialogError').textContent = 'Please fill in: ' + missing.map(function (f) { return f.label; }).join(', ');
                $('dialogError').hidden = false;
                return;
            }
            var values = {};
            fields.forEach(function (f) {
                var el = form.elements[f.name];
                if (!el) return;
                if (f.type === 'file') values[f.name] = el.files[0];
                else if (f.type === 'checkbox') values[f.name] = el.checked;
                else values[f.name] = String(el.value).trim() === '' ? null : el.value;
            });
            $('dialogSave').disabled = true;
            Promise.resolve(onSubmit(values)).then(function () { dlg.close(); })
                .catch(function (err) { $('dialogError').textContent = errText(err); $('dialogError').hidden = false; })
                .then(function () { $('dialogSave').disabled = false; });
        };
        $('dialogCancel').onclick = function () { dlg.close(); };
        dlg.showModal();
    }

    // ── Router ───────────────────────────────────────────────────────────────
    function route() {
        var hash = location.hash || '#/';
        var m = hash.match(/^#\/asset\/(\d+)/);
        var tab = m || hash.indexOf('#/assets') === 0 ? 'assets'
            : hash.indexOf('#/depreciation') === 0 ? 'depreciation'
            : hash.indexOf('#/settings') === 0 ? 'settings' : 'overview';
        Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (a) {
            a.classList.toggle('active', a.getAttribute('data-tab') === tab);
        });
        if (m) return renderAsset(+m[1]);
        if (tab === 'assets') return renderList();
        if (tab === 'depreciation') return renderDepreciation();
        if (tab === 'settings') return renderSettings();
        return renderOverview();
    }
    function wireRows() {
        Array.prototype.forEach.call(document.querySelectorAll('tr[data-asset]'), function (tr) {
            tr.onclick = function () { location.hash = '#/asset/' + tr.getAttribute('data-asset'); };
        });
    }

    // ── Overview ─────────────────────────────────────────────────────────────
    function renderOverview() {
        showStatus('Loading…');
        api('GET', '/overview?days=60').then(function (d) {
            showStatus('');
            var kpi = function (t, v, c) { return '<div class="kpi" style="--kpi-color:' + c + '"><div class="kpi-label">' + esc(t) + '</div><div class="kpi-value">' + esc(v) + '</div></div>'; };
            var rows = d.items.map(function (i) {
                var when;
                if (i.kind === 'service' && i.daysLeft === 0 && i.date == null) when = 'no service history';
                else {
                    var parts = [];
                    if (i.daysLeft != null && i.date) parts.push(i.daysLeft < 0 ? Math.abs(i.daysLeft) + ' days ago' : i.daysLeft === 0 ? 'today' : 'in ' + i.daysLeft + ' days');
                    if (i.meterLeft != null) parts.push(i.meterLeft < 0 ? num.format(-i.meterLeft) + ' over' : num.format(i.meterLeft) + ' to go');
                    when = parts.join(' · ');
                }
                return '<tr class="clickable" data-asset="' + i.assetId + '">' +
                    '<td><span class="pill ' + i.urgency + '">' + (i.urgency === 'expired' ? (i.kind === 'service' ? 'Overdue' : 'Expired') : i.urgency === 'due' ? 'Due soon' : 'Upcoming') + '</span></td>' +
                    '<td>' + esc(i.assetName) + '</td>' +
                    '<td>' + (i.kind === 'service' ? 'Service' : 'Renewal') + '</td>' +
                    '<td>' + esc(i.kind === 'renewal' ? lab('renewal_type', i.title) : i.title) + '</td>' +
                    '<td class="num">' + esc(i.date ? niceDate(i.date) : (i.dueMeter != null ? num.format(i.dueMeter) : '—')) + '</td>' +
                    '<td class="num muted">' + esc(when || '') + '</td></tr>';
            }).join('');

            var max = Math.max.apply(null, d.trend.map(function (m) { return m.total; }).concat([1]));
            var bars = d.trend.map(function (m) {
                var h = function (v) { return Math.round((v / max) * 140); };
                var p = m.month.split('-');
                return '<div class="bar-col" title="' + esc(m.month + ': ' + money0.format(m.total)) + '"><div class="bar-stack">' +
                    '<span class="bar-fuel" style="height:' + h(m.fuel) + 'px"></span><span class="bar-service" style="height:' + h(m.service) + 'px"></span><span class="bar-renewal" style="height:' + h(m.renewal) + 'px"></span>' +
                    '</div><div class="bar-label">' + esc(new Date(+p[0], +p[1] - 1, 1).toLocaleDateString('en-ZA', { month: 'short' })) + '</div></div>';
            }).join('');
            var top = d.topAssets.map(function (t) {
                return '<tr class="clickable" data-asset="' + t.assetId + '"><td>' + esc(t.name) + '</td><td class="num">' + esc(money0.format(t.total)) + '</td></tr>';
            }).join('');

            $('view').innerHTML =
                '<div class="kpi-grid">' +
                    kpi('Assets in use', d.counts.live, '#fb923c') +
                    kpi('Vehicles', d.counts.vehicles, '#38bdf8') +
                    kpi('Expired / overdue', d.counts.expired, '#f87171') +
                    kpi('Due within 14 days', d.counts.due, '#facc15') +
                    kpi('Running costs, 12 months', money0.format(d.costs12m), '#a78bfa') +
                '</div>' +
                '<div class="panel"><div class="panel-head"><h3>Needs attention</h3><span class="muted small">Renewals and services — next 60 days</span></div>' +
                (rows ? '<div class="table-wrap"><table class="data"><thead><tr><th>Status</th><th>Asset</th><th>Type</th><th>What</th><th class="num">Due</th><th class="num">When</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
                      : '<div class="empty">Nothing expires or falls due in the next 60 days.</div>') + '</div>' +
                '<div class="grid-2">' +
                    '<div class="panel"><div class="panel-head"><h3>Running costs per month</h3><span class="muted small">Last 12 months</span></div>' +
                    (d.trend.length ? '<div class="bars">' + bars + '</div><div class="legend"><span><i class="bar-fuel"></i>Fuel</span><span><i class="bar-service"></i>Services &amp; repairs</span><span><i class="bar-renewal"></i>Renewals</span></div>'
                                    : '<div class="empty">No costs recorded yet.</div>') + '</div>' +
                    '<div class="panel"><div class="panel-head"><h3>Most expensive assets</h3><span class="muted small">Last 12 months</span></div>' +
                    (top ? '<table class="data"><tbody>' + top + '</tbody></table>' : '<div class="empty">No costs recorded yet.</div>') + '</div>' +
                '</div>';
            wireRows();
        }).catch(handleLoadError);
    }

    // ── Asset list ───────────────────────────────────────────────────────────
    var listState = { status: 'live', type: '', search: '' };
    function renderList() {
        showStatus('Loading…');
        var qs = '?status=' + encodeURIComponent(listState.status) + (listState.type ? '&type=' + encodeURIComponent(listState.type) : '');
        api('GET', '/assets' + qs).then(function (d) {
            showStatus('');
            $('view').innerHTML =
                '<div class="section-head"><h2>Assets</h2><div class="filters">' +
                    '<select id="fStatus"><option value="live">In use</option>' + opts('status').map(function (o) { return '<option value="' + o.value + '">' + esc(o.text) + '</option>'; }).join('') + '</select>' +
                    '<select id="fType"><option value="">All types</option>' + opts('asset_type').map(function (o) { return '<option value="' + o.value + '">' + esc(o.text) + '</option>'; }).join('') + '</select>' +
                    '<input type="search" class="search" id="fSearch" placeholder="Search name, registration, make…" value="' + esc(listState.search) + '">' +
                    '<button class="btn btn-primary" id="addAsset">+ New asset</button>' +
                '</div></div><div class="panel"><div class="table-wrap" id="assetTable"></div></div>';
            $('fStatus').value = listState.status;
            $('fType').value = listState.type;
            var draw = function () {
                var q = listState.search.toLowerCase();
                var rows = d.assets.filter(function (a) {
                    return !q || [a.name, a.registration_number, a.asset_code, a.make, a.model, a.assigned_name].join(' ').toLowerCase().indexOf(q) !== -1;
                }).map(function (a) {
                    return '<tr class="clickable" data-asset="' + a.id + '">' +
                        '<td>' + esc(a.name) + (a.asset_code ? ' <span class="muted small">' + esc(a.asset_code) + '</span>' : '') + '</td>' +
                        '<td>' + esc(lab('asset_type', a.asset_type)) + '</td>' +
                        '<td>' + esc(a.registration_number || '—') + '</td>' +
                        '<td>' + esc([a.make, a.model, a.model_year].filter(Boolean).join(' ') || '—') + '</td>' +
                        '<td>' + esc(a.assigned_name || '—') + '</td>' +
                        '<td class="num">' + esc(meterText(a.current_meter, a.meter_unit)) + '</td>' +
                        '<td><span class="pill ' + (a.status === 'active' ? 'ok' : a.status === 'in_repair' || a.status === 'out_of_service' ? 'due' : 'neutral') + '">' + esc(lab('status', a.status)) + '</span></td></tr>';
                }).join('');
                $('assetTable').innerHTML = rows
                    ? '<table class="data"><thead><tr><th>Name</th><th>Type</th><th>Registration</th><th>Make / model</th><th>Assigned to</th><th class="num">Odometer</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table>'
                    : '<div class="empty">' + (d.assets.length ? 'No asset matches your search.' : 'No assets yet. Add your first vehicle or piece of equipment.') + '</div>';
                wireRows();
            };
            $('fSearch').oninput = function () { listState.search = this.value; draw(); };
            $('fStatus').onchange = function () { listState.status = this.value; renderList(); };
            $('fType').onchange = function () { listState.type = this.value; renderList(); };
            $('addAsset').onclick = function () {
                openForm('New asset', assetFields({ asset_type: 'vehicle', meter_unit: 'km' }, true), function (v) {
                    return api('POST', '/assets', v).then(function (r) { location.hash = '#/asset/' + r.asset.id; });
                });
            };
            draw();
        }).catch(handleLoadError);
    }

    function employeeOptions() { return (ctx.employees || []).map(function (e) { return { value: e.id, text: e.name }; }); }

    function assetFields(a, isNew) {
        a = a || {};
        var f = [
            { name: 'name', label: 'Name (e.g. "Delivery bakkie")', required: true, value: a.name },
            { name: 'asset_type', label: 'Type', type: 'select', options: opts('asset_type'), required: true, value: a.asset_type, half: true },
            { name: 'asset_code', label: 'Asset code', value: a.asset_code, half: true },
            { name: 'registration_number', label: 'Registration number', value: a.registration_number, half: true },
            { name: 'meter_unit', label: 'Meter', type: 'select', options: opts('meter_unit'), required: true, value: a.meter_unit || 'km', half: true },
            { name: 'make', label: 'Make', value: a.make, half: true },
            { name: 'model', label: 'Model', value: a.model, half: true },
            { name: 'model_year', label: 'Year', type: 'number', value: a.model_year, half: true },
            { name: 'colour', label: 'Colour', value: a.colour, half: true },
            { name: 'vin', label: 'VIN / chassis number', value: a.vin, half: true },
            { name: 'engine_number', label: 'Engine number', value: a.engine_number, half: true },
            { name: 'serial_number', label: 'Serial number', value: a.serial_number, half: true },
            { name: 'fuel_type', label: 'Fuel', type: 'select', options: opts('fuel_type'), value: a.fuel_type, half: true },
            { name: 'assigned_employee_id', label: 'Assigned to (employee)', type: 'select', options: employeeOptions(), value: a.assigned_employee_id, half: true },
            { name: 'location', label: 'Location / branch', value: a.location, half: true },
            { name: 'purchase_date', label: 'Purchase date', type: 'date', value: a.purchase_date, half: true },
            { name: 'purchase_cost', label: 'Purchase cost (R)', type: 'number', value: a.purchase_cost, half: true },
            { name: 'supplier_name', label: 'Bought from', value: a.supplier_name },
        ];
        if (!isNew) {
            f.push({ name: 'status', label: 'Status', type: 'select', options: opts('status'), required: true, value: a.status, half: true });
            f.push({ name: 'disposed_date', label: 'Disposed / sold on', type: 'date', value: a.disposed_date, half: true });
            f.push({ name: 'disposal_amount', label: 'Sold for (R)', type: 'number', value: a.disposal_amount });
        }
        f.push({ name: 'notes', label: 'Notes', type: 'textarea', value: a.notes });
        return f;
    }

    // ── Asset detail ─────────────────────────────────────────────────────────
    function renderAsset(id) {
        showStatus('Loading…');
        api('GET', '/assets/' + id).then(function (d) {
            showStatus('');
            var a = d.asset, m = d.metrics12, unit = a.meter_unit;
            var fact = function (k, v) { return '<div class="fact"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v == null || v === '' ? '—' : v) + '</div></div>'; };
            var kpi = function (t, v, c) { return '<div class="kpi" style="--kpi-color:' + c + '"><div class="kpi-label">' + esc(t) + '</div><div class="kpi-value">' + esc(v) + '</div></div>'; };
            var unitWord = unit === 'hours' ? 'hour' : 'km';

            var html =
                '<div class="person-head"><div><a href="#/assets" class="link small">&larr; All assets</a>' +
                '<h2>' + esc(label(a)) + '</h2><div class="muted">' + esc([lab('asset_type', a.asset_type), [a.make, a.model, a.model_year].filter(Boolean).join(' ')].filter(Boolean).join(' · ')) +
                ' <span class="pill ' + (a.status === 'active' ? 'ok' : 'neutral') + '">' + esc(lab('status', a.status)) + '</span></div></div>' +
                '<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="addReading"' + (unit === 'none' ? ' hidden' : '') + '>Record ' + (unit === 'hours' ? 'hours' : 'odometer') + '</button><button class="btn" id="editAsset">Edit asset</button></div></div>' +

                '<div class="kpi-grid">' +
                    (unit !== 'none' ? kpi(unit === 'hours' ? 'Hour meter' : 'Odometer', meterText(a.current_meter, unit), '#fb923c') : '') +
                    kpi('Running costs, 12 months', money0.format(m.totalCost), '#a78bfa') +
                    (unit !== 'none' ? kpi('Cost per ' + unitWord, m.costPerUnit != null ? money.format(m.costPerUnit) : '—', '#38bdf8') : '') +
                    (unit === 'km' ? kpi('Fuel use', m.litresPer100 != null ? m.litresPer100 + ' L/100 km' : '—', '#4ade80') : '') +
                    (unit !== 'none' ? kpi((unit === 'hours' ? 'Hours' : 'Distance') + ', 12 months', m.distance != null ? meterText(m.distance, unit) : '—', '#facc15') : '') +
                '</div>' +

                '<div class="panel"><div class="panel-head"><h3>Details</h3></div><div class="facts">' +
                    fact('Registration', a.registration_number) + fact('Asset code', a.asset_code) + fact('VIN / chassis', a.vin) + fact('Engine number', a.engine_number) +
                    fact('Serial number', a.serial_number) + fact('Colour', a.colour) + fact('Fuel', lab('fuel_type', a.fuel_type)) + fact('Assigned to', a.assigned_name) +
                    fact('Location', a.location) + fact('Purchased', a.purchase_date ? niceDate(a.purchase_date) : '') + fact('Purchase cost', a.purchase_cost != null ? money.format(a.purchase_cost) : '') + fact('Bought from', a.supplier_name) +
                    (a.disposed_date ? fact('Disposed / sold', niceDate(a.disposed_date)) + fact('Sold for', a.disposal_amount != null ? money.format(a.disposal_amount) : '') : '') +
                '</div>' + (a.notes ? '<div class="note">' + esc(a.notes) + '</div>' : '') + '</div>' +

                section('Licences, roadworthy & insurance', 'addRenewal', d.renewals, ['Type', 'Reference', 'Provider', 'Expires', 'Cost', ''], function (r) {
                    return '<td>' + esc(lab('renewal_type', r.renewal_type)) + (r.status === 'replaced' ? ' <span class="pill neutral">Replaced</span>' : '') + '</td><td>' + esc(r.reference || '—') + '</td><td>' + esc(r.provider || '—') + '</td>' +
                        '<td>' + (r.status === 'active' ? expiryPill(r.expiry_date) : esc(niceDate(r.expiry_date))) + '</td><td class="num">' + esc(r.cost != null ? money.format(r.cost) : '—') + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="editRenewal" data-id="' + r.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delRenewal" data-id="' + r.id + '">Delete</button></td>';
                }, 'Renewing? Add the new one — the previous one is kept as history.') +

                section('Service schedules', 'addSchedule', d.schedules, ['Schedule', 'Every', 'Last service', 'Next due', ''], function (s) {
                    var every = [s.interval_months ? s.interval_months + ' months' : null, s.interval_meter ? meterText(s.interval_meter, unit) : null].filter(Boolean).join(' or ');
                    var last = [s.last_service_date ? niceDate(s.last_service_date) : null, s.last_service_meter != null ? meterText(s.last_service_meter, unit) : null].filter(Boolean).join(' · ') || 'never';
                    var due = s.due, next;
                    if (!s.is_active) next = '<span class="pill neutral">Paused</span>';
                    else if (!due.dueDate && due.dueMeter == null) next = '<span class="pill due">Record first service</span>';
                    else {
                        var txt = [due.dueDate ? niceDate(due.dueDate) : null, due.dueMeter != null ? meterText(due.dueMeter, unit) : null].filter(Boolean).join(' or ');
                        next = '<span class="pill ' + (due.urgency === 'ok' ? 'ok' : due.urgency) + '">' + esc(txt) + '</span>';
                    }
                    return '<td>' + esc(s.name) + '</td><td>' + esc(every) + '</td><td>' + esc(last) + '</td><td>' + next + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="logScheduled" data-id="' + s.id + '">Log service</button> <button class="btn btn-sm" data-act="editSchedule" data-id="' + s.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delSchedule" data-id="' + s.id + '">Delete</button></td>';
                }) +

                depreciationPanel(d) + disposalPanel(d) + companyCarPanel(d) +

                section('Service & repair history', 'addService', d.services, ['Date', 'Type', 'Description', unit === 'none' ? '' : 'Reading', 'Supplier', 'Cost', ''], function (s) {
                    return '<td>' + esc(niceDate(s.service_date)) + '</td><td>' + esc(lab('service_type', s.service_type)) + '</td><td>' + esc(s.description) + partsHtml(s) + '</td>' +
                        '<td class="num">' + esc(unit === 'none' ? '' : meterText(s.meter_reading, unit)) + '</td><td>' + esc(s.supplier_name || '—') + '</td><td class="num">' + esc(s.cost != null ? money.format(s.cost) : '—') + '</td>' +
                        '<td class="row-actions">' + (p2.usesStockton ? '<button class="btn btn-sm" data-act="addPart" data-id="' + s.id + '">+ Part</button> ' : '') +
                        '<button class="btn btn-sm" data-act="editService" data-id="' + s.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delService" data-id="' + s.id + '">Delete</button></td>';
                }) +

                (a.fuel_type && a.fuel_type !== 'none' || d.fuel.length ? section('Fuel', 'addFuel', d.fuel, ['Date', 'Litres', 'Cost', 'Odometer', 'Full', 'Station', ''], function (f) {
                    return '<td>' + esc(niceDate(f.fill_date)) + '</td><td class="num">' + esc(num.format(f.litres)) + '</td><td class="num">' + esc(money.format(f.cost)) + '</td>' +
                        '<td class="num">' + esc(meterText(f.meter_reading, unit)) + '</td><td>' + (f.full_tank ? 'Yes' : 'No') + '</td><td>' + esc(f.station || '—') + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="editFuel" data-id="' + f.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delFuel" data-id="' + f.id + '">Delete</button></td>';
                }, 'L/100 km is worked out between full-tank fills that have an odometer reading.') : '') +

                section('Documents', 'addDocument', d.documents, ['Category', 'Title', 'Added', ''], function (doc) {
                    return '<td>' + esc(lab('doc_category', doc.category)) + '</td><td>' + esc(doc.title) + '</td><td>' + esc(niceDate(doc.created_at)) + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="viewDoc" data-id="' + doc.id + '">Open</button> <button class="btn btn-sm btn-danger" data-act="delDoc" data-id="' + doc.id + '">Remove</button></td>';
                }) +

                (unit !== 'none' ? '<div class="panel"><div class="panel-head"><h3>' + (unit === 'hours' ? 'Hour meter' : 'Odometer') + ' readings</h3><span class="muted small">Latest 50 · fuel and service readings are added automatically</span></div>' +
                    (d.readings.length ? '<div class="table-wrap"><table class="data"><thead><tr><th>Date</th><th class="num">Reading</th><th>From</th><th></th></tr></thead><tbody>' +
                        d.readings.map(function (r) {
                            return '<tr><td>' + esc(niceDate(r.reading_date)) + '</td><td class="num">' + esc(meterText(r.reading, unit)) + '</td><td>' + esc(r.source === 'manual' ? 'Manual' : r.source === 'fuel' ? 'Fuel fill' : 'Service') + '</td>' +
                                '<td class="row-actions">' + (r.source === 'manual' ? '<button class="btn btn-sm btn-danger" data-act="delReading" data-id="' + r.id + '">Delete</button>' : '') + '</td></tr>';
                        }).join('') + '</tbody></table></div>' : '<div class="empty">No readings yet.</div>') + '</div>' : '');

            $('view').innerHTML = html;
            wireAsset(d);
        }).catch(function (err) {
            if (err && err.status === 404) { showStatus('Asset not found in this company.', true); $('view').innerHTML = ''; }
            else handleLoadError(err);
        });
    }

    // ── Phase 2 panels ───────────────────────────────────────────────────────
    function partsHtml(s) {
        if (!s.parts || !s.parts.length) return '';
        return '<div class="small muted" style="margin-top:4px">' + s.parts.map(function (pt) {
            var line = esc(num.format(pt.quantity)) + ' × ' + esc(pt.item_name) + ' (' + esc(money.format(pt.total_cost)) + ')';
            return pt.status === 'returned' ? '<s>' + line + '</s> returned'
                : line + ' <button class="link" data-act="returnPart" data-id="' + pt.id + '">return</button>';
        }).join('<br>') + '</div>';
    }

    var METHOD = { none: 'Not depreciated', straight_line: 'Straight-line', reducing_balance: 'Reducing balance' };
    function fact2(k, v) { return '<div class="fact"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v == null || v === '' ? '—' : v) + '</div></div>'; }

    function depreciationPanel(d) {
        var dep = d.depreciation, a = d.asset;
        if (!dep) return '';
        var canEdit = d.permissions && d.permissions.canPostToLeo;
        var head = '<div class="panel-head"><h3>Depreciation &amp; Ledger Leo</h3>' + (canEdit ? '<button class="btn btn-sm" id="editDep">Set up</button>' : '') + '</div>';
        if (dep.method === 'none' || !dep.method) {
            return '<div class="panel">' + head + '<div class="empty">Not depreciated in the books yet.' + (canEdit ? ' Choose "Set up" to link this asset to Ledger Leo.' : ' An accountant can link it to Ledger Leo.') + '</div></div>';
        }
        var years = function (m) { return (m / 12).toFixed(1).replace('.0', ''); };
        var facts = '<div class="facts">' +
            fact2('Method', METHOD[dep.method] + (dep.method === 'straight_line' ? ' over ' + years(a.useful_life_months) + ' years' : ' at ' + a.reducing_rate_pct + '% a year')) +
            fact2('Cost', money.format(a.purchase_cost || 0)) + fact2('Residual value', money.format(a.residual_value || 0)) +
            fact2('Accumulated depreciation', money.format(dep.accumulated)) + fact2('Carrying value', money.format(dep.carrying)) +
            fact2('Depreciation from', a.depreciation_start_date ? niceDate(a.depreciation_start_date) : '—') +
            (Number(a.opening_accumulated_depreciation) > 0 ? fact2('Opening balance', money.format(a.opening_accumulated_depreciation) + ' at ' + niceDate(a.opening_as_of_date)) : '') +
            '</div>';
        var warn = dep.eligibleReason ? '<div class="note" style="color:#facc15">Not posted to Leo: ' + esc(dep.eligibleReason) + '.</div>'
            : dep.pendingMonths.length ? '<div class="note">' + dep.pendingMonths.length + ' month(s) waiting to be posted (' + esc(dep.pendingMonths[0]) + (dep.pendingMonths.length > 1 ? ' – ' + esc(dep.pendingMonths[dep.pendingMonths.length - 1]) : '') + '). They are posted automatically, oldest first.</div>'
            : '<div class="note">Up to date in Ledger Leo.</div>';
        var rows = dep.rows.length ? '<div class="table-wrap"><table class="data"><thead><tr><th>Month</th><th class="num">Depreciation</th><th class="num">Accumulated</th><th class="num">Carrying value</th><th>Leo</th></tr></thead><tbody>' +
            dep.rows.map(function (r) {
                return '<tr><td>' + esc(r.period) + '</td><td class="num">' + esc(money.format(r.amount)) + '</td><td class="num">' + esc(money.format(r.accumulated)) + '</td><td class="num">' + esc(money.format(r.carrying)) + '</td><td>' +
                    (r.posted ? '<span class="pill ok">Posted</span>' : '<span class="pill upcoming">Waiting</span>') + '</td></tr>';
            }).join('') + '</tbody></table></div><div class="note">Latest 24 months.</div>' : '';
        return '<div class="panel">' + head + facts + warn + rows + '</div>';
    }

    function disposalPanel(d) {
        var a = d.asset;
        if (['disposed', 'sold'].indexOf(a.status) === -1) return '';
        var st = a.disposal_status;
        var label = { posted: '<span class="pill ok">Posted to Leo</span>', pending: '<span class="pill due">Waiting</span>', failed: '<span class="pill expired">Failed</span>', not_linked: '<span class="pill neutral">Not linked to Leo</span>' }[st] || '<span class="pill neutral">Not posted</span>';
        var btn = d.permissions && d.permissions.canPostToLeo && st !== 'posted' && st !== 'not_linked' ? ' <button class="btn btn-sm btn-primary" id="postDisposal">Post disposal now</button>' : '';
        return '<div class="panel"><div class="panel-head"><h3>Disposal</h3><div>' + label + btn + '</div></div>' +
            '<div class="facts">' + fact2(a.status === 'sold' ? 'Sold on' : 'Disposed on', niceDate(a.disposed_date)) + fact2('Proceeds', money.format(a.disposal_amount || 0)) + '</div>' +
            (a.disposal_error ? '<div class="note" style="color:#facc15">' + esc(a.disposal_error) + '</div>' : '') +
            '<div class="note">The disposal journal removes cost and accumulated depreciation and books the profit or loss; the proceeds go to the disposal clearing account (allocate the bank receipt there).</div></div>';
    }

    function companyCarPanel(d) {
        var c = d.companyCar;
        if (!c) return '';
        if (!c.current.length) return '<div class="panel"><div class="panel-head"><h3>Company car benefit (Paytime)</h3></div><div class="empty">No company car benefit in Paytime for ' + esc(d.asset.assigned_name || 'the assigned employee') + ' this month.</div></div>';
        return '<div class="panel"><div class="panel-head"><h3>Company car benefit (Paytime)</h3><span class="muted small">Read only — change it in Paytime</span></div>' +
            c.current.map(function (x) {
                return '<div class="facts">' + fact2('Employee', d.asset.assigned_name) + fact2('Car in Paytime', x.description || '—') + fact2('Determined value', money.format(x.determinedValue)) +
                    fact2('Taxable benefit per month', money.format(x.monthlyValue)) + fact2('PAYE on', x.taxablePercentage + '%' + (x.businessUse80 ? ' (80% business use)' : '')) +
                    fact2('Maintenance plan', x.maintenancePlan ? 'Yes' : 'No') + fact2('Since', x.from) + '</div>';
            }).join('') + '</div>';
    }

    function loadAccounts() {
        if (p2.accounts) return Promise.resolve(p2.accounts);
        return api('GET', '/leo-accounts').then(function (r) { p2.accounts = r.accounts; return r.accounts; });
    }
    function accountOptions(list, filter) {
        var pick = list.filter(filter);
        var rest = list.filter(function (x) { return !filter(x); });
        var fmt = function (x) { return { value: x.id, text: x.code + ' — ' + x.name }; };
        return pick.map(fmt).concat(rest.length ? [{ value: '', text: '── other accounts ──' }] : []).concat(rest.map(fmt));
    }

    function expiryPill(date) {
        if (!date) return '<span class="muted">—</span>';
        var p = date.split('-'), t = new Date(); t.setHours(0, 0, 0, 0);
        var days = Math.round((new Date(+p[0], +p[1] - 1, +p[2]) - t) / 86400000);
        var cls = days < 0 ? 'expired' : days <= 14 ? 'due' : days <= 60 ? 'upcoming' : 'ok';
        return '<span class="pill ' + cls + '">' + esc(niceDate(date)) + '</span>';
    }

    function section(title, addId, rows, headers, rowFn, note) {
        return '<div class="panel"><div class="panel-head"><h3>' + esc(title) + '</h3><button class="btn btn-sm btn-primary" id="' + addId + '">+ Add</button></div>' +
            (rows.length
                ? '<div class="table-wrap"><table class="data"><thead><tr>' + headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
                    rows.map(function (r) { return '<tr>' + rowFn(r) + '</tr>'; }).join('') + '</tbody></table></div>'
                : '<div class="empty">Nothing recorded yet.</div>') +
            (note ? '<div class="note">' + esc(note) + '</div>' : '') + '</div>';
    }

    function wireAsset(d) {
        var a = d.asset, id = a.id, unit = a.meter_unit, today = ctx.today;
        var byId = function (list, rid) { return list.filter(function (x) { return String(x.id) === String(rid); })[0]; };
        var reload = function () { renderAsset(id); };
        var docOptions = d.documents.map(function (x) { return { value: x.id, text: lab('doc_category', x.category) + ': ' + x.title }; });
        var meterLabel = unit === 'hours' ? 'Hour meter' : 'Odometer (km)';

        if ($('editDep')) $('editDep').onclick = function () {
            loadAccounts().then(function (accts) {
                var sarsLife = p2.sars[a.asset_type];
                openForm('Depreciation & Ledger Leo', [
                    { name: 'depreciation_method', label: 'Method', type: 'select', required: true, value: a.depreciation_method && a.depreciation_method !== 'none' ? a.depreciation_method : 'straight_line',
                      options: [{ value: 'straight_line', text: 'Straight-line' }, { value: 'reducing_balance', text: 'Reducing balance' }, { value: 'none', text: 'Not depreciated' }] },
                    { name: 'useful_life_months', label: 'Useful life in months (SARS default for this type: ' + (sarsLife || '—') + ')', type: 'number', value: a.useful_life_months || sarsLife, half: true },
                    { name: 'reducing_rate_pct', label: 'Reducing-balance rate % a year', type: 'number', value: a.reducing_rate_pct, half: true },
                    { name: 'purchase_cost', label: 'Cost (R)', type: 'number', value: a.purchase_cost, half: true },
                    { name: 'residual_value', label: 'Residual value (R)', type: 'number', value: a.residual_value || 0, half: true },
                    { name: 'depreciation_start_date', label: 'Depreciate from (full month)', type: 'date', value: a.depreciation_start_date || a.purchase_date },
                    { name: 'opening_accumulated_depreciation', label: 'Existing asset: accumulated depreciation already in the books (R)', type: 'number', value: a.opening_accumulated_depreciation || 0, half: true },
                    { name: 'opening_as_of_date', label: '… as of (month end)', type: 'date', value: a.opening_as_of_date, half: true },
                    { name: 'leo_asset_account_id', label: 'Leo fixed-asset (cost) account', type: 'select', value: a.leo_asset_account_id,
                      options: accountOptions(accts, function (x) { return x.type === 'asset' && x.reporting_group === 'fixed_assets'; }) },
                    { name: 'leo_accum_account_id', label: 'Leo accumulated depreciation account', type: 'select', value: a.leo_accum_account_id,
                      options: accountOptions(accts, function (x) { return x.type === 'asset' && x.reporting_group === 'accumulated_depreciation'; }) },
                    { name: 'leo_expense_account_id', label: 'Leo depreciation expense account', type: 'select', value: a.leo_expense_account_id,
                      options: accountOptions(accts, function (x) { return x.type === 'expense' && (x.reporting_group === 'depreciation' || x.sub_type === 'depreciation_amort'); }) },
                ], function (v) { return api('PUT', '/assets/' + id, v).then(reload); });
                var note = document.createElement('div');
                note.className = 'note';
                note.textContent = 'Depreciation is posted to Ledger Leo automatically every month (oldest month first). For an asset you already had, enter the accumulated depreciation already in the books — otherwise every month since the start date is posted.';
                $('dialogFields').appendChild(note);
            }).catch(function (err) { alert(errText(err)); });
        };
        if ($('postDisposal')) $('postDisposal').onclick = function () {
            this.disabled = true;
            api('POST', '/assets/' + id + '/disposal/post').then(function (r) {
                if (r.status !== 'posted') alert(r.reason || ('Disposal: ' + r.status));
                reload();
            }).catch(function (err) { alert(errText(err)); reload(); });
        };

        $('editAsset').onclick = function () {
            openForm('Edit asset', assetFields(a, false), function (v) { return api('PUT', '/assets/' + id, v).then(reload); });
        };
        if ($('addReading')) $('addReading').onclick = function () {
            openForm('Record ' + meterLabel.toLowerCase(), [
                { name: 'reading_date', label: 'Date', type: 'date', required: true, value: today, max: today, half: true },
                { name: 'reading', label: meterLabel, type: 'number', required: true, half: true },
                { name: 'note', label: 'Note', type: 'textarea' },
            ], function (v) { return api('POST', '/assets/' + id + '/readings', v).then(reload); });
        };

        var renewalFields = function (r) {
            r = r || {};
            return [
                { name: 'renewal_type', label: 'Type', type: 'select', options: opts('renewal_type'), required: true, value: r.renewal_type },
                { name: 'reference', label: 'Reference / policy / disc number', value: r.reference, half: true },
                { name: 'provider', label: 'Provider / insurer', value: r.provider, half: true },
                { name: 'issue_date', label: 'Issued', type: 'date', value: r.issue_date, half: true },
                { name: 'expiry_date', label: 'Expires', type: 'date', required: true, value: r.expiry_date, half: true },
                { name: 'cost', label: 'Cost (R)', type: 'number', value: r.cost },
                { name: 'document_id', label: 'Document (upload under Documents first)', type: 'select', options: docOptions, value: r.document_id },
                { name: 'note', label: 'Note', type: 'textarea', value: r.note },
            ];
        };
        $('addRenewal').onclick = function () {
            openForm('New licence / roadworthy / insurance', renewalFields(), function (v) { return api('POST', '/assets/' + id + '/renewals', v).then(reload); });
        };

        var scheduleFields = function (s) {
            s = s || {};
            var f = [
                { name: 'name', label: 'Name (e.g. "Major service")', required: true, value: s.name },
                { name: 'interval_months', label: 'Every … months', type: 'number', value: s.interval_months, half: true },
            ];
            if (unit !== 'none') f.push({ name: 'interval_meter', label: 'Every … ' + (unit === 'hours' ? 'hours' : 'km'), type: 'number', value: s.interval_meter, half: true });
            f.push({ name: 'last_service_date', label: 'Last service date (if known)', type: 'date', value: s.last_service_date, max: today, half: true });
            if (unit !== 'none') f.push({ name: 'last_service_meter', label: 'Last service at (' + (unit === 'hours' ? 'hours' : 'km') + ')', type: 'number', value: s.last_service_meter, half: true });
            f.push({ name: 'is_active', label: 'Active', type: 'checkbox', value: s.is_active !== false });
            f.push({ name: 'note', label: 'Note', type: 'textarea', value: s.note });
            return f;
        };
        $('addSchedule').onclick = function () {
            openForm('New service schedule', scheduleFields(), function (v) { return api('POST', '/assets/' + id + '/schedules', v).then(reload); });
        };

        var serviceFields = function (s) {
            s = s || {};
            var f = [
                { name: 'service_date', label: 'Date', type: 'date', required: true, value: s.service_date || today, max: today, half: true },
                { name: 'service_type', label: 'Type', type: 'select', options: opts('service_type'), required: true, value: s.service_type || 'scheduled', half: true },
                { name: 'schedule_id', label: 'Counts for schedule', type: 'select', options: d.schedules.map(function (x) { return { value: x.id, text: x.name }; }), value: s.schedule_id },
                { name: 'description', label: 'What was done', type: 'textarea', required: true, value: s.description },
            ];
            if (unit !== 'none') f.push({ name: 'meter_reading', label: meterLabel, type: 'number', value: s.meter_reading, half: true });
            f.push({ name: 'cost', label: 'Cost (R)', type: 'number', value: s.cost, half: true });
            f.push({ name: 'supplier_name', label: 'Workshop / supplier', value: s.supplier_name, half: true });
            f.push({ name: 'invoice_reference', label: 'Invoice number', value: s.invoice_reference, half: true });
            f.push({ name: 'document_id', label: 'Invoice / job card (upload under Documents first)', type: 'select', options: docOptions, value: s.document_id });
            return f;
        };
        $('addService').onclick = function () {
            openForm('Log service or repair', serviceFields(), function (v) { return api('POST', '/assets/' + id + '/services', v).then(reload); });
        };

        var fuelFields = function (f) {
            f = f || {};
            var out = [
                { name: 'fill_date', label: 'Date', type: 'date', required: true, value: f.fill_date || today, max: today, half: true },
                { name: 'litres', label: 'Litres', type: 'number', required: true, value: f.litres, half: true },
                { name: 'cost', label: 'Cost (R)', type: 'number', required: true, value: f.cost, half: true },
            ];
            if (unit !== 'none') out.push({ name: 'meter_reading', label: meterLabel, type: 'number', value: f.meter_reading, half: true });
            out.push({ name: 'full_tank', label: 'Filled to full', type: 'checkbox', value: f.full_tank !== false });
            out.push({ name: 'station', label: 'Station', value: f.station, half: true });
            out.push({ name: 'driver_employee_id', label: 'Driver', type: 'select', options: employeeOptions(), value: f.driver_employee_id != null ? f.driver_employee_id : a.assigned_employee_id, half: true });
            out.push({ name: 'note', label: 'Note', type: 'textarea', value: f.note });
            return out;
        };
        if ($('addFuel')) $('addFuel').onclick = function () {
            openForm('Add fuel fill', fuelFields(), function (v) { return api('POST', '/assets/' + id + '/fuel', v).then(reload); });
        };

        $('addDocument').onclick = function () {
            openForm('Upload document', [
                { name: 'file', label: 'File (PDF, Word or photo, max 15 MB)', type: 'file', required: true },
                { name: 'category', label: 'Category', type: 'select', required: true, options: opts('doc_category') },
                { name: 'title', label: 'Title', required: true },
                { name: 'note', label: 'Note', type: 'textarea' },
            ], function (v) {
                var fd = new FormData();
                Object.keys(v).forEach(function (k) { if (v[k] != null) fd.append(k, v[k]); });
                return api('POST', '/assets/' + id + '/documents', fd, true).then(reload);
            });
        };

        var del = function (msg, path) {
            if (confirm(msg)) api('DELETE', path).then(reload).catch(function (err) { alert(errText(err)); });
        };
        $('view').onclick = function (ev) {
            var btn = ev.target.closest('button[data-act]');
            if (!btn) return;
            var rid = btn.getAttribute('data-id'), act = btn.getAttribute('data-act');
            if (act === 'editRenewal') openForm('Edit', renewalFields(byId(d.renewals, rid)), function (v) { return api('PUT', '/renewals/' + rid, v).then(reload); });
            else if (act === 'delRenewal') del('Delete this record?', '/renewals/' + rid);
            else if (act === 'editSchedule') openForm('Edit schedule', scheduleFields(byId(d.schedules, rid)), function (v) { return api('PUT', '/schedules/' + rid, v).then(reload); });
            else if (act === 'delSchedule') del('Delete this schedule? Logged services stay in the history.', '/schedules/' + rid);
            else if (act === 'logScheduled') openForm('Log service', serviceFields({ schedule_id: +rid, service_type: 'scheduled', description: (byId(d.schedules, rid) || {}).name }), function (v) { return api('POST', '/assets/' + id + '/services', v).then(reload); });
            else if (act === 'editService') openForm('Edit service', serviceFields(byId(d.services, rid)), function (v) { return api('PUT', '/services/' + rid, v).then(reload); });
            else if (act === 'delService') del('Delete this service entry?', '/services/' + rid);
            else if (act === 'editFuel') openForm('Edit fuel fill', fuelFields(byId(d.fuel, rid)), function (v) { return api('PUT', '/fuel/' + rid, v).then(reload); });
            else if (act === 'delFuel') del('Delete this fuel fill?', '/fuel/' + rid);
            else if (act === 'delReading') del('Delete this reading?', '/readings/' + rid);
            else if (act === 'delDoc') del('Remove this document? It is kept in the archive but no longer shown.', '/documents/' + rid);
            else if (act === 'returnPart') { if (confirm('Return this part to stock?')) api('POST', '/parts/' + rid + '/return').then(reload).catch(function (err) { alert(errText(err)); }); }
            else if (act === 'addPart') {
                api('GET', '/stock-items').then(function (r) {
                    if (!r.items.length) { alert('No active stock items in Stockton.'); return; }
                    openForm('Draw a part from stock', [
                        { name: 'inventory_item_id', label: 'Stock item', type: 'select', required: true,
                          options: r.items.map(function (x) { return { value: x.id, text: x.name + (x.sku ? ' (' + x.sku + ')' : '') + ' — ' + num.format(x.current_stock) + ' in stock @ ' + money.format(x.unit_cost) }; }) },
                        { name: 'quantity', label: 'Quantity', type: 'number', required: true, value: 1 },
                    ], function (v) { return api('POST', '/services/' + rid + '/parts', v).then(reload); });
                }).catch(function (err) { alert(errText(err)); });
            }

            else if (act === 'viewDoc') {
                var w = window.open('', '_blank');
                api('GET', '/documents/' + rid + '/url').then(function (r) {
                    if (w) { w.opener = null; w.location.href = r.url; } else location.href = r.url;
                }).catch(function (err) { if (w) w.close(); alert(errText(err)); });
            }
        };
    }

    // ── Depreciation tab ─────────────────────────────────────────────────────
    function renderDepreciation() {
        if (!p2.perms.canPostToLeo) { showStatus('Only an accountant, owner or administrator can see depreciation runs.', true); $('view').innerHTML = ''; return; }
        showStatus('Loading…');
        api('GET', '/depreciation').then(function (st) {
            showStatus('');
            var runRows = st.runs.map(function (r) {
                var cls = { posted: 'ok', failed: 'expired', running: 'due', reversed: 'neutral', cancelled: 'neutral', empty: 'neutral' }[r.status] || 'neutral';
                return '<tr><td>' + esc(r.period_key) + '</td><td><span class="pill ' + cls + '">' + esc(r.status) + '</span></td><td class="num">' + esc(money.format(r.total)) + '</td><td class="num">' + esc(r.asset_count) + '</td><td>' +
                    esc(r.triggered_by === 'scheduler' ? 'Automatic' : 'Manual') + '</td><td class="muted small">' + esc(r.error || (r.journal_id ? 'Journal #' + r.journal_id : '')) + '</td><td class="row-actions">' +
                    (r.status === 'failed' ? '<button class="btn btn-sm" data-retry="' + r.id + '">Retry</button>' : '') + '</td></tr>';
            }).join('');
            var unlinked = st.notLinked.map(function (u) { return '<tr class="clickable" data-asset="' + u.assetId + '"><td>' + esc(u.name) + '</td><td class="muted">' + esc(u.reason) + '</td></tr>'; }).join('');
            $('view').innerHTML =
                '<div class="section-head"><h2>Depreciation in Ledger Leo</h2></div>' +
                '<div class="panel"><div class="panel-head"><h3>' + (st.oldestPending ? st.pending.length + ' month(s) waiting' : 'Up to date') + '</h3>' +
                (st.oldestPending ? '<button class="btn btn-primary" id="runNext">Post ' + esc(st.oldestPending) + ' now</button>' : '') + '</div>' +
                '<div class="note">Completed months up to ' + esc(st.through) + ' are posted automatically every hour, oldest first' + (p2.settings && p2.settings.auto_depreciation === false ? ' — automatic posting is switched OFF in Settings' : '') + '. One journal per month: Dr depreciation, Cr accumulated depreciation, one line pair per asset.</div></div>' +
                '<div class="panel"><div class="panel-head"><h3>Runs</h3></div>' + (runRows ? '<div class="table-wrap"><table class="data"><thead><tr><th>Month</th><th>Status</th><th class="num">Total</th><th class="num">Assets</th><th>By</th><th>Detail</th><th></th></tr></thead><tbody>' + runRows + '</tbody></table></div>' : '<div class="empty">No runs yet.</div>') +
                '<div class="note">A run reversed in Leo shows as "reversed" and that month can be posted again.</div></div>' +
                (unlinked ? '<div class="panel"><div class="panel-head"><h3>Assets not posted to Leo</h3></div><table class="data"><tbody>' + unlinked + '</tbody></table></div>' : '');
            wireRows();
            if ($('runNext')) $('runNext').onclick = function () {
                this.disabled = true;
                api('POST', '/depreciation/run', { period: st.oldestPending }).then(renderDepreciation).catch(function (err) { alert(errText(err)); renderDepreciation(); });
            };
            Array.prototype.forEach.call(document.querySelectorAll('button[data-retry]'), function (b) {
                b.onclick = function () { b.disabled = true; api('POST', '/depreciation/runs/' + b.getAttribute('data-retry') + '/retry').then(renderDepreciation).catch(function (err) { alert(errText(err)); renderDepreciation(); }); };
            });
        }).catch(handleLoadError);
    }

    // ── Settings tab ─────────────────────────────────────────────────────────
    function renderSettings() {
        showStatus('Loading…');
        api('GET', '/settings').then(function (r) {
            showStatus('');
            p2.settings = r.settings;
            var st = r.settings, canLeo = r.permissions.canPostToLeo, canOwner = r.permissions.isOwner || canLeo;
            var accName = function (idv) { var x = (p2.accounts || []).filter(function (a) { return a.id === idv; })[0]; return x ? x.code + ' — ' + x.name : (idv ? 'Account #' + idv : 'not chosen'); };
            var draw = function () {
                $('view').innerHTML = '<div class="section-head"><h2>Settings</h2></div>' +
                    '<div class="panel"><div class="panel-head"><h3>Ledger Leo</h3>' + (canLeo ? '<button class="btn btn-sm" id="editLeo">Edit</button>' : '') + '</div><div class="facts">' +
                    fact2('Post depreciation automatically', st.auto_depreciation ? 'Yes, every month' : 'No — post from the Depreciation tab') +
                    fact2('Disposal clearing account', accName(st.disposal_clearing_account_id)) + fact2('Profit / loss on disposal account', accName(st.disposal_gain_loss_account_id)) +
                    '</div><div class="note">The clearing account receives the sale proceeds in the disposal journal — allocate the bank receipt of the sale to the same account so it nets to zero.</div></div>' +
                    '<div class="panel"><div class="panel-head"><h3>Expiry reminder e-mails</h3>' + (canOwner ? '<span><button class="btn btn-sm" id="previewRem">Preview</button> <button class="btn btn-sm" id="editRem">Edit</button></span>' : '') + '</div><div class="facts">' +
                    fact2('Daily e-mail', st.reminders_enabled ? 'On (from 07:00)' : 'Off') +
                    fact2('Send to', (st.reminder_recipients && st.reminder_recipients.length) ? st.reminder_recipients.join(', ') : 'Owners and administrators of this company') +
                    '</div><div class="note">One e-mail a day when something has expired or is due within 14 days: licence discs, roadworthy, insurance, services, and HR documents, training, contracts and probation. Disciplinary records are never e-mailed.</div></div>' +
                    '<div class="panel"><div class="panel-head"><h3>SARS wear-and-tear defaults</h3></div><div class="facts">' +
                    Object.keys(r.sarsDefaultLifeMonths).map(function (k) { return fact2(lab('asset_type', k), (r.sarsDefaultLifeMonths[k] / 12).toFixed(1).replace('.0', '') + ' years'); }).join('') +
                    '</div><div class="note">Suggested useful lives only — confirm with your accountant. Each asset can use its own.</div></div>';
                if ($('editLeo')) $('editLeo').onclick = function () {
                    loadAccounts().then(function (accts) {
                        openForm('Ledger Leo settings', [
                            { name: 'auto_depreciation', label: 'Post depreciation automatically every month', type: 'checkbox', value: st.auto_depreciation },
                            { name: 'disposal_clearing_account_id', label: 'Disposal clearing account', type: 'select', value: st.disposal_clearing_account_id, options: accountOptions(accts, function (x) { return /clearing|suspense|disposal/i.test(x.name); }) },
                            { name: 'disposal_gain_loss_account_id', label: 'Profit / loss on disposal account', type: 'select', value: st.disposal_gain_loss_account_id, options: accountOptions(accts, function (x) { return /disposal|profit|loss/i.test(x.name) && (x.type === 'income' || x.type === 'expense'); }) },
                        ], function (v) { return api('PUT', '/settings', v).then(renderSettings); });
                    }).catch(function (err) { alert(errText(err)); });
                };
                if ($('editRem')) $('editRem').onclick = function () {
                    openForm('Expiry reminder e-mails', [
                        { name: 'reminders_enabled', label: 'Send a daily reminder e-mail', type: 'checkbox', value: st.reminders_enabled },
                        { name: 'reminder_recipients', label: 'Send to (e-mail addresses, comma separated — empty = owners and administrators)', type: 'textarea', value: (st.reminder_recipients || []).join(', ') },
                    ], function (v) { return api('PUT', '/settings', v).then(renderSettings); });
                };
                if ($('previewRem')) $('previewRem').onclick = function () {
                    var w = window.open('', '_blank');
                    api('POST', '/reminders/preview').then(function (pv) {
                        if (pv.status !== 'dry_run') {
                            if (w) w.close();
                            alert({ nothing_due: 'Nothing has expired or is due within 14 days — no e-mail would go out today.', no_recipients: 'No recipients: add e-mail addresses or give the owner an e-mail address.' }[pv.status] || pv.status);
                            return;
                        }
                        if (w) { w.document.write('<p style="font-family:Arial"><b>To:</b> ' + pv.recipients.map(esc).join(', ') + '<br><b>Subject:</b> ' + esc(pv.subject) + '</p><hr>' + pv.html); w.document.close(); }
                    }).catch(function (err) { if (w) w.close(); alert(errText(err)); });
                };
            };
            if (canLeo) loadAccounts().then(draw, draw); else draw();
        }).catch(handleLoadError);
    }

    // ── Boot ─────────────────────────────────────────────────────────────────
    function boot() {
        if (!getToken()) { showStatus('Open Assets from the Eco dashboard to sign in.', true); return; }
        api('GET', '/context').then(function (c) {
            ctx = c;
            $('companyName').textContent = c.company.name || '';
            return api('GET', '/settings').then(function (r) {
                p2.settings = r.settings; p2.sars = r.sarsDefaultLifeMonths; p2.perms = r.permissions; p2.usesStockton = r.usesStockton;
                $('tabDep').hidden = !r.permissions.canPostToLeo;
            }).catch(function () { /* Phase 2 extras stay hidden */ }).then(function () {
                window.addEventListener('hashchange', route);
                route();
            });
        }).catch(handleLoadError);

    }
    boot();
})();
