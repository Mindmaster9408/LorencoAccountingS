'use strict';

/**
 * Firmflow add-on "Client Portal" — database side (2026-12-04, migration 214).
 * Shared by the staff routes (routes.js, behind Firmflow auth) and the public
 * upload routes (public.js, token only). Every function takes the company id
 * explicitly and filters by it — nothing here trusts an id from a public caller.
 */

const { supabase } = require('../../../config/database');
const { uploadFile, getSignedUrl } = require('../../../shared/services/storage');
const C = require('./core');

const BUCKET = 'collector-documents';   // existing private bucket, reused (plan §10)

function httpError(status, message) { const e = new Error(message); e.statusCode = status; return e; }

async function companyRow(companyId) {
  const { data, error } = await supabase.from('companies').select('id, company_name, trading_name, contact_email, modules_enabled').eq('id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function companyHasAddon(companyId) {
  const co = await companyRow(companyId);
  return !!co && C.hasAddon(co.modules_enabled);
}

async function clientOf(companyId, clientId) {
  const { data, error } = await supabase.from('practice_clients')
    .select('id, company_id, name, email, is_active').eq('id', clientId).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function outstandingRequests(companyId, clientId) {
  const { data, error } = await supabase.from('practice_document_requests')
    .select('id, request_title, request_description, document_type, document_category, required_by_date, request_status, reminder_count')
    .eq('company_id', companyId).eq('client_id', clientId).in('request_status', C.OUTSTANDING)
    .order('required_by_date', { ascending: true, nullsFirst: false }).order('id');
  if (error) throw new Error(error.message);
  return data || [];
}

// ─── Token ──────────────────────────────────────────────────────────────────

/**
 * Public side: raw token → { token, client, company } or null for ANY failure
 * (bad shape, unknown, expired, revoked, client inactive, add-on off). Callers
 * answer one generic 404 whatever the reason (anti-enumeration).
 */
async function resolveToken(raw) {
  if (!C.looksLikeToken(raw)) return null;
  const { data: token, error } = await supabase.from('practice_portal_tokens')
    .select('id, company_id, client_id, expires_at, revoked_at').eq('token_hash', C.hashToken(raw)).maybeSingle();
  if (error || !C.tokenUsable(token)) return null;
  const [client, company] = await Promise.all([clientOf(token.company_id, token.client_id), companyRow(token.company_id)]);
  if (!client || client.is_active === false || !company || !C.hasAddon(company.modules_enabled)) return null;
  supabase.from('practice_portal_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', token.id).then(() => {}, () => {});
  return { token, client, company };
}

/** Staff side: mint (or rotate) the client's link. Returns the RAW token once. */
async function issueToken(companyId, clientId, userId, sentTo) {
  const t = C.newToken();
  const { data, error } = await supabase.from('practice_portal_tokens').upsert({
    company_id: companyId, client_id: clientId, token_hash: t.hash, expires_at: t.expiresAt,
    revoked_at: null, sent_to: sentTo || null, created_by: userId || null, updated_at: new Date().toISOString(),
  }, { onConflict: 'client_id' }).select('id, expires_at').single();
  if (error) throw new Error(error.message);
  return { raw: t.raw, row: data };
}

async function linkStatus(companyId, clientId) {
  const { data, error } = await supabase.from('practice_portal_tokens')
    .select('id, expires_at, revoked_at, last_used_at, sent_to, updated_at').eq('company_id', companyId).eq('client_id', clientId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return { active: false };
  return { active: C.tokenUsable(data), expires_at: data.expires_at, revoked_at: data.revoked_at, last_used_at: data.last_used_at, sent_to: data.sent_to, sent_at: data.updated_at };
}

async function revokeToken(companyId, clientId) {
  const { error } = await supabase.from('practice_portal_tokens').update({ revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('company_id', companyId).eq('client_id', clientId);
  if (error) throw new Error(error.message);
}

// ─── Files ──────────────────────────────────────────────────────────────────

async function setRequestStatus(companyId, req, next, userId) {
  if (!req || next === req.request_status) return;
  const fields = { request_status: next, updated_at: new Date().toISOString(), updated_by: userId || null };
  if (next === 'received') fields.received_at = new Date().toISOString();
  if (req.request_status === 'received' && next !== 'received') fields.received_at = null;
  const { error } = await supabase.from('practice_document_requests').update(fields).eq('id', req.id).eq('company_id', companyId);
  if (error) throw new Error(error.message);
}

async function requestOf(companyId, requestId) {
  const { data, error } = await supabase.from('practice_document_requests')
    .select('id, client_id, request_title, request_status, reminder_count').eq('id', requestId).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Store one uploaded file. Row first (its id goes into the storage path), then the
 * bytes; if the upload fails the row is deleted again so no ghost rows remain.
 */
async function storeFile({ companyId, clientId, requestId, file, sha256, via, tokenId, ip, userAgent, note }) {
  const { data: dupe } = await supabase.from('practice_document_files').select('id')
    .eq('company_id', companyId).eq('client_id', clientId).eq('sha256', sha256).neq('status', 'rejected').limit(1);
  const { data: row, error } = await supabase.from('practice_document_files').insert({
    company_id: companyId, client_id: clientId, request_id: requestId || null, status: 'uploaded',
    original_filename: String(file.originalname || '').slice(0, 255), mime_type: file.mimetype, size_bytes: file.size,
    sha256, possible_duplicate: !!(dupe && dupe.length), storage_bucket: BUCKET, storage_path: 'pending',
    uploaded_via: via, uploaded_via_token_id: tokenId || null, uploaded_ip: ip || null, uploaded_user_agent: userAgent || null,
    client_note: note ? String(note).slice(0, 1000) : null,
  }).select('id').single();
  if (error) throw new Error(error.message);
  const path = C.storagePath({ companyId, clientId, fileId: row.id, sha256, originalFilename: file.originalname });
  const up = await uploadFile(BUCKET, path, file.buffer, file.mimetype);
  if (!up || !up.success) {
    await supabase.from('practice_document_files').delete().eq('id', row.id);
    throw new Error((up && up.error) || 'Storage upload failed');
  }
  const { error: uErr } = await supabase.from('practice_document_files').update({ storage_path: path, updated_at: new Date().toISOString() }).eq('id', row.id);
  if (uErr) throw new Error(uErr.message);
  return { id: row.id, possible_duplicate: !!(dupe && dupe.length) };
}

async function fileOf(companyId, fileId) {
  const { data, error } = await supabase.from('practice_document_files').select('*').eq('id', fileId).eq('company_id', companyId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

async function liveFilesOnRequest(companyId, requestId, exceptId) {
  const { data, error } = await supabase.from('practice_document_files').select('id')
    .eq('company_id', companyId).eq('request_id', requestId).in('status', ['uploaded', 'accepted']).neq('id', exceptId);
  if (error) throw new Error(error.message);
  return (data || []).length;
}

/** Accept a file; optionally (re)link it to one of the same client's requests first. */
async function acceptFile(companyId, fileId, userId, { requestId, notes } = {}) {
  const f = await fileOf(companyId, fileId);
  if (!f) throw httpError(404, 'File not found');
  if (f.status !== 'uploaded') throw httpError(409, `This file is already ${f.status}.`);
  let req = null;
  const target = requestId !== undefined && requestId !== null && requestId !== '' ? parseInt(requestId, 10) : f.request_id;
  if (target) {
    req = await requestOf(companyId, target);
    if (!req || req.client_id !== f.client_id) throw httpError(400, 'That request does not belong to this client.');
  }
  const { error } = await supabase.from('practice_document_files').update({
    status: 'accepted', request_id: req ? req.id : null, reviewed_by: userId || null, reviewed_at: new Date().toISOString(),
    reviewer_notes: notes ? String(notes).slice(0, 1000) : null, updated_at: new Date().toISOString(),
  }).eq('id', f.id).eq('company_id', companyId);
  if (error) throw new Error(error.message);
  if (req) await setRequestStatus(companyId, req, C.statusAfterAccept(req.request_status), userId);
  return { file_id: f.id, request_id: req ? req.id : null, request_status: req ? C.statusAfterAccept(req.request_status) : null };
}

async function rejectFile(companyId, fileId, userId, reason) {
  if (!reason || !String(reason).trim()) throw httpError(400, 'Give a reason — the client sees it on the upload page.');
  const f = await fileOf(companyId, fileId);
  if (!f) throw httpError(404, 'File not found');
  if (f.status !== 'uploaded') throw httpError(409, `This file is already ${f.status}.`);
  const { error } = await supabase.from('practice_document_files').update({
    status: 'rejected', reject_reason: String(reason).trim().slice(0, 500), reviewed_by: userId || null,
    reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).eq('id', f.id).eq('company_id', companyId);
  if (error) throw new Error(error.message);
  let next = null;
  if (f.request_id) {
    const req = await requestOf(companyId, f.request_id);
    if (req) { next = C.statusAfterReject(req, await liveFilesOnRequest(companyId, req.id, f.id)); await setRequestStatus(companyId, req, next, userId); }
  }
  return { file_id: f.id, request_status: next };
}

async function signedUrl(companyId, fileId) {
  const f = await fileOf(companyId, fileId);
  if (!f || f.storage_path === 'pending') throw httpError(404, 'File not found');
  const r = await getSignedUrl(f.storage_bucket || BUCKET, f.storage_path, 600);
  if (!r || !r.success) throw new Error((r && r.error) || 'Could not create a download link');
  return { url: r.url, filename: f.original_filename, mime_type: f.mime_type };
}

module.exports = {
  BUCKET, httpError, companyRow, companyHasAddon, clientOf, outstandingRequests,
  resolveToken, issueToken, linkStatus, revokeToken,
  storeFile, fileOf, acceptFile, rejectFile, signedUrl, requestOf, setRequestStatus,
};
