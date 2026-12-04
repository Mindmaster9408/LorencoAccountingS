/* =============================================================
   Firmflow add-on "Client Portal" (2026-12-04, migration 214)
   Sits on the Document Requests page. Only shows when the practice
   has the add-on (GET /api/practice/client-portal/status).
   No browser storage for business data (CLAUDE.md Part D).
   ============================================================= */
(function () {
    'use strict';

    var BASE = '/api/practice/client-portal';
    var _enabled = false;
    var _counts = {};          // request_id -> { total, pending }
    var _pendingTotal = 0;
    var _clients = [];
    var _lastUrl = null;

    function esc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function el(id) { return document.getElementById(id); }
    function api(path, opts) { return PracticeAPI.fetch(BASE + path, opts); }
    function post(path, body) {
        return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    }
    function size(b) { b = Number(b) || 0; return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
    function reloadPage() { if (window.drReload) window.drReload(); refreshCounts(); }

    // ── Bootstrapping ─────────────────────────────────────────────────────────

    function init() {
        api('/status').then(function (d) {
            _enabled = !!(d && d.enabled);
            if (!_enabled) return;
            injectUi();
            refreshCounts();
            PracticeAPI.fetch('/api/practice/clients?is_active=true')
                .then(function (c) { _clients = c.clients || []; fillClientSelect(); })
                .catch(function () {});
        }).catch(function () { /* add-on unavailable → page works exactly as before */ });
    }

    function injectUi() {
        var spacer = document.querySelector('.docreq-toolbar-spacer');
        if (spacer && !el('cpReviewBtn')) {
            var review = document.createElement('button');
            review.type = 'button'; review.id = 'cpReviewBtn'; review.className = 'btn btn-ghost btn-sm';
            review.onclick = openReview; review.textContent = '📥 Awaiting review';
            var send = document.createElement('button');
            send.type = 'button'; send.className = 'btn btn-ghost btn-sm'; send.onclick = function () { openSend(); };
            send.textContent = '📨 Client Portal';
            spacer.parentNode.insertBefore(review, spacer.nextSibling);
            spacer.parentNode.insertBefore(send, review.nextSibling);
        }
        if (!el('cpSendModal')) {
            var wrap = document.createElement('div');
            wrap.innerHTML =
                '<div id="cpSendModal" class="modal-overlay hidden" onclick="ClientPortal.closeSend()">' +
                  '<div class="modal-box" onclick="event.stopPropagation()">' +
                    '<div class="modal-header"><div class="modal-title">📨 Client Portal — upload link</div>' +
                      '<button type="button" class="modal-close" onclick="ClientPortal.closeSend()">✕</button></div>' +
                    '<div class="modal-body">' +
                      '<p class="col-muted" style="font-size:0.82rem;margin-top:0;">The client gets an email with a secure link (no login). The page shows their outstanding document requests; what they upload lands here for you to accept or send back.</p>' +
                      '<div class="form-row"><label class="form-label">Client <span class="req">*</span></label>' +
                        '<select id="cpClient" class="form-input" onchange="ClientPortal.loadLink()"></select></div>' +
                      '<div class="form-row"><label class="form-label">Send to</label>' +
                        '<input id="cpEmail" class="form-input" type="email" placeholder="client email"></div>' +
                      '<div id="cpLinkInfo" class="col-muted" style="font-size:0.8rem;"></div>' +
                      '<div id="cpResult" style="font-size:0.85rem;margin-top:10px;"></div>' +
                      '<div id="cpError" class="error-banner hidden"></div>' +
                    '</div>' +
                    '<div class="modal-footer">' +
                      '<button type="button" class="btn btn-ghost btn-danger" id="cpRevokeBtn" onclick="ClientPortal.revoke()">Stop link</button>' +
                      '<button type="button" class="btn btn-ghost" onclick="ClientPortal.send(true)">🔔 Send reminder</button>' +
                      '<button type="button" class="btn btn-primary" onclick="ClientPortal.send(false)">Send link</button>' +
                    '</div>' +
                  '</div>' +
                '</div>' +
                '<div id="cpReviewModal" class="modal-overlay hidden" onclick="ClientPortal.closeReview()">' +
                  '<div class="modal-box modal-box--lg" onclick="event.stopPropagation()">' +
                    '<div class="modal-header"><div class="modal-title">📥 Uploaded by clients — awaiting review</div>' +
                      '<button type="button" class="modal-close" onclick="ClientPortal.closeReview()">✕</button></div>' +
                    '<div class="modal-body" id="cpReviewBody"></div>' +
                  '</div>' +
                '</div>';
            while (wrap.firstChild) document.body.appendChild(wrap.firstChild);
        }
    }

    function fillClientSelect() {
        var s = el('cpClient');
        if (!s) return;
        s.innerHTML = '<option value="">— Select client —</option>' + _clients.map(function (c) {
            return '<option value="' + c.id + '">' + esc(c.name) + '</option>';
        }).join('');
    }

    function refreshCounts() {
        if (!_enabled) return;
        api('/counts').then(function (d) {
            _counts = d.by_request || {};
            _pendingTotal = d.pending_total || 0;
            var b = el('cpReviewBtn');
            if (b) b.textContent = '📥 Awaiting review' + (_pendingTotal ? ' (' + _pendingTotal + ')' : '');
            if (window.applyDrFilters) window.applyDrFilters();   // re-render the 📎 badges
        }).catch(function () {});
    }

    // Called by document-requests.js for each row's title cell
    function badge(requestId) {
        if (!_enabled) return '';
        var c = _counts[requestId];
        if (!c || !c.total) return '';
        return ' <span class="docreq-rem-count" title="Files uploaded by the client' + (c.pending ? ' — ' + c.pending + ' to review' : '') + '">📎 ' + c.total +
            (c.pending ? ' · ' + c.pending + ' new' : '') + '</span>';
    }

    // ── Send link ─────────────────────────────────────────────────────────────

    function openSend(clientId) {
        el('cpResult').innerHTML = ''; el('cpError').classList.add('hidden'); el('cpLinkInfo').textContent = '';
        if (clientId) el('cpClient').value = String(clientId);
        loadLink();
        el('cpSendModal').classList.remove('hidden');
    }
    function closeSend() { el('cpSendModal').classList.add('hidden'); }

    function loadLink() {
        var id = el('cpClient').value;
        el('cpResult').innerHTML = ''; el('cpLinkInfo').textContent = '';
        if (!id) { el('cpEmail').value = ''; return; }
        api('/clients/' + id + '/link').then(function (d) {
            el('cpEmail').value = (d.client && d.client.email) || '';
            var l = d.link || {};
            el('cpLinkInfo').textContent = l.active
                ? 'Link active — sent to ' + (l.sent_to || '?') + ' on ' + String(l.sent_at || '').slice(0, 10) + ', valid until ' + String(l.expires_at || '').slice(0, 10) +
                  (l.last_used_at ? ', last opened ' + String(l.last_used_at).slice(0, 10) : ', not opened yet') + '. Sending again replaces it.'
                : (l.revoked_at ? 'Link stopped on ' + String(l.revoked_at).slice(0, 10) + '.' : 'No link sent yet.');
        }).catch(function (e) { showErr(e.message); });
    }

    function send(reminder) {
        var id = el('cpClient').value;
        if (!id) return showErr('Choose a client.');
        el('cpError').classList.add('hidden');
        el('cpResult').innerHTML = 'Sending…';
        post('/clients/' + id + '/send-link', { reminder: !!reminder, email: el('cpEmail').value.trim() }).then(function (d) {
            _lastUrl = d.url;
            el('cpResult').innerHTML = (d.emailed
                ? '<span style="color:var(--success,#22c55e)">✓ Emailed to ' + esc(d.sent_to) + '</span>'
                : '<span style="color:var(--warning,#f59e0b)">⚠ Email not sent: ' + esc(d.email_error) + '</span>') +
                ' · ' + d.outstanding + ' outstanding item' + (d.outstanding === 1 ? '' : 's') +
                '<div style="margin-top:8px;"><button type="button" class="btn btn-ghost btn-sm" onclick="ClientPortal.copy()">📋 Copy link (e.g. for WhatsApp)</button></div>';
            loadLink(); reloadPage();
        }).catch(function (e) { el('cpResult').innerHTML = ''; showErr(e.message); });
    }

    function copy() {
        if (!_lastUrl) return;
        var done = function () { el('cpResult').insertAdjacentHTML('beforeend', '<div class="col-muted" style="font-size:0.78rem;">Copied.</div>'); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(_lastUrl).then(done, function () { window.prompt('Copy this link:', _lastUrl); });
        else window.prompt('Copy this link:', _lastUrl);
    }

    function revoke() {
        var id = el('cpClient').value;
        if (!id) return showErr('Choose a client.');
        if (!window.confirm('Stop this client\'s upload link? It stops working immediately.')) return;
        post('/clients/' + id + '/revoke-link').then(function () { el('cpResult').innerHTML = 'Link stopped.'; loadLink(); })
            .catch(function (e) { showErr(e.message); });
    }

    function showErr(msg) { var e = el('cpError'); e.textContent = msg; e.classList.remove('hidden'); }

    // ── Review ────────────────────────────────────────────────────────────────

    function fileRow(f, showClient) {
        var who = showClient ? '<div class="col-muted" style="font-size:0.78rem;">' + esc(f.practice_clients ? f.practice_clients.name : '') +
            ' · ' + esc(f.practice_document_requests ? f.practice_document_requests.request_title : 'not on the list') + '</div>' : '';
        var state = f.status === 'accepted' ? '<span style="color:var(--success,#22c55e)">✓ accepted</span>'
            : f.status === 'rejected' ? '<span style="color:var(--danger,#ef4444)">✗ sent back: ' + esc(f.reject_reason) + '</span>'
            : '<button type="button" class="btn btn-xs btn-primary" onclick="ClientPortal.accept(' + f.id + ')">Accept</button> ' +
              '<button type="button" class="btn btn-xs btn-ghost" onclick="ClientPortal.reject(' + f.id + ')">Send back</button>';
        return '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--border,rgba(255,255,255,0.1));">' +
            '<div style="min-width:0;"><a href="#" onclick="ClientPortal.open(' + f.id + ');return false;">' + esc(f.original_filename || 'file') + '</a>' +
            ' <span class="col-muted" style="font-size:0.75rem;">' + size(f.size_bytes) + ' · ' + esc(String(f.uploaded_at || '').slice(0, 16).replace('T', ' ')) +
            (f.possible_duplicate ? ' · <span style="color:var(--warning,#f59e0b)">possible duplicate</span>' : '') + '</span>' +
            (f.client_note ? '<div class="col-muted" style="font-size:0.78rem;">“' + esc(f.client_note) + '”</div>' : '') + who + '</div>' +
            '<div style="white-space:nowrap;">' + state + '</div></div>';
    }

    function openReview() {
        el('cpReviewBody').innerHTML = '<div class="cap-loading">Loading…</div>';
        el('cpReviewModal').classList.remove('hidden');
        loadReview();
    }
    function loadReview() {
        api('/files?status=uploaded').then(function (d) {
            var files = d.files || [];
            el('cpReviewBody').innerHTML = files.length ? files.map(function (f) { return fileRow(f, true); }).join('')
                : '<div class="cap-empty"><div class="cap-empty-text">Nothing waiting — all client uploads have been reviewed.</div></div>';
        }).catch(function (e) { el('cpReviewBody').innerHTML = '<div class="error-banner">' + esc(e.message) + '</div>'; });
    }
    function closeReview() { el('cpReviewModal').classList.add('hidden'); }

    // Called by document-requests.js after the view modal is drawn
    function onView(r) {
        if (!_enabled || !r) return;
        var body = el('drViewBody');
        if (!body) return;
        var box = document.createElement('div');
        box.id = 'cpViewFiles';
        box.style.marginTop = '14px';
        box.innerHTML = '<div class="view-label" style="margin-bottom:4px;">Files from the client</div><div class="col-muted" style="font-size:0.8rem;">Loading…</div>';
        body.appendChild(box);
        api('/files?request_id=' + r.id).then(function (d) {
            var files = d.files || [];
            box.innerHTML = '<div class="view-label" style="margin-bottom:4px;">Files from the client</div>' +
                (files.length ? files.map(function (f) { return fileRow(f, false); }).join('')
                    : '<div class="col-muted" style="font-size:0.8rem;">None yet. <a href="#" onclick="ClientPortal.closeAndSend(' + r.client_id + ');return false;">Send the client an upload link</a></div>');
        }).catch(function () { box.innerHTML = ''; });
    }
    function closeAndSend(clientId) { if (window.closeDrViewModal) window.closeDrViewModal(); openSend(clientId); }

    function afterReview() {
        if (!el('cpReviewModal').classList.contains('hidden')) loadReview();
        if (window.closeDrViewModal && !el('drViewModal').classList.contains('hidden')) window.closeDrViewModal();
        reloadPage();
    }
    function accept(id) {
        post('/files/' + id + '/accept').then(afterReview).catch(function (e) { alert('Could not accept: ' + e.message); });
    }
    function reject(id) {
        var reason = window.prompt('Why are you sending it back? The client sees this on their upload page.');
        if (reason === null) return;
        if (!reason.trim()) return alert('A reason is needed.');
        post('/files/' + id + '/reject', { reason: reason.trim() }).then(afterReview).catch(function (e) { alert('Could not send back: ' + e.message); });
    }
    function open(id) {
        api('/files/' + id + '/url').then(function (d) { window.open(d.url, '_blank', 'noopener'); })
            .catch(function (e) { alert('Could not open the file: ' + e.message); });
    }

    document.addEventListener('DOMContentLoaded', function () {
        // document-requests.js redirects when signed out; here just skip without a token.
        var token = localStorage.getItem('token') || localStorage.getItem('practice_token');   // auth token only (same keys as api.js)
        if (token) init();
    });

    window.ClientPortal = {
        badge: badge, onView: onView, closeSend: closeSend, loadLink: loadLink, send: send, copy: copy, revoke: revoke,
        closeReview: closeReview, accept: accept, reject: reject, open: open, closeAndSend: closeAndSend,
    };
})();
