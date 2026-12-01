/* ============================================================================
 * HR — Phase 1 single-page app
 * ============================================================================
 * Browser storage: ONLY the auth token is read ('hr_token', written by the Eco
 * dashboard's SSO launch). Every record comes from /api/hr and is saved there
 * (SQL tables) — nothing is stored in the browser (CLAUDE.md Part D).
 *
 * Employee details, pay and leave belong to Paytime and are shown read-only.
 * ========================================================================== */
(function () {
    'use strict';

    var TOKEN_KEY = 'hr_token';
    var ctx = null;              // /api/hr/context
    var employeesCache = null;   // in memory only, cleared on every write

    var LABELS = {
        contract_type: { permanent: 'Permanent', fixed_term: 'Fixed term', part_time: 'Part time', temporary: 'Temporary', internship: 'Internship', contractor: 'Contractor' },
        contract_status: { draft: 'Draft', active: 'Active', ended: 'Ended' },
        doc_category: { id_document: 'ID / passport', contract: 'Contract', work_permit: 'Work permit', drivers_licence: "Driver's licence", prdp: 'PrDP', qualification: 'Qualification', certificate: 'Certificate', medical: 'Medical', disciplinary: 'Disciplinary', other: 'Other' },
        disc_category: { misconduct: 'Misconduct', poor_performance: 'Poor performance', absenteeism: 'Absenteeism', late_coming: 'Late coming', insubordination: 'Insubordination', dishonesty: 'Dishonesty', safety: 'Safety', other: 'Other' },
        disc_action: { counselling: 'Counselling', verbal_warning: 'Verbal warning', written_warning: 'Written warning', final_written_warning: 'Final written warning', suspension: 'Suspension', dismissal: 'Dismissal', no_action: 'No action', pending: 'Pending' },
        disc_status: { open: 'Open', closed: 'Closed', withdrawn: 'Withdrawn' },
        kind: { document: 'Document', training: 'Training', contract: 'Contract', probation: 'Probation', warning: 'Warning' },
    };

    function $(id) { return document.getElementById(id); }
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function label(group, key) { return (LABELS[group] && LABELS[group][key]) || key || ''; }
    function niceDate(s) {
        if (!s) return '—';
        var p = String(s).slice(0, 10).split('-');
        return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    function getToken() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
    function optionsOf(group, allowed) {
        return Object.keys(LABELS[group]).filter(function (k) { return !allowed || allowed.indexOf(k) !== -1; })
            .map(function (k) { return { value: k, text: LABELS[group][k] }; });
    }

    // ── API ──────────────────────────────────────────────────────────────────
    function api(method, path, body, isForm) {
        var token = getToken();
        if (!token) return Promise.reject({ status: 401, body: {} });
        var opts = { method: method, headers: { 'Authorization': 'Bearer ' + token } };
        if (body && isForm) opts.body = body;
        else if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
        return fetch('/api/hr' + path, opts).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
                if (!res.ok) return Promise.reject({ status: res.status, body: data });
                return data;
            });
        });
    }
    function errText(err) {
        return (err && err.body && (err.body.error || err.body.message)) || 'Something went wrong. Please try again.';
    }
    function showStatus(msg, isError) {
        var el = $('status');
        el.textContent = msg || '';
        el.className = 'status' + (isError ? ' error' : '');
        el.hidden = !msg;
    }
    function handleLoadError(err) {
        if (err && err.status === 401) showStatus('Your session has expired. Open HR again from the Eco dashboard.', true);
        else if (err && err.status === 403) showStatus(errText(err), true);
        else showStatus(errText(err), true);
    }

    // ── Dialog (generic form) ────────────────────────────────────────────────
    // field: { name, label, type: text|textarea|date|number|select|file, options, required, value, half }
    function openForm(title, fields, onSubmit) {
        $('dialogTitle').textContent = title;
        $('dialogError').hidden = true;
        var html = '';
        var pendingHalf = null;
        function fieldHtml(f) {
            var req = f.required ? ' required' : '';
            var v = f.value == null ? '' : f.value;
            var input;
            if (f.type === 'textarea') input = '<textarea name="' + f.name + '"' + req + '>' + esc(v) + '</textarea>';
            else if (f.type === 'select') {
                input = '<select name="' + f.name + '"' + req + '>' + (f.required ? '' : '<option value="">—</option>') +
                    f.options.map(function (o) { return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(v) ? ' selected' : '') + '>' + esc(o.text) + '</option>'; }).join('') + '</select>';
            } else if (f.type === 'file') input = '<input type="file" name="' + f.name + '"' + req + ' accept=".pdf,.jpg,.jpeg,.png,.heic,.heif,.webp,.doc,.docx">';
            else input = '<input type="' + (f.type || 'text') + '" name="' + f.name + '" value="' + esc(v) + '"' + req + (f.type === 'number' ? ' step="any" min="0"' : '') + '>';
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

        var dlg = $('formDialog');
        var form = $('dialogForm');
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
                values[f.name] = f.type === 'file' ? el.files[0] : (String(el.value).trim() === '' ? null : el.value);
            });
            $('dialogSave').disabled = true;
            Promise.resolve(onSubmit(values)).then(function () {
                dlg.close();
            }).catch(function (err) {
                $('dialogError').textContent = errText(err);
                $('dialogError').hidden = false;
            }).then(function () { $('dialogSave').disabled = false; });
        };
        $('dialogCancel').onclick = function () { dlg.close(); };
        dlg.showModal();
    }

    // ── Router ───────────────────────────────────────────────────────────────
    function route() {
        var hash = location.hash || '#/';
        var m = hash.match(/^#\/employee\/(\d+)/);
        var tab = m ? 'employees' : (hash.indexOf('#/employees') === 0 ? 'employees' : 'overview');
        Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (a) {
            a.classList.toggle('active', a.getAttribute('data-tab') === tab);
        });
        if (m) return renderEmployee(+m[1]);
        if (tab === 'employees') return renderEmployees();
        return renderOverview();
    }

    // ── Overview ─────────────────────────────────────────────────────────────
    function renderOverview() {
        showStatus('Loading…');
        api('GET', '/attention?days=60').then(function (data) {
            showStatus('');
            var kpi = function (labelText, value, color) {
                return '<div class="kpi" style="--kpi-color:' + color + '"><div class="kpi-label">' + esc(labelText) + '</div><div class="kpi-value">' + esc(value) + '</div></div>';
            };
            var rows = data.items.map(function (i) {
                var when = i.daysLeft < 0 ? Math.abs(i.daysLeft) + ' days ago' : (i.daysLeft === 0 ? 'today' : 'in ' + i.daysLeft + ' days');
                return '<tr class="clickable" data-emp="' + i.employeeId + '">' +
                    '<td><span class="pill ' + i.urgency + '">' + esc(i.urgency === 'expired' ? 'Expired' : i.urgency === 'due' ? 'Due soon' : 'Upcoming') + '</span></td>' +
                    '<td>' + esc(i.employeeName || '—') + '</td>' +
                    '<td>' + esc(label('kind', i.kind)) + '</td>' +
                    '<td>' + esc(i.title) + '</td>' +
                    '<td class="num">' + esc(niceDate(i.date)) + '</td>' +
                    '<td class="num muted">' + esc(when) + '</td></tr>';
            }).join('');
            $('view').innerHTML =
                '<div class="kpi-grid">' +
                    kpi('Active employees', data.headcount, '#a78bfa') +
                    kpi('Expired', data.counts.expired, '#f87171') +
                    kpi('Due within 14 days', data.counts.due, '#facc15') +
                    kpi('Upcoming (60 days)', data.counts.upcoming, '#38bdf8') +
                '</div>' +
                '<div class="panel"><div class="panel-head"><h3>Needs attention</h3><span class="muted small">Documents, training, contracts, probation' + (ctx.user.canDisciplinary ? ' and warnings' : '') + ' — next 60 days</span></div>' +
                (rows ? '<div class="table-wrap"><table class="data"><thead><tr><th>Status</th><th>Employee</th><th>Type</th><th>What</th><th class="num">Date</th><th class="num">When</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
                      : '<div class="empty">Nothing expires or ends in the next 60 days.</div>') +
                '</div>';
            Array.prototype.forEach.call(document.querySelectorAll('tr[data-emp]'), function (tr) {
                tr.onclick = function () { location.hash = '#/employee/' + tr.getAttribute('data-emp'); };
            });
        }).catch(handleLoadError);
    }

    // ── Employees list ───────────────────────────────────────────────────────
    function loadEmployees(includeInactive) {
        if (employeesCache && employeesCache.includeInactive === includeInactive) return Promise.resolve(employeesCache.list);
        return api('GET', '/employees' + (includeInactive ? '?includeInactive=true' : '')).then(function (d) {
            employeesCache = { includeInactive: includeInactive, list: d.employees };
            return d.employees;
        });
    }

    var listState = { search: '', includeInactive: false };
    function renderEmployees() {
        showStatus('Loading…');
        loadEmployees(listState.includeInactive).then(function (list) {
            showStatus('');
            $('view').innerHTML =
                '<div class="section-head"><h2>Employees</h2><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
                    '<label class="small" style="margin:0;display:inline-flex;gap:6px;align-items:center"><input type="checkbox" id="incInactive"' + (listState.includeInactive ? ' checked' : '') + '> Show former employees</label>' +
                    '<input type="search" class="search" id="empSearch" placeholder="Search name, code, department…" value="' + esc(listState.search) + '">' +
                '</div></div>' +
                '<div class="panel"><div class="table-wrap" id="empTable"></div>' +
                '<div class="note">New employees are added in Paytime — they appear here automatically.</div></div>';
            var draw = function () {
                var q = listState.search.toLowerCase();
                var rows = list.filter(function (e) {
                    return !q || [e.name, e.employee_code, e.department, e.job_title, e.position].join(' ').toLowerCase().indexOf(q) !== -1;
                }).map(function (e) {
                    return '<tr class="clickable" data-emp="' + e.id + '">' +
                        '<td>' + esc(e.name) + (e.is_active ? '' : ' <span class="pill neutral">Former</span>') + '</td>' +
                        '<td class="muted">' + esc(e.employee_code || '') + '</td>' +
                        '<td>' + esc(e.job_title || e.position || '—') + '</td>' +
                        '<td>' + esc(e.department || '—') + '</td>' +
                        '<td class="num">' + esc(niceDate(e.hire_date)) + '</td>' +
                        '<td class="num">' + esc(e.documentCount) + '</td></tr>';
                }).join('');
                $('empTable').innerHTML = rows
                    ? '<table class="data"><thead><tr><th>Name</th><th>Code</th><th>Job title</th><th>Department</th><th class="num">Started</th><th class="num">Documents</th></tr></thead><tbody>' + rows + '</tbody></table>'
                    : '<div class="empty">' + (list.length ? 'No employee matches your search.' : 'No employees yet. Add them in Paytime.') + '</div>';
                Array.prototype.forEach.call(document.querySelectorAll('tr[data-emp]'), function (tr) {
                    tr.onclick = function () { location.hash = '#/employee/' + tr.getAttribute('data-emp'); };
                });
            };
            $('empSearch').oninput = function () { listState.search = this.value; draw(); };
            $('incInactive').onchange = function () { listState.includeInactive = this.checked; renderEmployees(); };
            draw();
        }).catch(handleLoadError);
    }

    // ── Employee detail ──────────────────────────────────────────────────────
    function renderEmployee(id) {
        showStatus('Loading…');
        api('GET', '/employees/' + id).then(function (d) {
            showStatus('');
            var e = d.employee, p = d.profile || {};
            var fact = function (k, v) { return '<div class="fact"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v || '—') + '</div></div>'; };

            var html =
                '<div class="person-head"><div><a href="#/employees" class="link small">&larr; All employees</a>' +
                '<h2>' + esc(e.name) + '</h2><div class="muted">' + esc([e.job_title || e.position, e.department].filter(Boolean).join(' · ') || '') +
                (e.is_active ? '' : ' <span class="pill neutral">Former employee</span>') + '</div></div></div>' +

                '<div class="grid-2">' +
                '<div class="panel"><div class="panel-head"><h3>Employee details</h3><span class="muted small">From Paytime</span></div><div class="facts">' +
                    fact('Employee code', e.employee_code) + fact('ID / passport', e.id_number) + fact('Date of birth', e.date_of_birth ? niceDate(e.date_of_birth) : '') +
                    fact('Email', e.email) + fact('Phone', e.phone) + fact('Started', e.hire_date ? niceDate(e.hire_date) : '') +
                    fact('Employment type', e.employment_type) + (e.termination_date ? fact('Left', niceDate(e.termination_date)) : '') +
                '</div><div class="note">Change these details in Paytime.</div></div>' +

                '<div class="panel"><div class="panel-head"><h3>HR profile</h3><button class="btn btn-sm" id="editProfile">Edit</button></div><div class="facts">' +
                    fact('Emergency contact', [p.emergency_contact_name, p.emergency_contact_relation ? '(' + p.emergency_contact_relation + ')' : ''].filter(Boolean).join(' ')) +
                    fact('Emergency phone', p.emergency_contact_phone) + fact('Manager', p.manager_name) +
                    fact('Probation ends', p.probation_end_date ? niceDate(p.probation_end_date) : '') +
                '</div>' + (p.notes ? '<div class="note">' + esc(p.notes) + '</div>' : '') + '</div>' +
                '</div><div style="height:14px"></div>' +

                section('Contracts', 'addContract', d.contracts, ['Type', 'Job title', 'Start', 'End', 'Status', ''], function (c) {
                    return '<td>' + esc(label('contract_type', c.contract_type)) + '</td><td>' + esc(c.job_title || '—') + '</td>' +
                        '<td>' + esc(niceDate(c.start_date)) + '</td><td>' + esc(niceDate(c.end_date)) + '</td>' +
                        '<td><span class="pill ' + (c.status === 'active' ? 'ok' : 'neutral') + '">' + esc(label('contract_status', c.status)) + '</span></td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="editContract" data-id="' + c.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delContract" data-id="' + c.id + '">Delete</button></td>';
                }) +

                section('Documents', 'addDocument', d.documents, ['Category', 'Title', 'Issued', 'Expires', ''], function (doc) {
                    return '<td>' + esc(label('doc_category', doc.category)) + '</td><td>' + esc(doc.title) + '</td>' +
                        '<td>' + esc(niceDate(doc.issue_date)) + '</td><td>' + expiryPill(doc.expiry_date) + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="viewDoc" data-id="' + doc.id + '">Open</button> <button class="btn btn-sm" data-act="editDoc" data-id="' + doc.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delDoc" data-id="' + doc.id + '">Remove</button></td>';
                }) +

                section('Training & certificates', 'addTraining', d.training, ['Course', 'Provider', 'Completed', 'Expires', ''], function (t) {
                    return '<td>' + esc(t.course_name) + '</td><td>' + esc(t.provider || '—') + '</td>' +
                        '<td>' + esc(niceDate(t.completed_date)) + '</td><td>' + expiryPill(t.expiry_date) + '</td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="editTraining" data-id="' + t.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-act="delTraining" data-id="' + t.id + '">Delete</button></td>';
                }) +

                (d.disciplinary ? section('Disciplinary', 'addDisc', d.disciplinary, ['Date', 'Category', 'Action', 'Valid until', 'Status', ''], function (r) {
                    return '<td>' + esc(niceDate(r.incident_date)) + '</td><td>' + esc(label('disc_category', r.category)) + '</td>' +
                        '<td>' + esc(label('disc_action', r.action)) + '</td><td>' + esc(niceDate(r.valid_until)) + '</td>' +
                        '<td><span class="pill ' + (r.status === 'open' ? 'due' : 'neutral') + '">' + esc(label('disc_status', r.status)) + '</span></td>' +
                        '<td class="row-actions"><button class="btn btn-sm" data-act="editDisc" data-id="' + r.id + '">Open</button></td>';
                }, 'restricted', 'Only the owner and administrators can see this.') : '') +

                leaveSection(d.leave);

            $('view').innerHTML = html;
            wireEmployee(d);
        }).catch(function (err) {
            if (err && err.status === 404) { showStatus('Employee not found in this company.', true); $('view').innerHTML = ''; }
            else handleLoadError(err);
        });
    }

    function expiryPill(date) {
        if (!date) return '<span class="muted">—</span>';
        var p = date.split('-');
        var t = new Date(); t.setHours(0, 0, 0, 0);
        var days = Math.round((new Date(+p[0], +p[1] - 1, +p[2]) - t) / 86400000);
        var cls = days < 0 ? 'expired' : days <= 14 ? 'due' : days <= 60 ? 'upcoming' : 'ok';
        return '<span class="pill ' + cls + '">' + esc(niceDate(date)) + '</span>';
    }

    function section(title, addId, rows, headers, rowFn, extraClass, note) {
        return '<div class="panel ' + (extraClass || '') + '"><div class="panel-head"><h3>' + esc(title) + '</h3><button class="btn btn-sm btn-primary" id="' + addId + '">+ Add</button></div>' +
            (rows.length
                ? '<div class="table-wrap"><table class="data"><thead><tr>' + headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
                    rows.map(function (r) { return '<tr>' + rowFn(r) + '</tr>'; }).join('') + '</tbody></table></div>'
                : '<div class="empty">Nothing recorded yet.</div>') +
            (note ? '<div class="note">' + esc(note) + '</div>' : '') + '</div>';
    }

    function leaveSection(leave) {
        var bal = leave.balances.map(function (b) {
            return '<div class="fact"><div class="k">' + esc(b.leave_type) + ' leave (' + esc(b.year) + ')</div><div class="v">' + esc(Number(b.balance).toFixed(1)) + ' days left' +
                (b.annual_entitlement != null ? ' <span class="muted small">of ' + esc(b.annual_entitlement) + '</span>' : '') + '</div></div>';
        }).join('');
        var recs = leave.records.slice(0, 10).map(function (r) {
            return '<tr><td>' + esc(r.leave_type) + '</td><td>' + esc(niceDate(r.start_date)) + '</td><td>' + esc(niceDate(r.end_date)) + '</td><td class="num">' + esc(r.days_taken) + '</td><td>' + esc(r.status || '') + '</td></tr>';
        }).join('');
        return '<div class="panel"><div class="panel-head"><h3>Leave</h3><span class="muted small">From Paytime — capture leave in Paytime</span></div>' +
            (bal ? '<div class="facts" style="margin-bottom:12px">' + bal + '</div>' : '') +
            (recs ? '<div class="table-wrap"><table class="data"><thead><tr><th>Type</th><th>From</th><th>To</th><th class="num">Days</th><th>Status</th></tr></thead><tbody>' + recs + '</tbody></table></div>'
                  : '<div class="empty">No leave recorded.</div>') + '</div>';
    }

    function refresh(id) { employeesCache = null; renderEmployee(id); }

    function wireEmployee(d) {
        var id = d.employee.id;
        var byId = function (list, rid) { return list.filter(function (x) { return String(x.id) === String(rid); })[0]; };

        $('editProfile').onclick = function () {
            loadEmployees(true).then(function (all) {
                var p = d.profile || {};
                openForm('HR profile — ' + d.employee.name, [
                    { name: 'emergency_contact_name', label: 'Emergency contact name', value: p.emergency_contact_name },
                    { name: 'emergency_contact_relation', label: 'Relationship', value: p.emergency_contact_relation, half: true },
                    { name: 'emergency_contact_phone', label: 'Emergency phone', value: p.emergency_contact_phone, half: true },
                    { name: 'manager_employee_id', label: 'Manager', type: 'select', value: p.manager_employee_id,
                      options: all.filter(function (x) { return x.id !== id && x.is_active; }).map(function (x) { return { value: x.id, text: x.name }; }) },
                    { name: 'probation_end_date', label: 'Probation ends', type: 'date', value: p.probation_end_date },
                    { name: 'notes', label: 'Notes', type: 'textarea', value: p.notes },
                ], function (v) {
                    return api('PUT', '/employees/' + id + '/profile', v).then(function () { refresh(id); });
                });
            }).catch(function (err) { alert(errText(err)); });
        };

        var docOptions = d.documents.map(function (x) { return { value: x.id, text: label('doc_category', x.category) + ': ' + x.title }; });

        var contractFields = function (c) {
            c = c || {};
            return [
                { name: 'contract_type', label: 'Contract type', type: 'select', options: optionsOf('contract_type'), required: true, value: c.contract_type, half: true },
                { name: 'status', label: 'Status', type: 'select', options: optionsOf('contract_status'), required: true, value: c.status || 'active', half: true },
                { name: 'job_title', label: 'Job title', value: c.job_title != null ? c.job_title : (d.employee.job_title || d.employee.position) },
                { name: 'start_date', label: 'Start date', type: 'date', required: true, value: c.start_date, half: true },
                { name: 'end_date', label: 'End date (required for fixed term)', type: 'date', value: c.end_date, half: true },
                { name: 'hours_per_week', label: 'Hours per week', type: 'number', value: c.hours_per_week, half: true },
                { name: 'notice_period_days', label: 'Notice period (days)', type: 'number', value: c.notice_period_days, half: true },
                { name: 'document_id', label: 'Signed copy (upload under Documents first)', type: 'select', options: docOptions, value: c.document_id },
                { name: 'note', label: 'Note', type: 'textarea', value: c.note },
            ];
        };
        $('addContract').onclick = function () {
            openForm('New contract', contractFields(), function (v) { return api('POST', '/employees/' + id + '/contracts', v).then(function () { refresh(id); }); });
        };

        var trainingFields = function (t) {
            t = t || {};
            return [
                { name: 'course_name', label: 'Course / certificate', required: true, value: t.course_name },
                { name: 'provider', label: 'Provider', value: t.provider },
                { name: 'completed_date', label: 'Completed', type: 'date', value: t.completed_date, half: true },
                { name: 'expiry_date', label: 'Expires', type: 'date', value: t.expiry_date, half: true },
                { name: 'cost', label: 'Cost (R)', type: 'number', value: t.cost },
                { name: 'document_id', label: 'Certificate (upload under Documents first)', type: 'select', options: docOptions, value: t.document_id },
                { name: 'note', label: 'Note', type: 'textarea', value: t.note },
            ];
        };
        $('addTraining').onclick = function () {
            openForm('New training', trainingFields(), function (v) { return api('POST', '/employees/' + id + '/training', v).then(function () { refresh(id); }); });
        };

        $('addDocument').onclick = function () {
            openForm('Upload document', [
                { name: 'file', label: 'File (PDF, Word or photo, max 15 MB)', type: 'file', required: true },
                { name: 'category', label: 'Category', type: 'select', required: true, options: optionsOf('doc_category', ctx.documentCategories) },
                { name: 'title', label: 'Title', required: true },
                { name: 'issue_date', label: 'Issued', type: 'date', half: true },
                { name: 'expiry_date', label: 'Expires', type: 'date', half: true },
                { name: 'note', label: 'Note', type: 'textarea' },
            ], function (v) {
                var fd = new FormData();
                Object.keys(v).forEach(function (k) { if (v[k] != null) fd.append(k, v[k]); });
                return api('POST', '/employees/' + id + '/documents', fd, true).then(function () { refresh(id); });
            });
        };

        var discFields = function (r) {
            r = r || {};
            return [
                { name: 'incident_date', label: 'Incident date', type: 'date', required: true, value: r.incident_date, half: true },
                { name: 'category', label: 'Category', type: 'select', required: true, options: optionsOf('disc_category'), value: r.category, half: true },
                { name: 'description', label: 'What happened', type: 'textarea', required: true, value: r.description },
                { name: 'action', label: 'Action taken', type: 'select', required: true, options: optionsOf('disc_action'), value: r.action || 'pending', half: true },
                { name: 'valid_until', label: 'Warning valid until', type: 'date', value: r.valid_until, half: true },
                { name: 'hearing_date', label: 'Hearing date', type: 'date', value: r.hearing_date, half: true },
                { name: 'chairperson', label: 'Chairperson', value: r.chairperson, half: true },
                { name: 'outcome', label: 'Outcome', type: 'textarea', value: r.outcome },
                { name: 'document_id', label: 'Signed warning / minutes (upload under Documents first)', type: 'select', options: docOptions, value: r.document_id },
                { name: 'status', label: 'Status', type: 'select', required: true, options: optionsOf('disc_status'), value: r.status || 'open' },
            ];
        };
        if ($('addDisc')) {
            $('addDisc').onclick = function () {
                openForm('New disciplinary record', discFields(), function (v) { return api('POST', '/employees/' + id + '/disciplinary', v).then(function () { refresh(id); }); });
            };
        }

        $('view').onclick = function (ev) {
            var btn = ev.target.closest('button[data-act]');
            if (!btn) return;
            var rid = btn.getAttribute('data-id');
            var act = btn.getAttribute('data-act');
            if (act === 'editContract') {
                openForm('Edit contract', contractFields(byId(d.contracts, rid)), function (v) { return api('PUT', '/contracts/' + rid, v).then(function () { refresh(id); }); });
            } else if (act === 'delContract') {
                if (confirm('Delete this contract record?')) api('DELETE', '/contracts/' + rid).then(function () { refresh(id); }).catch(function (err) { alert(errText(err)); });
            } else if (act === 'editTraining') {
                openForm('Edit training', trainingFields(byId(d.training, rid)), function (v) { return api('PUT', '/training/' + rid, v).then(function () { refresh(id); }); });
            } else if (act === 'delTraining') {
                if (confirm('Delete this training record?')) api('DELETE', '/training/' + rid).then(function () { refresh(id); }).catch(function (err) { alert(errText(err)); });
            } else if (act === 'editDisc') {
                openForm('Disciplinary record', discFields(byId(d.disciplinary, rid)), function (v) { return api('PUT', '/disciplinary/' + rid, v).then(function () { refresh(id); }); });
            } else if (act === 'viewDoc') {
                // Open the window first (synchronously) so pop-up blockers allow it, then point it at the signed URL.
                var w = window.open('', '_blank');
                api('GET', '/documents/' + rid + '/url').then(function (r) {
                    if (w) { w.opener = null; w.location.href = r.url; } else location.href = r.url;
                }).catch(function (err) { if (w) w.close(); alert(errText(err)); });
            } else if (act === 'editDoc') {
                var doc = byId(d.documents, rid);
                openForm('Edit document', [
                    { name: 'category', label: 'Category', type: 'select', required: true, options: optionsOf('doc_category', ctx.documentCategories), value: doc.category },
                    { name: 'title', label: 'Title', required: true, value: doc.title },
                    { name: 'issue_date', label: 'Issued', type: 'date', value: doc.issue_date, half: true },
                    { name: 'expiry_date', label: 'Expires', type: 'date', value: doc.expiry_date, half: true },
                    { name: 'note', label: 'Note', type: 'textarea', value: doc.note },
                ], function (v) { return api('PUT', '/documents/' + rid, v).then(function () { refresh(id); }); });
            } else if (act === 'delDoc') {
                if (confirm('Remove this document? It is kept in the archive but no longer shown.')) api('DELETE', '/documents/' + rid).then(function () { refresh(id); }).catch(function (err) { alert(errText(err)); });
            }
        };
    }

    // ── Boot ─────────────────────────────────────────────────────────────────
    function boot() {
        if (!getToken()) { showStatus('Open HR from the Eco dashboard to sign in.', true); return; }
        api('GET', '/context').then(function (c) {
            ctx = c;
            $('companyName').textContent = c.company.name || '';
            window.addEventListener('hashchange', route);
            route();
        }).catch(handleLoadError);
    }
    boot();
})();
