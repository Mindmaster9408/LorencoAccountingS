/**
 * ============================================================================
 * Assets (`assets`) — Module Router — Phase 1 (2026-12-01)
 * ============================================================================
 * Asset register for vehicles, trailers, equipment and machinery: renewals
 * (licence disc, roadworthy, insurance…), service schedules + log, odometer /
 * hour-meter readings, fuel log, documents, and fleet metrics.
 *
 * Mounted at /api/assets behind authenticateToken + requireModule('assets') +
 * auditMiddleware (super-admin bypass, Rule F1). Every query is company-scoped
 * and every child record is checked to belong to an asset of req.companyId.
 * Every write is audit-logged (module 'assets'). Nothing is kept in browser
 * storage (Part D).
 *
 * Meter readings: asset_meter_readings is the single source of truth. Fuel and
 * service entries with a reading write a linked reading (source + source_id),
 * kept in step on edit/delete. Readings must fit the history (no rollback).
 *
 * Not in Phase 1: Ledger Leo postings / depreciation, Stockton parts, Paytime
 * company-car fringe benefit (see SESSION_HANDOFF_2026-12-01-assets.md).
 * ============================================================================
 */

const express = require('express');
const multer = require('multer');
const { supabase } = require('../../config/database');
const { requireCompany } = require('../../middleware/auth');
const { auditFromReq } = require('../../middleware/audit');
const { todaySA } = require('../../shared/utils/expiry');
const { createPrivateFileStore, sha256Hex } = require('../../shared/services/privateFileStore');
const V = require('./validation');
const { computeServiceDue, computeAssetMetrics } = require('./services/fleetService');
// Roles, overview and current meters live in services/overviewService.js (also used by Insights).
const { canSeeAssets, currentMeters: metersFor, buildFleetOverview } = require('./services/overviewService');
// Supabase returns at most 1000 rows per request (even with .range) — read every page.
// Helper lives in Paytime's services (read-only import, file untouched).
const { fetchAllRows } = require('../payroll/services/fetchAllRows');

const router = express.Router();
const files = createPrivateFileStore('asset-files');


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

const DOC_COLUMNS = 'id, asset_id, category, title, note, original_filename, content_type, file_size_bytes, created_at';

// ── Helpers ─────────────────────────────────────────────────────────────────

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function userId(req) { return req.user?.userId || null; }
function fullName(e) { return e ? ([e.first_name, e.last_name].filter(Boolean).join(' ').trim() || e.employee_code || `Employee ${e.id}`) : null; }
function bad(res, errors) { return res.status(400).json({ error: [].concat(errors).join('; ') }); }

function wrap(fn) {
  return (req, res) => fn(req, res).catch(err => {
    if (err && err.code === '23505') return res.status(409).json({ error: 'Another live asset already uses this registration number or asset code.' });
    console.error(`[assets] ${req.method} ${req.originalUrl}:`, err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
}

function requireAssetRole(req, res, next) {
  if (canSeeAssets(req.user)) return next();
  return res.status(403).json({ error: 'You do not have access to the asset register for this company.' });
}

async function loadAsset(req, id) {
  if (!id) return null;
  const { data, error } = await supabase.from('assets').select('*')
    .eq('id', id).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function loadChild(req, table, id) {
  if (!id) return null;
  const { data, error } = await supabase.from(table).select('*')
    .eq('id', id).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function employeeBelongs(req, employeeId) {
  if (employeeId == null) return true;
  const { data, error } = await supabase.from('employees').select('id')
    .eq('id', employeeId).eq('company_id', req.companyId).maybeSingle();
  if (error) throw error;
  return !!data;
}

async function documentBelongs(req, assetId, documentId) {
  if (documentId == null) return true;
  const { data, error } = await supabase.from('asset_documents').select('id')
    .eq('id', documentId).eq('company_id', req.companyId).eq('asset_id', assetId).eq('status', 'active').maybeSingle();
  if (error) throw error;
  return !!data;
}

async function meterHistory(req, assetId, excludeId) {
  let q = supabase.from('asset_meter_readings').select('id, reading_date, reading')
    .eq('company_id', req.companyId).eq('asset_id', assetId);
  if (excludeId) q = q.neq('id', excludeId);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

/** Validates a meter reading for an asset; returns an error string or null. */
async function checkMeter(req, asset, date, reading, excludeReadingId) {
  if (reading == null) return null;
  if (asset.meter_unit === 'none') return 'this asset does not track an odometer or hour meter';
  return V.checkMeterFits(await meterHistory(req, asset.id, excludeReadingId), date, reading);
}

/** Keeps the reading linked to a fuel/service entry in step (insert, update or delete). */
async function syncLinkedReading(req, assetId, source, sourceId, date, reading) {
  const { data: existing, error } = await supabase.from('asset_meter_readings').select('id')
    .eq('company_id', req.companyId).eq('asset_id', assetId).eq('source', source).eq('source_id', sourceId).maybeSingle();
  if (error) throw error;
  if (reading == null) {
    if (existing) {
      const { error: dErr } = await supabase.from('asset_meter_readings').delete().eq('id', existing.id);
      if (dErr) throw dErr;
    }
    return;
  }
  const row = { reading_date: date, reading };
  const res = existing
    ? await supabase.from('asset_meter_readings').update(row).eq('id', existing.id)
    : await supabase.from('asset_meter_readings').insert({ ...row, company_id: req.companyId, asset_id: assetId, source, source_id: sourceId, created_by_user_id: userId(req) });
  if (res.error) throw res.error;
}

async function linkedReadingId(req, assetId, source, sourceId) {
  const { data } = await supabase.from('asset_meter_readings').select('id')
    .eq('company_id', req.companyId).eq('asset_id', assetId).eq('source', source).eq('source_id', sourceId).maybeSingle();
  return data ? data.id : null;
}

/**
 * A schedule's "last service" follows the latest service logged against it.
 * If no linked service is left, the baseline entered on the schedule stays.
 */
async function recomputeSchedule(req, scheduleId) {
  if (!scheduleId) return;
  const { data: latest, error } = await supabase.from('asset_service_logs')
    .select('service_date, meter_reading')
    .eq('company_id', req.companyId).eq('schedule_id', scheduleId)
    .order('service_date', { ascending: false }).order('id', { ascending: false }).limit(1);
  if (error) throw error;
  if (!latest || !latest.length) return;
  const upd = { last_service_date: latest[0].service_date, updated_at: new Date().toISOString() };
  if (latest[0].meter_reading != null) upd.last_service_meter = latest[0].meter_reading;
  const { error: uErr } = await supabase.from('asset_service_schedules').update(upd).eq('id', scheduleId).eq('company_id', req.companyId);
  if (uErr) throw uErr;
}

function diff(before, after) {
  const changes = {};
  for (const k of Object.keys(after)) if (before[k] !== after[k]) changes[k] = { from: before[k], to: after[k] };
  return changes;
}

function currentMeters(req, assetIds) { return metersFor(req.companyId, assetIds); }

// ── Status / context ────────────────────────────────────────────────────────

router.get('/status', (req, res) => res.json({ module: 'assets', status: 'active', version: '0.1.0' }));

router.use(requireCompany);
router.use(requireAssetRole);

router.get('/context', wrap(async (req, res) => {
  const { data: company } = await supabase.from('companies').select('id, company_name, trading_name')
    .eq('id', req.companyId).maybeSingle();
  const { data: emps, error } = await fetchAllRows(() => supabase.from('employees').select('id, first_name, last_name, employee_code')
    .eq('company_id', req.companyId).eq('is_active', true));
  if (emps) emps.sort((a, b) => String(a.first_name || '').localeCompare(String(b.first_name || '')));
  if (error) throw error;
  res.json({
    company: { id: req.companyId, name: company ? (company.trading_name || company.company_name) : null },
    user: { name: req.user?.fullName || req.user?.username || null, role: req.user?.role || null },
    employees: (emps || []).map(e => ({ id: e.id, name: fullName(e) })),
    today: todaySA(),
  });
}));

// ── Overview: KPIs, attention, cost trend ───────────────────────────────────

router.get('/overview', wrap(async (req, res) => {
  const windowDays = Math.min(Math.max(parseInt(req.query.days, 10) || 60, 1), 365);
  res.json(await buildFleetOverview(req.companyId, { windowDays }));
}));

// ── Assets ──────────────────────────────────────────────────────────────────

router.get('/assets', wrap(async (req, res) => {
  const { data, error } = await fetchAllRows(() => {
    let q = supabase.from('assets').select('*').eq('company_id', req.companyId);
    if (req.query.status === 'live' || !req.query.status) q = q.not('status', 'in', '(disposed,sold)');
    else if (V.ASSET_STATUSES.includes(req.query.status)) q = q.eq('status', req.query.status);
    if (V.ASSET_TYPES.includes(req.query.type)) q = q.eq('asset_type', req.query.type);
    return q;
  });
  if (error) throw error;
  const list = (data || []).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const ids = list.map(a => a.id);
  const empIds = [...new Set(list.map(a => a.assigned_employee_id).filter(Boolean))];
  const [meters, emps] = await Promise.all([
    currentMeters(req, ids),
    empIds.length ? fetchAllRows(() => supabase.from('employees').select('id, first_name, last_name, employee_code').eq('company_id', req.companyId)) : Promise.resolve({ data: [] }),
  ]);
  if (emps.error) throw emps.error;
  const empNames = new Map((emps.data || []).map(e => [e.id, fullName(e)]));
  res.json({
    assets: list.map(a => ({
      id: a.id, name: a.name, asset_code: a.asset_code, asset_type: a.asset_type, status: a.status,
      make: a.make, model: a.model, model_year: a.model_year, registration_number: a.registration_number,
      meter_unit: a.meter_unit, current_meter: meters.has(a.id) ? meters.get(a.id) : null,
      assigned_employee_id: a.assigned_employee_id, assigned_name: empNames.get(a.assigned_employee_id) || null,
      location: a.location,
    })),
  });
}));

router.post('/assets', wrap(async (req, res) => {
  const { value, errors } = V.cleanRecord('asset', req.body);
  errors.push(...V.crossCheck('asset', { status: 'active', ...value }));
  if (!(await employeeBelongs(req, value.assigned_employee_id))) errors.push('assigned_employee_id is not an employee of this company');
  if (errors.length) return bad(res, errors);
  if (value.registration_number) value.registration_number = value.registration_number.toUpperCase().replace(/\s+/g, ' ');
  const { data, error } = await supabase.from('assets').insert({ ...value, company_id: req.companyId, created_by_user_id: userId(req) }).select().single();
  if (error) throw error;
  await auditFromReq(req, 'CREATE', 'asset', data.id, { module: 'assets', metadata: { name: data.name, asset_type: data.asset_type } });
  res.status(201).json({ asset: data });
}));

router.get('/assets/:id', wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const today = todaySA();
  const from12 = `${Number(today.slice(0, 4)) - 1}-${today.slice(5, 10)}`;
  const by = table => supabase.from(table).select('*').eq('company_id', req.companyId).eq('asset_id', asset.id);

  const [renewals, schedules, services, fuel, readings, docs, emp] = await Promise.all([
    by('asset_renewals').order('expiry_date', { ascending: false }),
    by('asset_service_schedules').order('name'),
    by('asset_service_logs').order('service_date', { ascending: false }).order('id', { ascending: false }).limit(200),
    by('asset_fuel_logs').order('fill_date', { ascending: false }).order('id', { ascending: false }).limit(500),
    by('asset_meter_readings').order('reading_date', { ascending: false }).order('reading', { ascending: false }).limit(1000),
    supabase.from('asset_documents').select(DOC_COLUMNS).eq('company_id', req.companyId).eq('asset_id', asset.id).eq('status', 'active').order('created_at', { ascending: false }),
    asset.assigned_employee_id
      ? supabase.from('employees').select('id, first_name, last_name, employee_code').eq('id', asset.assigned_employee_id).eq('company_id', req.companyId).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  for (const r of [renewals, schedules, services, fuel, readings, docs, emp]) if (r.error) throw r.error;

  const meter = readings.data && readings.data.length ? Number(readings.data[0].reading) : null;
  const inPeriod = (d) => d >= from12 && d <= today;
  const metrics12 = computeAssetMetrics({
    fuel: (fuel.data || []).filter(f => inPeriod(f.fill_date)),
    services: (services.data || []).filter(s => inPeriod(s.service_date)),
    renewals: (renewals.data || []).filter(r => r.cost != null && inPeriod(r.issue_date || String(r.created_at).slice(0, 10))),
    readings: readings.data || [], from: from12, to: today,
  });

  res.json({
    asset: { ...asset, assigned_name: fullName(emp.data), current_meter: meter },
    renewals: renewals.data || [],
    schedules: (schedules.data || []).map(s => ({ ...s, due: computeServiceDue(s, meter, today) })),
    services: services.data || [],
    fuel: fuel.data || [],
    readings: (readings.data || []).slice(0, 50),
    documents: docs.data || [],
    metrics12: { from: from12, to: today, ...metrics12 },
  });
}));

router.put('/assets/:id', wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const { value, errors } = V.cleanRecord('asset', req.body, { partial: true });
  errors.push(...V.crossCheck('asset', { ...asset, ...value }));
  if (value.assigned_employee_id !== undefined && !(await employeeBelongs(req, value.assigned_employee_id))) errors.push('assigned_employee_id is not an employee of this company');
  if (errors.length) return bad(res, errors);
  if (value.registration_number) value.registration_number = value.registration_number.toUpperCase().replace(/\s+/g, ' ');
  if (!Object.keys(value).length) return res.json({ asset });
  const { data, error } = await supabase.from('assets').update({ ...value, updated_at: new Date().toISOString() })
    .eq('id', asset.id).eq('company_id', req.companyId).select().single();
  if (error) throw error;
  await auditFromReq(req, 'UPDATE', 'asset', asset.id, { module: 'assets', metadata: { changes: diff(asset, value) } });
  res.json({ asset: data });
}));
// Assets are never deleted — set status 'disposed' or 'sold' (history and costs stay).

// ── Renewals ────────────────────────────────────────────────────────────────

router.post('/assets/:id/renewals', wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const { value, errors } = V.cleanRecord('renewal', req.body);
  errors.push(...V.crossCheck('renewal', value));
  if (!(await documentBelongs(req, asset.id, value.document_id))) errors.push('document_id is not an active document of this asset');
  if (errors.length) return bad(res, errors);

  const { data, error } = await supabase.from('asset_renewals').insert({
    ...value, company_id: req.companyId, asset_id: asset.id, created_by_user_id: userId(req),
  }).select().single();
  if (error) throw error;
  // Renewing replaces the previous active renewal of the same type (history kept).
  const { error: rErr } = await supabase.from('asset_renewals').update({ status: 'replaced', updated_at: new Date().toISOString() })
    .eq('company_id', req.companyId).eq('asset_id', asset.id).eq('renewal_type', data.renewal_type)
    .eq('status', 'active').neq('id', data.id).lte('expiry_date', data.expiry_date);
  if (rErr) throw rErr;
  await auditFromReq(req, 'CREATE', 'asset_renewal', data.id, { module: 'assets', metadata: { asset_id: asset.id, renewal_type: data.renewal_type, expiry_date: data.expiry_date } });
  res.status(201).json({ record: data });
}));

// ── Generic child-record update / delete (renewals, schedules) ──────────────

function childUpdateDelete({ path, table, kind, entity, onDelete }) {
  router.put(`/${path}/:rid`, wrap(async (req, res) => {
    const row = await loadChild(req, table, parseId(req.params.rid));
    if (!row) return res.status(404).json({ error: 'Record not found' });
    const { value, errors } = V.cleanRecord(kind, req.body, { partial: true });
    errors.push(...V.crossCheck(kind, { ...row, ...value }));
    if (value.document_id !== undefined && !(await documentBelongs(req, row.asset_id, value.document_id))) errors.push('document_id is not an active document of this asset');
    if (errors.length) return bad(res, errors);
    if (!Object.keys(value).length) return res.json({ record: row });
    const { data, error } = await supabase.from(table).update({ ...value, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('company_id', req.companyId).select().single();
    if (error) throw error;
    await auditFromReq(req, 'UPDATE', entity, row.id, { module: 'assets', metadata: { asset_id: row.asset_id, changes: diff(row, value) } });
    res.json({ record: data });
  }));
  router.delete(`/${path}/:rid`, wrap(async (req, res) => {
    const row = await loadChild(req, table, parseId(req.params.rid));
    if (!row) return res.status(404).json({ error: 'Record not found' });
    const { error } = await supabase.from(table).delete().eq('id', row.id).eq('company_id', req.companyId);
    if (error) throw error;
    if (onDelete) await onDelete(req, row);
    await auditFromReq(req, 'DELETE', entity, row.id, { module: 'assets', metadata: { asset_id: row.asset_id, removed: row } });
    res.json({ deleted: true });
  }));
}
childUpdateDelete({ path: 'renewals', table: 'asset_renewals', kind: 'renewal', entity: 'asset_renewal' });
childUpdateDelete({ path: 'schedules', table: 'asset_service_schedules', kind: 'schedule', entity: 'asset_service_schedule' });

// ── Service schedules ───────────────────────────────────────────────────────

router.post('/assets/:id/schedules', wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const { value, errors } = V.cleanRecord('schedule', req.body);
  errors.push(...V.crossCheck('schedule', value));
  if (value.interval_meter && asset.meter_unit === 'none') errors.push('this asset does not track an odometer or hour meter — use an interval in months');
  if (errors.length) return bad(res, errors);
  const { data, error } = await supabase.from('asset_service_schedules').insert({
    ...value, company_id: req.companyId, asset_id: asset.id, created_by_user_id: userId(req),
  }).select().single();
  if (error) throw error;
  await auditFromReq(req, 'CREATE', 'asset_service_schedule', data.id, { module: 'assets', metadata: { asset_id: asset.id } });
  res.status(201).json({ record: data });
}));

// ── Service log + fuel log (both may carry a meter reading) ─────────────────

function meteredLogRoutes({ path, table, kind, entity, dateField, source }) {
  router.post(`/assets/:id/${path}`, wrap(async (req, res) => {
    const asset = await loadAsset(req, parseId(req.params.id));
    if (!asset) return res.status(404).json({ error: 'Asset not found' });
    const { value, errors } = V.cleanRecord(kind, req.body);
    errors.push(...V.crossCheck(kind, value, { today: todaySA() }));
    if (kind === 'service' && value.schedule_id != null) {
      const sch = await loadChild(req, 'asset_service_schedules', value.schedule_id);
      if (!sch || sch.asset_id !== asset.id) errors.push('schedule_id is not a schedule of this asset');
    }
    if (kind === 'fuel' && !(await employeeBelongs(req, value.driver_employee_id))) errors.push('driver_employee_id is not an employee of this company');
    if (!(await documentBelongs(req, asset.id, value.document_id))) errors.push('document_id is not an active document of this asset');
    if (!errors.length) {
      const meterErr = await checkMeter(req, asset, value[dateField], value.meter_reading);
      if (meterErr) errors.push(meterErr);
    }
    if (errors.length) return bad(res, errors);

    const { data, error } = await supabase.from(table).insert({
      ...value, company_id: req.companyId, asset_id: asset.id, created_by_user_id: userId(req),
    }).select().single();
    if (error) throw error;
    await syncLinkedReading(req, asset.id, source, data.id, data[dateField], data.meter_reading);
    if (kind === 'service') await recomputeSchedule(req, data.schedule_id);
    await auditFromReq(req, 'CREATE', entity, data.id, { module: 'assets', metadata: { asset_id: asset.id, cost: data.cost } });
    res.status(201).json({ record: data });
  }));

  router.put(`/${path}/:rid`, wrap(async (req, res) => {
    const row = await loadChild(req, table, parseId(req.params.rid));
    if (!row) return res.status(404).json({ error: 'Record not found' });
    const asset = await loadAsset(req, row.asset_id);
    const { value, errors } = V.cleanRecord(kind, req.body, { partial: true });
    const merged = { ...row, ...value };
    errors.push(...V.crossCheck(kind, merged, { today: todaySA() }));
    if (kind === 'service' && value.schedule_id != null) {
      const sch = await loadChild(req, 'asset_service_schedules', value.schedule_id);
      if (!sch || sch.asset_id !== row.asset_id) errors.push('schedule_id is not a schedule of this asset');
    }
    if (kind === 'fuel' && value.driver_employee_id !== undefined && !(await employeeBelongs(req, value.driver_employee_id))) errors.push('driver_employee_id is not an employee of this company');
    if (value.document_id !== undefined && !(await documentBelongs(req, row.asset_id, value.document_id))) errors.push('document_id is not an active document of this asset');
    if (!errors.length && merged.meter_reading != null) {
      const linked = await linkedReadingId(req, row.asset_id, source, row.id);
      const meterErr = await checkMeter(req, asset, merged[dateField], Number(merged.meter_reading), linked);
      if (meterErr) errors.push(meterErr);
    }
    if (errors.length) return bad(res, errors);
    if (!Object.keys(value).length) return res.json({ record: row });

    const { data, error } = await supabase.from(table).update({ ...value, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('company_id', req.companyId).select().single();
    if (error) throw error;
    await syncLinkedReading(req, row.asset_id, source, row.id, data[dateField], data.meter_reading);
    if (kind === 'service') {
      await recomputeSchedule(req, data.schedule_id);
      if (row.schedule_id && row.schedule_id !== data.schedule_id) await recomputeSchedule(req, row.schedule_id);
    }
    await auditFromReq(req, 'UPDATE', entity, row.id, { module: 'assets', metadata: { asset_id: row.asset_id, changes: diff(row, value) } });
    res.json({ record: data });
  }));

  router.delete(`/${path}/:rid`, wrap(async (req, res) => {
    const row = await loadChild(req, table, parseId(req.params.rid));
    if (!row) return res.status(404).json({ error: 'Record not found' });
    const { error } = await supabase.from(table).delete().eq('id', row.id).eq('company_id', req.companyId);
    if (error) throw error;
    await syncLinkedReading(req, row.asset_id, source, row.id, null, null);
    if (kind === 'service') await recomputeSchedule(req, row.schedule_id);
    await auditFromReq(req, 'DELETE', entity, row.id, { module: 'assets', metadata: { asset_id: row.asset_id, removed: row } });
    res.json({ deleted: true });
  }));
}
meteredLogRoutes({ path: 'services', table: 'asset_service_logs', kind: 'service', entity: 'asset_service_log', dateField: 'service_date', source: 'service' });
meteredLogRoutes({ path: 'fuel', table: 'asset_fuel_logs', kind: 'fuel', entity: 'asset_fuel_log', dateField: 'fill_date', source: 'fuel' });

// ── Manual meter readings ───────────────────────────────────────────────────

router.post('/assets/:id/readings', wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  const { value, errors } = V.cleanRecord('reading', req.body);
  errors.push(...V.crossCheck('reading', value, { today: todaySA() }));
  if (!errors.length) {
    const meterErr = await checkMeter(req, asset, value.reading_date, value.reading);
    if (meterErr) errors.push(meterErr);
  }
  if (errors.length) return bad(res, errors);
  const { data, error } = await supabase.from('asset_meter_readings').insert({
    ...value, company_id: req.companyId, asset_id: asset.id, source: 'manual', created_by_user_id: userId(req),
  }).select().single();
  if (error) throw error;
  await auditFromReq(req, 'CREATE', 'asset_meter_reading', data.id, { module: 'assets', metadata: { asset_id: asset.id, reading: data.reading } });
  res.status(201).json({ record: data });
}));

router.delete('/readings/:rid', wrap(async (req, res) => {
  const row = await loadChild(req, 'asset_meter_readings', parseId(req.params.rid));
  if (!row) return res.status(404).json({ error: 'Record not found' });
  if (row.source !== 'manual') return res.status(409).json({ error: 'This reading belongs to a fuel or service entry — change it there.' });
  const { error } = await supabase.from('asset_meter_readings').delete().eq('id', row.id).eq('company_id', req.companyId);
  if (error) throw error;
  await auditFromReq(req, 'DELETE', 'asset_meter_reading', row.id, { module: 'assets', metadata: { asset_id: row.asset_id, removed: row } });
  res.json({ deleted: true });
}));

// ── Documents ───────────────────────────────────────────────────────────────

router.post('/assets/:id/documents', (req, res, next) => {
  upload.single('file')(req, res, err => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 15 MB' : err.message });
    next();
  });
}, wrap(async (req, res) => {
  const asset = await loadAsset(req, parseId(req.params.id));
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!req.file || !req.file.buffer || !req.file.size) return bad(res, 'Choose a file to upload');
  const { value, errors } = V.cleanRecord('document', req.body);
  if (errors.length) return bad(res, errors);

  const sha256 = sha256Hex(req.file.buffer);
  const stored = await files.upload({
    companyId: req.companyId, ownerId: asset.id, buffer: req.file.buffer,
    originalFilename: req.file.originalname, contentType: req.file.mimetype,
  });
  const { data, error } = await supabase.from('asset_documents').insert({
    ...value, company_id: req.companyId, asset_id: asset.id,
    original_filename: (req.file.originalname || '').slice(0, 255) || null,
    content_type: req.file.mimetype, file_size_bytes: req.file.size, sha256,
    storage_bucket: stored.storageBucket, storage_path: stored.storagePath, uploaded_by_user_id: userId(req),
  }).select(DOC_COLUMNS).single();
  if (error) {
    console.error('[assets] document insert failed AFTER storage upload — orphan file:', stored.storagePath, error.message);
    throw error;
  }
  await auditFromReq(req, 'CREATE', 'asset_document', data.id, { module: 'assets', metadata: { asset_id: asset.id, category: data.category, sha256 } });
  res.status(201).json({ document: data });
}));

async function loadDocument(req, id) {
  const { data, error } = await supabase.from('asset_documents').select('*')
    .eq('id', id).eq('company_id', req.companyId).eq('status', 'active').maybeSingle();
  if (error) throw error;
  return data || null;
}

router.get('/documents/:docId/url', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const url = await files.signedUrl(doc.storage_path, 300);
  await auditFromReq(req, 'READ', 'asset_document', doc.id, { module: 'assets', metadata: { asset_id: doc.asset_id } });
  res.json({ url, expiresInSeconds: 300 });
}));

router.put('/documents/:docId', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const { value, errors } = V.cleanRecord('document', req.body, { partial: true });
  if (errors.length) return bad(res, errors);
  const { data, error } = await supabase.from('asset_documents').update(value)
    .eq('id', doc.id).eq('company_id', req.companyId).select(DOC_COLUMNS).single();
  if (error) throw error;
  await auditFromReq(req, 'UPDATE', 'asset_document', doc.id, { module: 'assets', metadata: { asset_id: doc.asset_id, fields: Object.keys(value) } });
  res.json({ document: data });
}));

router.delete('/documents/:docId', wrap(async (req, res) => {
  const doc = await loadDocument(req, parseId(req.params.docId));
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  const { error } = await supabase.from('asset_documents').update({
    status: 'removed', removed_at: new Date().toISOString(), removed_by_user_id: userId(req),
  }).eq('id', doc.id).eq('company_id', req.companyId);
  if (error) throw error;
  await auditFromReq(req, 'DELETE', 'asset_document', doc.id, { module: 'assets', metadata: { asset_id: doc.asset_id, soft: true } });
  res.json({ removed: true });
}));

module.exports = router;
