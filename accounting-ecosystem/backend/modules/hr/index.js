/**
 * ============================================================================
 * HR (`hr`) — Module Router — Phase 1 (2026-12-01)
 * ============================================================================
 * Mounted at /api/hr in server.js behind authenticateToken + requireModule('hr')
 * + auditMiddleware, like every other module (super-admin bypass, Rule F1).
 *
 * HR sits NEXT TO Paytime, never inside it (Paytime is stability-locked,
 * CLAUDE.md Part E):
 *   * employees  — READ ONLY here. Paytime stays the master for people, pay,
 *                  tax and bank details. HR never selects salary/bank/tax columns.
 *   * leave      — READ ONLY here (leave_records / leave_balances belong to
 *                  Paytime, whose balance logic must not be duplicated).
 *   * hr_*       — HR's own tables (migration 192).
 *
 * Access:
 *   HR_ROLES            may view and edit HR records.
 *   DISCIPLINARY_ROLES  (narrower) may see or touch disciplinary records and
 *                       documents filed under 'disciplinary'.
 * Every write is company-scoped and checks that the employee (and any linked
 * document) belongs to req.companyId. Every write is audit-logged.
 * Nothing is kept in browser storage (Part D) — the page only holds its token.
 * ============================================================================
 */

const express = require('express');
const multer = require('multer');
const { supabase } = require('../../config/database');
const { requireCompany } = require('../../middleware/auth');
const { auditFromReq } = require('../../middleware/audit');
const { cleanRecord, crossCheck, DOC_CATEGORIES } = require('./validation');
const { sha256Hex, uploadHrFile, getSignedDownloadUrl } = require('./services/storageService');
// Supabase returns at most 1000 rows per request (even with .range) — read every page.
// Helper lives in Paytime's services (read-only import, file untouched).
const { fetchAllRows } = require('../payroll/services/fetchAllRows');

const router = express.Router();

// Roles + attention list live in services/summaryService.js (also used by Insights).
const { canSeeHr, canSeeDisciplinary, buildHrAttention } = require('./services/summaryService');

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const ALLOWED_EXTENSIONS = /\.(pdf|jpe?g|png|heic|heif|webp|docx?)$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype) && ALLOWED_EXTENSIONS.test(file.originalname || '')) return cb(null, true);
    cb(new Error(`Unsupported file type: ${file.originalname}. Allowed: PDF, Word, JPG, PNG, HEIC, WEBP.`));
  },
});

// Employee columns HR may read — deliberately no salary, bank or tax fields.
const EMPLOYEE_COLUMNS = 'id, employee_code, first_name, last_name, id_number, email, phone, department, position, job_title, hire_date, termination_date, employment_status, employment_type, is_active, date_of_birth';

// ── Helpers ─────────────────────────────────────────────────────────────────

function canDisciplinary(req) {
  return canSeeDisciplinary(req.user);
}

function requireHrRole(req, res, next) {
  if (canSeeHr(req.user)) return next();
  return res.status(403).json({ error: 'You do not have access to HR records for this company.' });
}

function requireDisciplinaryRole(req, res, next) {
  if (canDisciplinary(req)) return next();
  return res.status(403).json({ error: 'Only the owner or an administrator may see disciplinary records.' });
}

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}


function fullName(e) {
  return [e.first_name, e.last_name].filter(Boolean).join(' ').trim() || e.employee_code || `Employee ${e.id}`;
}

function wrap(fn) {
  return (req, res) => fn(req, res).catch(err => {
    console.error(`[hr] ${req.method} ${req.originalUrl}:`, err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
}

/** Loads the employee if it belongs to the company; otherwise null. */
async function loadEmployee(req, employeeId) {
  if (!employeeId) return null;
  const { data, error } = await supabase
    .from('employees').select(EMPLOYEE_COLUMNS)
    .eq('id', employeeId).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  return data || null;
}

/** A linked document must be an active document of the same employee + company. */
async function checkDocumentLink(req, employeeId, documentId) {
  if (documentId === undefined || documentId === null) return null;
  const { data, error } = await supabase
    .from('hr_documents').select('id, category')
    .eq('id', documentId).eq('company_id', req.companyId).eq('employee_id', employeeId).eq('status', 'active')
    .maybeSingle();
  if (error) throw error;
  if (!data) return 'document_id does not point at an active document of this employee';
  if (data.category === 'disciplinary' && !canDisciplinary(req)) return 'document_id points at a restricted document';
  return null;
}

// ── Status / context ────────────────────────────────────────────────────────

router.get('/status', (req, res) => res.json({ module: 'hr', status: 'active', version: '0.1.0' }));

router.use(requireCompany);
router.use(requireHrRole);

router.get('/context', wrap(async (req, res) => {
  const { data: company } = await supabase
    .from('companies').select('id, company_name, trading_name')
    .eq('id', req.companyId).maybeSingle();
  res.json({
    company: { id: req.companyId, name: company ? (company.trading_name || company.company_name) : null },
    user: {
      name: req.user?.fullName || req.user?.username || null,
      role: req.user?.role || null,
      isSuperAdmin: !!req.user?.isSuperAdmin,
      canDisciplinary: canDisciplinary(req),
    },
    documentCategories: DOC_CATEGORIES.filter(c => c !== 'disciplinary' || canDisciplinary(req)),
  });
}));

// ── Employees (read-only, from Paytime) ─────────────────────────────────────

router.get('/employees', wrap(async (req, res) => {
  const includeInactive = req.query.includeInactive === 'true';
  const { data: employees, error } = await fetchAllRows(() => {
    let q = supabase.from('employees').select(EMPLOYEE_COLUMNS).eq('company_id', req.companyId);
    if (!includeInactive) q = q.eq('is_active', true);
    return q;
  });
  if (employees) employees.sort((a, b) => String(a.first_name || '').localeCompare(String(b.first_name || '')));
  if (error) throw error;

  const ids = (employees || []).map(e => e.id);
  let docCounts = new Map();
  if (ids.length) {
    // whole company in pages (no long .in() list in the URL)
    const { data: docs, error: dErr } = await fetchAllRows(() => supabase
      .from('hr_documents').select('employee_id, category')
      .eq('company_id', req.companyId).eq('status', 'active'));
    if (dErr) throw dErr;
    for (const d of docs || []) {
      if (d.category === 'disciplinary' && !canDisciplinary(req)) continue;
      docCounts.set(d.employee_id, (docCounts.get(d.employee_id) || 0) + 1);
    }
  }
  res.json({
    employees: (employees || []).map(e => ({ ...e, name: fullName(e), documentCount: docCounts.get(e.id) || 0 })),
  });
}));

router.get('/employees/:id', wrap(async (req, res) => {
  const employee = await loadEmployee(req, parseId(req.params.id));
  if (!employee) return res.status(404).json({ error: 'Employee not found' });

  const year = new Date().getFullYear();
  const showDisc = canDisciplinary(req);
  const by = (table, cols, order) => supabase.from(table).select(cols)
    .eq('company_id', req.companyId).eq('employee_id', employee.id)
    .order(order, { ascending: false });

  const [profile, documents, contracts, training, disciplinary, leaveRecords, leaveBalances] = await Promise.all([
    supabase.from('hr_employee_profiles').select('*').eq('company_id', req.companyId).eq('employee_id', employee.id).maybeSingle(),
    by('hr_documents', 'id, category, title, issue_date, expiry_date, note, original_filename, content_type, file_size_bytes, created_at', 'created_at').eq('status', 'active'),
    by('hr_contracts', '*', 'start_date'),
    by('hr_training', '*', 'completed_date'),
    showDisc ? by('hr_disciplinary', '*', 'incident_date') : Promise.resolve({ data: null }),
    by('leave_records', 'id, leave_type, start_date, end_date, days_taken, status, reason', 'start_date').limit(50),
    supabase.from('leave_balances').select('leave_type, annual_entitlement, balance, carried_forward, year')
      .eq('company_id', req.companyId).eq('employee_id', employee.id).eq('year', year),
  ]);
  for (const r of [profile, documents, contracts, training, disciplinary, leaveRecords, leaveBalances]) {
    if (r.error) throw r.error;
  }

  let managerName = null;
  if (profile.data?.manager_employee_id) {
    const m = await loadEmployee(req, profile.data.manager_employee_id);
    managerName = m ? fullName(m) : null;
  }

  res.json({
    employee: { ...employee, name: fullName(employee) },
    profile: profile.data ? { ...profile.data, manager_name: managerName } : null,
    documents: (documents.data || []).filter(d => showDisc || d.category !== 'disciplinary'),
    contracts: contracts.data || [],
    training: training.data || [],
    disciplinary: showDisc ? (disciplinary.data || []) : null,
    leave: { year, records: leaveRecords.data || [], balances: leaveBalances.data || [] },
  });
}));

// ── HR profile (one per employee, upsert) ───────────────────────────────────

router.put('/employees/:id/profile', wrap(async (req, res) => {
  const employee = await loadEmployee(req, parseId(req.params.id));
  if (!employee) return res.status(404).json({ error: 'Employee not found' });

  const { value, errors } = cleanRecord('profile', req.body, { partial: true });
  if (value.manager_employee_id != null) {
    if (value.manager_employee_id === employee.id) errors.push('an employee cannot be their own manager');
    else if (!(await loadEmployee(req, value.manager_employee_id))) errors.push('manager_employee_id is not an employee of this company');
  }
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  const { data: existing, error: exErr } = await supabase.from('hr_employee_profiles').select('*')
    .eq('company_id', req.companyId).eq('employee_id', employee.id).maybeSingle();
  if (exErr) throw exErr;

  const row = { ...value, updated_by_user_id: req.user?.userId || null, updated_at: new Date().toISOString() };
  const result = existing
    ? await supabase.from('hr_employee_profiles').update(row).eq('id', existing.id).select().single()
    : await supabase.from('hr_employee_profiles').insert({ ...row, company_id: req.companyId, employee_id: employee.id }).select().single();
  if (result.error) throw result.error;

  await auditFromReq(req, existing ? 'UPDATE' : 'CREATE', 'hr_employee_profile', result.data.id, {
    module: 'hr', metadata: { employee_id: employee.id, fields: Object.keys(value) },
  });
  res.json({ profile: result.data });
}));

// ── Contracts / training / disciplinary (shared CRUD) ───────────────────────

function recordRoutes({ path, table, kind, entity, guard, allowDelete }) {
  const mw = guard ? [guard] : [];

  router.post(`/employees/:id/${path}`, ...mw, wrap(async (req, res) => {
    const employee = await loadEmployee(req, parseId(req.params.id));
    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    const { value, errors } = cleanRecord(kind, req.body);
    errors.push(...crossCheck(kind, value));
    const linkErr = await checkDocumentLink(req, employee.id, value.document_id);
    if (linkErr) errors.push(linkErr);
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });

    const { data, error } = await supabase.from(table).insert({
      ...value, company_id: req.companyId, employee_id: employee.id, created_by_user_id: req.user?.userId || null,
    }).select().single();
    if (error) throw error;
    await auditFromReq(req, 'CREATE', entity, data.id, { module: 'hr', metadata: { employee_id: employee.id } });
    res.status(201).json({ record: data });
  }));

  router.put(`/${path}/:recordId`, ...mw, wrap(async (req, res) => {
    const id = parseId(req.params.recordId);
    const { data: existing, error: exErr } = await supabase.from(table).select('*')
      .eq('id', id).eq('company_id', req.companyId).maybeSingle();
    if (exErr) throw exErr;
    if (!existing) return res.status(404).json({ error: 'Record not found' });

    const { value, errors } = cleanRecord(kind, req.body, { partial: true });
    errors.push(...crossCheck(kind, { ...existing, ...value }));
    if (value.document_id !== undefined) {
      const linkErr = await checkDocumentLink(req, existing.employee_id, value.document_id);
      if (linkErr) errors.push(linkErr);
    }
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });
    if (!Object.keys(value).length) return res.json({ record: existing });

    const { data, error } = await supabase.from(table)
      .update({ ...value, updated_at: new Date().toISOString() })
      .eq('id', id).eq('company_id', req.companyId).select().single();
    if (error) throw error;
    const changes = {};
    for (const k of Object.keys(value)) if (existing[k] !== value[k]) changes[k] = { from: existing[k], to: value[k] };
    await auditFromReq(req, 'UPDATE', entity, id, { module: 'hr', metadata: { employee_id: existing.employee_id, changes } });
    res.json({ record: data });
  }));

  if (allowDelete) {
    router.delete(`/${path}/:recordId`, ...mw, wrap(async (req, res) => {
      const id = parseId(req.params.recordId);
      const { data: existing, error: exErr } = await supabase.from(table).select('*')
        .eq('id', id).eq('company_id', req.companyId).maybeSingle();
      if (exErr) throw exErr;
      if (!existing) return res.status(404).json({ error: 'Record not found' });
      const { error } = await supabase.from(table).delete().eq('id', id).eq('company_id', req.companyId);
      if (error) throw error;
      await auditFromReq(req, 'DELETE', entity, id, { module: 'hr', metadata: { employee_id: existing.employee_id, removed: existing } });
      res.json({ deleted: true });
    }));
  }
}

recordRoutes({ path: 'contracts', table: 'hr_contracts', kind: 'contract', entity: 'hr_contract', allowDelete: true });
recordRoutes({ path: 'training', table: 'hr_training', kind: 'training', entity: 'hr_training', allowDelete: true });
// Disciplinary records are never deleted — withdraw them (status = 'withdrawn') so the history stays.
recordRoutes({ path: 'disciplinary', table: 'hr_disciplinary', kind: 'disciplinary', entity: 'hr_disciplinary', guard: requireDisciplinaryRole, allowDelete: false });

// ── Documents ───────────────────────────────────────────────────────────────

router.post('/employees/:id/documents', (req, res, next) => {
  upload.single('file')(req, res, err => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 15 MB' : err.message });
    next();
  });
}, wrap(async (req, res) => {
  const employee = await loadEmployee(req, parseId(req.params.id));
  if (!employee) return res.status(404).json({ error: 'Employee not found' });
  if (!req.file || !req.file.buffer || !req.file.size) return res.status(400).json({ error: 'Choose a file to upload' });

  const { value, errors } = cleanRecord('document', req.body);
  errors.push(...crossCheck('document', value));
  if (value.category === 'disciplinary' && !canDisciplinary(req)) errors.push('only the owner or an administrator may file disciplinary documents');
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  const sha256 = sha256Hex(req.file.buffer);
  const stored = await uploadHrFile({
    companyId: req.companyId, employeeId: employee.id,
    buffer: req.file.buffer, originalFilename: req.file.originalname, contentType: req.file.mimetype,
  });
  const { data, error } = await supabase.from('hr_documents').insert({
    ...value,
    company_id: req.companyId,
    employee_id: employee.id,
    original_filename: (req.file.originalname || '').slice(0, 255) || null,
    content_type: req.file.mimetype,
    file_size_bytes: req.file.size,
    sha256,
    storage_bucket: stored.storageBucket,
    storage_path: stored.storagePath,
    uploaded_by_user_id: req.user?.userId || null,
  }).select('id, category, title, issue_date, expiry_date, note, original_filename, content_type, file_size_bytes, created_at').single();
  if (error) {
    console.error('[hr] document insert failed AFTER storage upload — orphan file:', stored.storagePath, error.message);
    throw error;
  }
  await auditFromReq(req, 'CREATE', 'hr_document', data.id, {
    module: 'hr', metadata: { employee_id: employee.id, category: data.category, sha256 },
  });
  res.status(201).json({ document: data });
}));

async function loadDocument(req, id) {
  const { data, error } = await supabase.from('hr_documents').select('*')
    .eq('id', id).eq('company_id', req.companyId).eq('status', 'active').maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (data.category === 'disciplinary' && !canDisciplinary(req)) return null;
  return data;
}

router.get('/documents/:docId/url', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const url = await getSignedDownloadUrl(doc.storage_path, 300);
  await auditFromReq(req, 'READ', 'hr_document', doc.id, { module: 'hr', metadata: { employee_id: doc.employee_id } });
  res.json({ url, expiresInSeconds: 300 });
}));

router.put('/documents/:docId', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const { value, errors } = cleanRecord('document', req.body, { partial: true });
  errors.push(...crossCheck('document', { ...doc, ...value }));
  if (value.category === 'disciplinary' && !canDisciplinary(req)) errors.push('only the owner or an administrator may file disciplinary documents');
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  const { data, error } = await supabase.from('hr_documents').update(value)
    .eq('id', doc.id).eq('company_id', req.companyId)
    .select('id, category, title, issue_date, expiry_date, note, original_filename, content_type, file_size_bytes, created_at').single();
  if (error) throw error;
  await auditFromReq(req, 'UPDATE', 'hr_document', doc.id, { module: 'hr', metadata: { employee_id: doc.employee_id, fields: Object.keys(value) } });
  res.json({ document: data });
}));

// Soft remove: the file and row stay (audit / POPIA retention), hidden from the app.
router.delete('/documents/:docId', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const { error } = await supabase.from('hr_documents').update({
    status: 'removed', removed_at: new Date().toISOString(), removed_by_user_id: req.user?.userId || null,
  }).eq('id', doc.id).eq('company_id', req.companyId);
  if (error) throw error;
  await auditFromReq(req, 'DELETE', 'hr_document', doc.id, { module: 'hr', metadata: { employee_id: doc.employee_id, soft: true } });
  res.json({ removed: true });
}));

// ── Attention list (expiring / ending) + headline numbers ───────────────────

router.get('/attention', wrap(async (req, res) => {
  const windowDays = Math.min(Math.max(parseInt(req.query.days, 10) || 60, 1), 365);
  res.json(await buildHrAttention(req.companyId, { includeDisciplinary: canDisciplinary(req), windowDays }));
}));

module.exports = router;
