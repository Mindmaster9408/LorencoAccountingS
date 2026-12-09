/**
 * ============================================================================
 * PAYE Reconciliation Routes — Payroll Module
 * ============================================================================
 * Provides backend-driven aggregation of payroll data for PAYE reconciliation.
 * Replaces the localStorage-based ReconService.buildPayrollTotals() approach.
 *
 * Data sources (in priority order):
 *   1. payroll_transactions — for finalized payroll runs processed through Paytime
 *   2. payroll_historical   — for imported historical data (mid-year starts, migrations)
 *
 * Both are aggregated per period and merged so the reconciliation page sees a
 * unified view regardless of whether data came from live payroll or CSV import.
 * ============================================================================
 */

const express = require('express');
const { employeeTaxIssues } = require('../../../shared/utils/saIdentity');
const { supabase } = require('../../../config/database');
const Irp5ItemCheck = require('../services/irp5ItemCheck');
const Easyfile = require('../services/easyfileExport');
const UifDeclaration = require('../services/uifDeclaration');
const UifSubmission = require('../services/uifSubmission');
const Email = require('../../../shared/services/email');
const { auditFromReq } = require('../../../middleware/audit');
// Audit 2026-11-18 H2: Supabase returns at most 1000 rows per request — page through.
const { fetchAllRows } = require('../services/fetchAllRows');
const { authenticateToken, requireCompany, requirePermission } = require('../../../middleware/auth');

const router = express.Router();

router.use(authenticateToken);
router.use(requireCompany);

// ─── SA Tax Year Helpers ─────────────────────────────────────────────────────

/**
 * Given 'YYYY/YYYY' tax year label, return { startPeriod, endPeriod } as 'YYYY-MM'.
 * SA tax year: March (03) of first year → February (02) of second year.
 * e.g. '2025/2026' → { startPeriod: '2025-03', endPeriod: '2026-02' }
 */
function taxYearToDateRange(taxYear) {
  const [y1, y2] = taxYear.split('/').map(Number);
  if (!y1 || !y2) throw new Error('Invalid tax year format. Use YYYY/YYYY');
  return {
    startDate: `${y1}-03-01`,
    endDate:   `${y2}-02-28`
  };
}

/**
 * Derives 'YYYY/YYYY' tax year label from a period string 'YYYY-MM'.
 */
function taxYearForPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  return m >= 3 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}

/**
 * Returns sorted list of unique 'YYYY-MM' periods between startDate and endDate.
 */
function generatePeriods(startDate, endDate) {
  const periods = [];
  const [sy, sm] = startDate.split('-').map(Number);
  const [ey, em] = endDate.split('-').map(Number);
  let y = sy, m = sm;
  while (y < ey || (y === ey && m <= em)) {
    periods.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return periods;
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/**
 * GET /api/payroll/recon/tax-years
 * Returns a list of tax years for which this company has payroll data.
 * Used to populate the tax year selector on the reconciliation page.
 */
router.get('/tax-years', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    const companyId = req.companyId;

    // Get distinct periods from payroll_historical
    const { data: histRows } = await fetchAllRows(() => supabase
      .from('payroll_historical')
      .select('period_key')
      .eq('company_id', companyId));

    // Get distinct periods from payroll_transactions (via payroll_periods join)
    const { data: txRows } = await supabase
      .from('payroll_transactions')
      .select('payroll_periods(period_key)')
      .eq('company_id', companyId);

    // Get distinct periods from payroll_snapshots (finalized live payroll runs)
    const { data: snapTaxRows } = await fetchAllRows(() => supabase
      .from('payroll_snapshots')
      .select('period_key')
      .eq('company_id', companyId)
      .eq('is_locked', true));

    const seen = new Set();
    (histRows || []).forEach(r => { if (r.period_key) seen.add(taxYearForPeriod(r.period_key)); });
    (txRows || []).forEach(r => {
      const pk = r.payroll_periods?.period_key;
      if (pk) seen.add(taxYearForPeriod(pk));
    });
    (snapTaxRows || []).forEach(r => { if (r.period_key) seen.add(taxYearForPeriod(r.period_key)); });

    // Always include the current tax year even if no data yet
    const now = new Date();
    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();
    const currentTY = currentMonth >= 3 ? `${currentYear}/${currentYear + 1}` : `${currentYear - 1}/${currentYear}`;
    seen.add(currentTY);

    const taxYears = Array.from(seen).sort().reverse();
    res.json({ taxYears, currentTaxYear: currentTY });
  } catch (err) {
    console.error('PAYE recon tax-years error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/payroll/recon/summary?taxYear=YYYY/YYYY
 *
 * Returns per-period PAYE/UIF/SDL aggregates for the given tax year.
 * Merges data from both payroll_transactions (live payroll) and
 * payroll_historical (imported data).
 *
 * Response:
 * {
 *   taxYear: '2025/2026',
 *   periods: ['2025-03', '2025-04', ...],
 *   totals: {
 *     'YYYY-MM': { gross, paye, uif, sdl, net, employeeCount, source }
 *   },
 *   employees: [
 *     { employee_id, full_name, periods: { 'YYYY-MM': { gross, paye, uif, sdl, net } } }
 *   ],
 *   annualTotals: { gross, paye, uif, sdl, net }
 * }
 */
router.get('/summary', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    const { taxYear } = req.query;
    if (!taxYear) return res.status(400).json({ error: 'taxYear is required (format: YYYY/YYYY)' });

    const companyId = req.companyId;
    let startDate, endDate;
    try {
      ({ startDate, endDate } = taxYearToDateRange(taxYear));
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const periods = generatePeriods(startDate, endDate);

    // ── 0. Fetch employee names lookup (separate query — no FK between snapshots and employees) ──
    const { data: empRows } = await supabase
      .from('employees')
      .select('id, first_name, last_name')
      .eq('company_id', companyId);
    const empLookup = {};
    for (const e of (empRows || [])) empLookup[e.id] = e;

    // ── 1. Aggregate from payroll_snapshots (finalized live payroll runs) ─────
    // This is the authoritative source for all payroll run through Paytime.
    // payroll_transactions is a legacy table never written by the batch run system.
    // NOTE: No FK exists between payroll_snapshots and employees, so join is done
    //       via the separate empLookup map above.
    const { data: snapData, error: snapErr } = await fetchAllRows(() => supabase
      .from('payroll_snapshots')
      .select('employee_id, period_key, calculation_output, calculation_input, created_at')
      .eq('company_id', companyId)
      .eq('is_locked', true)
      .in('period_key', periods));

    if (snapErr) throw new Error(snapErr.message);

    // Deduplicate: keep most recent locked snapshot per employee+period.
    // (Multiple drafts may exist for the same employee+period before finalization.)
    const snapDedup = {};
    for (const snap of (snapData || [])) {
      const key = `${snap.employee_id}_${snap.period_key}`;
      if (!snapDedup[key] || snap.created_at > snapDedup[key].created_at) {
        snapDedup[key] = snap;
      }
    }
    // Keys that have a finalized snapshot — historical data will yield to these
    const snapshotKeys = new Set(Object.keys(snapDedup));

    // ── 2. Aggregate from payroll_historical (imported/CSV data) ─────────────
    // select('*') so an sdl column is used when it exists (spec 09 RS-05).
    const { data: histData, error: hErr } = await fetchAllRows(() => supabase
      .from('payroll_historical')
      .select('*')
      .eq('company_id', companyId)
      .in('period_key', periods));

    if (hErr) throw new Error(hErr.message);

    // ── 3. Build merged per-period, per-employee map ─────────────────────────
    // Structure: empMap[empId] = { name, periods: { 'YYYY-MM': { gross, paye, uif, sdl, net,
    //   basic, overtime, shorttime, voluntary_tax, deductions } } }
    const empMap = {};

    function ensureEmp(id) {
      if (!empMap[id]) {
        const e = empLookup[id];
        const name = e ? `${e.first_name || ''} ${e.last_name || ''}`.trim() : `Employee ${id}`;
        empMap[id] = { employee_id: id, full_name: name, periods: {} };
      }
    }

    // extra: optional enriched fields { basic, overtime, shorttime, voluntary_tax, deductions }
    // uif = EMPLOYEE UIF (a deduction on the payslip); uifEmployer = the employer's matching 1%.
    function addToPeriod(empId, periodKey, gross, paye, uif, sdl, net, extra, uifEmployer) {
      if (!empMap[empId].periods[periodKey]) {
        empMap[empId].periods[periodKey] = {
          gross: 0, paye: 0, uif: 0, uif_employer: 0, sdl: 0, net: 0,
          basic: 0, overtime: 0, shorttime: 0, voluntary_tax: 0, deductions: 0
        };
      }
      const p = empMap[empId].periods[periodKey];
      p.gross += parseFloat(gross) || 0;
      p.paye  += parseFloat(paye)  || 0;
      p.uif   += parseFloat(uif)   || 0;
      p.uif_employer += parseFloat(uifEmployer) || 0;
      p.sdl   += parseFloat(sdl)   || 0;
      p.net   += parseFloat(net)   || 0;
      if (extra) {
        // Enriched fields are set (not accumulated) since one snapshot per employee+period
        p.basic         = parseFloat(extra.basic)        || 0;
        p.overtime      = parseFloat(extra.overtime)     || 0;
        p.shorttime     = parseFloat(extra.shorttime)    || 0;
        p.voluntary_tax = parseFloat(extra.voluntary_tax)|| 0;
        p.deductions    = parseFloat(extra.deductions)   || 0;
      }
    }

    // Historical: only add periods NOT covered by a locked snapshot
    for (const h of (histData || [])) {
      const key = `${h.employee_id}_${h.period_key}`;
      if (snapshotKeys.has(key)) continue; // snapshot takes precedence
      ensureEmp(h.employee_id);
      // Employer UIF matches employee UIF (UI Contributions Act); SDL as imported when present.
      addToPeriod(h.employee_id, h.period_key, h.gross, h.paye, h.uif, h.sdl || 0, h.net, null, h.uif);
    }

    // Snapshots: authoritative source — always included, override historical for same period
    for (const snap of Object.values(snapDedup)) {
      const out = snap.calculation_output || {};
      const inp = snap.calculation_input  || {};
      ensureEmp(snap.employee_id);
      addToPeriod(snap.employee_id, snap.period_key,
        out.gross, out.paye, out.uif, out.sdl, out.net,
        {
          basic:         inp.basic_salary,
          overtime:      out.overtimeAmount,
          shorttime:     out.shortTimeAmount,
          voluntary_tax: (out.voluntary_paye_adjustment !== undefined ? out.voluntary_paye_adjustment : out.voluntary_overdeduction),
          deductions:    out.deductions
        },
        // Employer UIF: stored by the engine since 2026 (and by the imports); older snapshots
        // pre-date the field — the employer matches the employee's 1% by law.
        typeof out.uif_employer === 'number' ? out.uif_employer : out.uif
      );
    }

    // ── 4. Build period-level totals ─────────────────────────────────────────
    // Period `uif` is the EMP201 UIF = employee + employer (spec 09 RS-02, finding W7 —
    // it used to be the employee 1% only, so it never matched the SARS EMP201).
    // uif_employee / uif_employer give the split.
    const emptyTotal = () => ({ gross: 0, paye: 0, uif: 0, uif_employee: 0, uif_employer: 0, sdl: 0, net: 0, employeeCount: 0 });
    const totals = {};
    periods.forEach(p => { totals[p] = emptyTotal(); });

    const employees = Object.values(empMap);
    for (const emp of employees) {
      for (const [period, vals] of Object.entries(emp.periods)) {
        if (!totals[period]) totals[period] = emptyTotal();
        totals[period].gross        += vals.gross;
        totals[period].paye         += vals.paye;
        totals[period].uif_employee += vals.uif;
        totals[period].uif_employer += vals.uif_employer;
        totals[period].sdl          += vals.sdl;
        totals[period].net          += vals.net;
        totals[period].employeeCount++;
      }
    }

    // Round all period totals
    const rnd = n => Math.round(n * 100) / 100;
    for (const p of Object.keys(totals)) {
      const t = totals[p];
      t.gross        = rnd(t.gross);
      t.paye         = rnd(t.paye);
      t.uif_employee = rnd(t.uif_employee);
      t.uif_employer = rnd(t.uif_employer);
      t.uif          = rnd(t.uif_employee + t.uif_employer);
      t.sdl          = rnd(t.sdl);
      t.net          = rnd(t.net);
      t.total        = rnd(t.paye + t.uif + t.sdl);
    }

    // Round employee period values
    for (const emp of employees) {
      for (const [, vals] of Object.entries(emp.periods)) {
        vals.gross          = Math.round(vals.gross          * 100) / 100;
        vals.paye           = Math.round(vals.paye           * 100) / 100;
        vals.uif            = Math.round(vals.uif            * 100) / 100;
        vals.uif_employer   = Math.round(vals.uif_employer   * 100) / 100;
        vals.sdl            = Math.round(vals.sdl            * 100) / 100;
        vals.net            = Math.round(vals.net            * 100) / 100;
        vals.basic          = Math.round(vals.basic          * 100) / 100;
        vals.overtime       = Math.round(vals.overtime       * 100) / 100;
        vals.shorttime      = Math.round(vals.shorttime      * 100) / 100;
        vals.voluntary_tax  = Math.round(vals.voluntary_tax  * 100) / 100;
        vals.deductions     = Math.round(vals.deductions     * 100) / 100;
      }
    }

    // ── 5. Annual totals ─────────────────────────────────────────────────────
    const annualTotals = { gross: 0, paye: 0, uif: 0, uif_employee: 0, uif_employer: 0, sdl: 0, net: 0 };
    for (const t of Object.values(totals)) {
      annualTotals.gross        += t.gross;
      annualTotals.paye         += t.paye;
      annualTotals.uif_employee += t.uif_employee;
      annualTotals.uif_employer += t.uif_employer;
      annualTotals.sdl          += t.sdl;
      annualTotals.net          += t.net;
    }
    annualTotals.gross        = Math.round(annualTotals.gross * 100) / 100;
    annualTotals.paye         = Math.round(annualTotals.paye  * 100) / 100;
    annualTotals.uif_employee = Math.round(annualTotals.uif_employee * 100) / 100;
    annualTotals.uif_employer = Math.round(annualTotals.uif_employer * 100) / 100;
    annualTotals.uif          = Math.round((annualTotals.uif_employee + annualTotals.uif_employer) * 100) / 100;
    annualTotals.sdl   = Math.round(annualTotals.sdl   * 100) / 100;
    annualTotals.net   = Math.round(annualTotals.net   * 100) / 100;
    annualTotals.total = Math.round((annualTotals.paye + annualTotals.uif + annualTotals.sdl) * 100) / 100;

    res.json({ taxYear, periods, totals, employees, annualTotals });
  } catch (err) {
    console.error('PAYE recon summary error:', err);
    res.status(500).json({ error: 'Failed to generate PAYE reconciliation summary' });
  }
});

/**
 * GET /api/payroll/recon/emp501?taxYear=YYYY/YYYY
 *
 * EMP501 / IRP5 annual reconciliation foundation.
 * Returns per-employee annual aggregates with IRP5 code breakdowns.
 *
 * This is the FOUNDATION for IRP5 certificate generation. It does NOT produce
 * a SARS-submission-ready file — that requires additional formatting work
 * (see FOLLOW-UP NOTE below).
 *
 * FOLLOW-UP NOTE
 * - Area: EMP501 / IRP5 Submission
 * - What is done now: per-employee annual aggregate with IRP5 code assignments
 * - What still needs: SARS-specified XML/EMP501 file format for e@syFile submission
 * - Risk if not done: Manual reconciliation only, no digital submission to SARS
 * - Recommended next step: Build IRP5 PDF certificate per employee + EMP501 XML export
 */
router.get('/emp501', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    const { taxYear } = req.query;
    if (!taxYear) return res.status(400).json({ error: 'taxYear is required (format: YYYY/YYYY)' });

    const companyId = req.companyId;
    let startDate, endDate;
    try {
      ({ startDate, endDate } = taxYearToDateRange(taxYear));
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const periods = generatePeriods(startDate, endDate);

    // Fetch employee details lookup (separate query — no FK between payroll_snapshots and employees)
    const { data: empRows501 } = await supabase
      .from('employees')
      .select('id, first_name, last_name, id_number, tax_number, email')
      .eq('company_id', companyId);
    const empLookup501 = {};
    for (const e of (empRows501 || [])) empLookup501[e.id] = e;

    let emp501Records = [];

    // Aggregate from payroll_snapshots (authoritative source — replaces payroll_transactions)
    // NOTE: No FK exists between payroll_snapshots and employees, so join is done
    //       via the separate empLookup501 map above.
    const { data: snapRows501, error: snap501Err } = await fetchAllRows(() => supabase
      .from('payroll_snapshots')
      .select('employee_id, period_key, calculation_output, calculation_input, created_at')
      .eq('company_id', companyId)
      .eq('is_locked', true)
      .in('period_key', periods));

    if (snap501Err) throw new Error(snap501Err.message);

    // Deduplicate per employee+period (latest wins)
    const snapDedup501 = {};
    for (const s of (snapRows501 || [])) {
      const key = `${s.employee_id}_${s.period_key}`;
      if (!snapDedup501[key] || s.created_at > snapDedup501[key].created_at) {
        snapDedup501[key] = s;
      }
    }

    // Spec 04 IT-05 (Ruan 2026-10-14): an IRP5 is blocked while an item used in the tax
    // year has no IRP5 code (earnings, employer contributions, pre-tax deductions).
    const codeSource501 = await Irp5ItemCheck.loadCodeSource(supabase, companyId);
    const missing501 = {};

    // Aggregate per employee across all periods
    const empAgg = {};
    for (const snap of Object.values(snapDedup501)) {
      const eid  = snap.employee_id;
      const out  = snap.calculation_output || {};
      const emp  = empLookup501[eid] || {};

      if (!empAgg[eid]) {
        empAgg[eid] = {
          employee_id:    eid,
          employee:       emp,
          gross_income:   0, taxable_income: 0,
          paye:           0, uif_employee:   0, uif_employer: 0,
          sdl:            0, medical_credit: 0, net_pay: 0,
          irp5_codes:     {}
        };
      }
      const agg = empAgg[eid];
      Irp5ItemCheck.itemsMissingCode(snap.calculation_input, codeSource501)
        .forEach(m => { (missing501[eid] = missing501[eid] || []).push(m); });
      agg.gross_income   += parseFloat(out.gross)                    || 0;
      agg.taxable_income += parseFloat(out.taxableGross)             || 0;
      agg.paye           += parseFloat(out.paye)                     || 0;
      agg.uif_employee   += parseFloat(out.uif)                      || 0;
      // Employer UIF from the snapshot (engine + imports store it); older snapshots: matches employee.
      agg.uif_employer   += typeof out.uif_employer === 'number' ? out.uif_employer : (parseFloat(out.uif) || 0);
      agg.sdl            += parseFloat(out.sdl)                      || 0;
      agg.medical_credit += parseFloat(out.medicalCredit)            || 0;
      agg.net_pay        += parseFloat(out.net)                      || 0;
      // Note: voluntary_overdeduction is already included in out.paye by the engine
    }

    const r2 = n => Math.round(n * 100) / 100;

    // Round and build output
    emp501Records = Object.values(empAgg).map(agg => {
      const emp = agg.employee;
      return {
        employee_id:    agg.employee_id,
        id_number:      emp.id_number    || null,
        tax_number:     emp.tax_number   || null,
        full_name:      `${emp.first_name || ''} ${emp.last_name || ''}`.trim(),
        email:          emp.email        || null,
        gross_income:   r2(agg.gross_income),
        taxable_income: r2(agg.taxable_income),
        paye:           r2(agg.paye),
        uif_employee:   r2(agg.uif_employee),
        uif_employer:   r2(agg.uif_employer),
        sdl:            r2(agg.sdl),
        medical_credit: r2(agg.medical_credit),
        net_pay:        r2(agg.net_pay),
        irp5_codes:     Object.values(agg.irp5_codes),
        // Fase 10 / spec 03 WN-02: no IRP5 for an employee without a valid tax / ID number.
        irp5_blocked:   employeeTaxIssues(emp).length > 0 || !!(missing501[agg.employee_id] || []).length,
        irp5_issues:    employeeTaxIssues(emp).concat(Irp5ItemCheck.issueText(missing501[agg.employee_id] || []))
      };
    });

    // Also include historical import data as a separate list (no IRP5 breakdown available)
    const { data: histData501 } = await fetchAllRows(() => supabase
      .from('payroll_historical')
      .select('*')
      .eq('company_id', companyId)
      .in('period_key', periods));

    const histAgg = {};
    for (const h of (histData501 || [])) {
      // A month with a locked snapshot is already in livePayroll — never count it twice (RS-01).
      if (snapDedup501[`${h.employee_id}_${h.period_key}`]) continue;
      const eid = h.employee_id;
      const he  = empLookup501[eid] || {};
      if (!histAgg[eid]) {
        histAgg[eid] = {
          employee_id: eid,
          full_name:   `${he.first_name || ''} ${he.last_name || ''}`.trim(),
          id_number:   he.id_number  || null,
          tax_number:  he.tax_number || null,
          gross: 0, paye: 0, uif: 0, uif_employer: 0, sdl: 0, net: 0
        };
      }
      histAgg[eid].gross += parseFloat(h.gross) || 0;
      histAgg[eid].paye  += parseFloat(h.paye)  || 0;
      histAgg[eid].uif   += parseFloat(h.uif)   || 0;
      histAgg[eid].uif_employer += parseFloat(h.uif) || 0;   // employer matches employee
      histAgg[eid].sdl   += parseFloat(h.sdl)   || 0;
      histAgg[eid].net   += parseFloat(h.net)   || 0;
    }

    const historicalSummary = Object.values(histAgg).map(h => ({
      ...h,
      gross: r2(h.gross), paye: r2(h.paye), uif: r2(h.uif), uif_employer: r2(h.uif_employer), sdl: r2(h.sdl), net: r2(h.net)
    }));

    res.json({
      taxYear,
      complianceNote: 'This is a reporting foundation only. Full SARS EMP501/IRP5 XML submission format is not yet implemented. Use this data as the basis for manual IRP5 certificate preparation.',
      livePayroll: emp501Records,
      irp5BlockedCount: emp501Records.filter(r => r.irp5_blocked).length,
      historicalImports: historicalSummary
    });
  } catch (err) {
    console.error('EMP501 reconciliation error:', err);
    res.status(500).json({ error: 'Failed to generate EMP501 data' });
  }
});

// ─── e@syFile import file (spec 09 RS-07) ──────────────────────────────────

const NEEDS_036 = 'Run migration 036_easyfile_tax_certificates.sql in Supabase first (SQL Editor).';

/** Company, employees, locked snapshots (latest per employee + month) and item codes for one window. */
async function loadEasyfileData(companyId, taxYear, period) {
  const win = Easyfile.reconWindow(taxYear, period);   // throws on a bad tax year
  const [{ data: company, error: cErr }, { data: employees, error: eErr }, { data: snaps, error: sErr }] = await Promise.all([
    supabase.from('companies').select('*').eq('id', companyId).maybeSingle(),
    supabase.from('employees').select('*').eq('company_id', companyId),
    fetchAllRows(() => supabase.from('payroll_snapshots')
      .select('employee_id, period_key, calculation_input, calculation_output, created_at')
      .eq('company_id', companyId).eq('is_locked', true).in('period_key', win.periods))
  ]);
  if (cErr || eErr || sErr) throw new Error((cErr || eErr || sErr).message);
  if (!company) throw new Error('Company not found');
  const latest = {};
  (snaps || []).forEach(sn => {
    const k = `${sn.employee_id}_${sn.period_key}`;
    if (!latest[k] || sn.created_at > latest[k].created_at) latest[k] = sn;
  });
  const codeSource = await Irp5ItemCheck.loadCodeSource(supabase, companyId);
  return { company, employees: employees || [], snapshots: Object.values(latest), codeSource };
}

const easyfileParams = (src) => ({
  taxYear: String(src.taxYear || ''),
  period: src.period === 'interim' ? 'interim' : 'annual',
  mode: String(src.mode || '').toUpperCase() === 'TEST' ? 'TEST' : 'LIVE'
});

/**
 * GET /api/payroll/recon/easyfile?taxYear=YYYY/YYYY&period=annual|interim
 * Preview: per employee the certificate type, totals, and what still blocks it.
 * Nothing is written.
 */
router.get('/easyfile', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  const p = easyfileParams(req.query);
  try {
    const data = await loadEasyfileData(req.companyId, p.taxYear, p.period);
    const result = Easyfile.build({ ...data, ...p });
    res.json({
      window: result.window,
      companyIssues: result.employer.issues,
      summary: result.summary,
      certificates: result.certificates.map(c => ({
        employee_id: c.employee_id, name: c.name, employee_number: c.employee_number,
        type: c.type, final: c.finalCert, ready: c.ready, issues: c.issues, warnings: c.warnings, totals: c.totals
      }))
    });
  } catch (err) {
    if (/taxYear/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error('e@syFile preview error:', err);
    res.status(500).json({ error: 'Failed to prepare the e@syFile preview: ' + err.message });
  }
});

/**
 * POST /api/payroll/recon/easyfile  { taxYear, period: annual|interim, mode: LIVE|TEST, includeReadyOnly }
 * Builds the import file for e@syFile Employer. Certificate numbers are issued here and kept in
 * payroll_tax_certificates — the same employee + year + period always gets the same number back
 * (re-exports, and an interim final certificate at year end), and a number is never reused.
 * Company problems always block; blocked employees block unless includeReadyOnly is true.
 */
router.post('/easyfile', requirePermission('PAYROLL.PROCESS'), async (req, res) => {
  const p = easyfileParams(req.body || {});
  try {
    const probe = await supabase.from('payroll_tax_certificates').select('id').limit(1);
    if (probe.error) return res.status(409).json({ error: NEEDS_036 });

    const data = await loadEasyfileData(req.companyId, p.taxYear, p.period);
    const result = Easyfile.build({ ...data, ...p });
    if (result.employer.issues.length) {
      return res.status(422).json({ error: 'Fix the company details first', companyIssues: result.employer.issues });
    }
    const ready = result.certificates.filter(c => c.ready);
    if (!ready.length) return res.status(422).json({ error: 'No certificate is ready to export', summary: result.summary });
    if (result.summary.blocked && req.body.includeReadyOnly !== true) {
      return res.status(422).json({ error: `${result.summary.blocked} employee(s) still have problems`, summary: result.summary });
    }

    const paye = result.employer.refs.paye;
    const year = result.window.transactionYear;
    const { data: existing, error: exErr } = await supabase.from('payroll_tax_certificates')
      .select('id, employee_id, cert_period, certificate_number, status')
      .eq('company_id', req.companyId).eq('transaction_year', year).eq('status', 'issued')
      .in('employee_id', ready.map(c => c.employee_id));
    if (exErr) throw new Error(exErr.message);

    const numbers = {};
    for (const c of ready) {
      const prefix = `${paye}${year}${c.certPeriod}`;
      const row = {
        recon_period: result.window.reconPeriod, certificate_type: c.type,
        totals: c.totals, generated_by: (req.user && req.user.userId) || null, updated_at: new Date().toISOString()
      };
      let cert = (existing || []).find(x => x.employee_id === c.employee_id && x.cert_period === c.certPeriod);
      if (cert && cert.certificate_number && !cert.certificate_number.startsWith(prefix)) {
        // PAYE reference changed since this number was issued — retire it, issue a new one.
        await supabase.from('payroll_tax_certificates').update({ status: 'cancelled', updated_at: row.updated_at }).eq('id', cert.id);
        cert = null;
      }
      if (!cert) {
        const ins = await supabase.from('payroll_tax_certificates').insert({
          company_id: req.companyId, employee_id: c.employee_id, transaction_year: year, cert_period: c.certPeriod,
          status: 'issued', ...row
        }).select('id, certificate_number').single();
        if (ins.error) throw new Error('Could not issue a certificate number: ' + ins.error.message);
        cert = ins.data;
      }
      const number = cert.certificate_number || Easyfile.certificateNumber(paye, year, c.certPeriod, cert.id);
      const upd = await supabase.from('payroll_tax_certificates').update({ ...row, certificate_number: number }).eq('id', cert.id);
      if (upd.error) throw new Error('Could not save certificate number: ' + upd.error.message);
      numbers[c.employee_id] = number;
    }

    const text = Easyfile.fileFor(result, numbers);
    const safeName = String(result.employer.fields[0][1]).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
    res.setHeader('Content-Type', 'text/csv; charset=ISO-8859-1');
    res.setHeader('Content-Disposition', `attachment; filename="EasyFile_${safeName}_${result.window.reconPeriod}${p.mode === 'TEST' ? '_TEST' : ''}.csv"`);
    res.setHeader('X-Certificates', String(ready.length));
    res.setHeader('X-Excluded', String(result.summary.blocked));
    res.send(Buffer.from(text, 'latin1'));
  } catch (err) {
    if (/taxYear/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error('e@syFile export error:', err);
    res.status(500).json({ error: 'Failed to build the e@syFile file: ' + err.message });
  }
});

// ─── UIF declaration file — uFiling (spec 09 RS-08) ─────────────────────────

/** Company, employees, the month's locked snapshots (latest per employee) and item codes. */
async function loadUifData(companyId, period) {
  const win = UifDeclaration.monthWindow(period);   // throws on a bad period
  const [{ data: company, error: cErr }, { data: employees, error: eErr }, { data: snaps, error: sErr }] = await Promise.all([
    supabase.from('companies').select('*').eq('id', companyId).maybeSingle(),
    fetchAllRows(() => supabase.from('employees').select('*').eq('company_id', companyId)),
    fetchAllRows(() => supabase.from('payroll_snapshots')
      .select('id, employee_id, period_key, calculation_input, calculation_output, created_at')
      .eq('company_id', companyId).eq('is_locked', true).eq('period_key', win.period))
  ]);
  if (cErr || eErr || sErr) throw new Error((cErr || eErr || sErr).message);
  if (!company) throw new Error('Company not found');
  const latest = {};
  (snaps || []).forEach(sn => {
    if (!latest[sn.employee_id] || sn.created_at > latest[sn.employee_id].created_at) latest[sn.employee_id] = sn;
  });
  const codeSource = await Irp5ItemCheck.loadCodeSource(supabase, companyId);
  return { company, employees: employees || [], snapshots: Object.values(latest), codeSource };
}

const uifParams = (src) => ({
  period: String(src.period || ''),
  mode: String(src.mode || '').toUpperCase() === 'TEST' ? 'TEST' : 'LIVE',
  statusCodes: src.statusCodes && typeof src.statusCodes === 'object' ? src.statusCodes : {},
  nonContributionCodes: src.nonContributionCodes && typeof src.nonContributionCodes === 'object' ? src.nonContributionCodes : {}
});

/**
 * GET /api/payroll/recon/uif-declaration?period=YYYY-MM
 * Preview: every employee to declare, the amounts, and what still needs a choice or a fix.
 * Nothing is written.
 */
router.get('/uif-declaration', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  const p = uifParams(req.query);
  try {
    const data = await loadUifData(req.companyId, p.period);
    const result = UifDeclaration.build({ ...data, ...p });
    res.json({
      window: result.window, reference: result.reference,
      companyIssues: result.companyIssues, companyWarnings: result.companyWarnings,
      summary: result.summary,
      defaultFileNumber: UifDeclaration.defaultFileNumber(result.window.period),
      statusCodes: UifDeclaration.STATUS_CODES,
      nonContributionCodes: UifDeclaration.NON_CONTRIBUTION_CODES,
      employees: result.employees.map(r => ({
        employee_id: r.employee_id, name: r.name, employee_number: r.employee_number,
        status: r.status, statusText: r.statusText, nonContribution: r.nonContribution,
        needsStatus: r.needsStatus, needsReason: r.needsReason, terminationDate: r.terminationDate,
        amounts: r.amounts, ready: r.ready, issues: r.issues, warnings: r.warnings
      }))
    });
  } catch (err) {
    if (/period must be/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error('UIF declaration preview error:', err);
    res.status(500).json({ error: 'Failed to prepare the UIF declaration: ' + err.message });
  }
});

/**
 * POST /api/payroll/recon/uif-declaration
 *   { period: 'YYYY-MM', mode: LIVE|TEST, fileNumber?: 1-999, statusCodes?: {empId: '06'},
 *     nonContributionCodes?: {empId: '01'}, includeReadyOnly?: boolean }
 * Returns the declaration file (uuuuuuuu.nnn) for upload on uFiling. Company problems always
 * block; employees that still need a choice or a fix block unless includeReadyOnly is true.
 * The chosen leaving / non-contribution codes are kept in the audit log of the export.
 */
/**
 * Build the declaration file for a request — ONE path for the download and the e-mail.
 * @returns {{ok: true, result, name, text}|{ok: false, status: number, body: object}}
 */
async function prepareUifFile(companyId, body, extra) {
  const p = uifParams(body);
  const data = await loadUifData(companyId, p.period);
  const result = UifDeclaration.build({ ...data, ...p, ...(extra || {}) });
  if (result.companyIssues.length) return { ok: false, status: 422, body: { error: 'Fix the company details first', companyIssues: result.companyIssues } };
  if (!result.summary.ready) return { ok: false, status: 422, body: { error: 'No employee is ready to declare', summary: result.summary } };
  if (result.summary.blocked && body.includeReadyOnly !== true) {
    return { ok: false, status: 422, body: { error: `${result.summary.blocked} employee(s) still need attention`, summary: result.summary } };
  }
  let fileNumber = UifDeclaration.defaultFileNumber(result.window.period);
  if (body.fileNumber != null && body.fileNumber !== '') {
    const n = parseInt(body.fileNumber, 10);
    if (!(n >= 1 && n <= 999)) return { ok: false, status: 400, body: { error: 'fileNumber must be 1–999' } };
    fileNumber = String(n).padStart(3, '0');
  }
  // §5: ASCII — characters outside it (é, ë …) become '?' rather than breaking the upload
  const text = UifDeclaration.writeFile(result).replace(/[^\x20-\x7E\r\n]/g, '?');
  return { ok: true, p, result, name: UifDeclaration.fileName(result.reference, fileNumber), text };
}

router.post('/uif-declaration', requirePermission('PAYROLL.PROCESS'), async (req, res) => {
  const body = req.body || {};
  try {
    const f = await prepareUifFile(req.companyId, body);
    if (!f.ok) return res.status(f.status).json(f.body);
    const { p, result, name, text } = f;

    try {
      await auditFromReq(req, 'EXPORT', 'uif_declaration', null, { module: 'payroll', metadata: {
        period: result.window.period, mode: result.mode, file: name, employees: result.summary.ready,
        excluded: result.summary.blocked, uif: result.summary.uif,
        statusCodes: p.statusCodes, nonContributionCodes: p.nonContributionCodes
      } });
    } catch (_) { /* audit is best effort */ }

    res.setHeader('Content-Type', 'text/plain; charset=us-ascii');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('X-Employees', String(result.summary.ready));
    res.setHeader('X-Excluded', String(result.summary.blocked));
    res.send(Buffer.from(text, 'ascii'));
  } catch (err) {
    if (/period must be/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error('UIF declaration export error:', err);
    res.status(500).json({ error: 'Failed to build the UIF declaration: ' + err.message });
  }
});

// ─── UIF declaration — e-mail to the Fund + replies (spec 09 RS-08b) ──────────

const SUBMISSION_COLS = 'id, period_key, mode, file_name, uif_reference, employee_count, total_gross, total_uif_base, total_uif, '
  + 'sent_to, reply_mailbox, status, status_detail, sent_at, last_reply_at, created_at';

/**
 * POST /api/payroll/recon/uif-declaration/send — same body as the download, plus confirmResend.
 * E-mails the file to the Fund (subject "Declaration", spec §3) with 8060/8160 set to the reply
 * mailbox Paytime reads, and records the submission. A second send of the same file name for the
 * same month needs confirmResend: true (the Fund overwrites a file with the same name, §13).
 */
router.post('/uif-declaration/send', requirePermission('PAYROLL.PROCESS'), async (req, res) => {
  const body = req.body || {};
  const cfg = UifSubmission.config();
  if (!UifSubmission.canSend(cfg)) {
    return res.status(409).json({ error: 'Sending to the UIF is not set up yet: the reply mailbox (UIF_REPLY_EMAIL) is missing on the server.' });
  }
  if (!Email.isEmailConfigured()) return res.status(409).json({ error: 'The e-mail service is not configured on the server.' });
  try {
    const f = await prepareUifFile(req.companyId, body, { replyEmail: cfg.replyEmail });
    if (!f.ok) return res.status(f.status).json(f.body);
    const { p, result, name, text } = f;

    const { data: earlier, error: eErr } = await supabase.from('payroll_uif_submissions')
      .select('id, status, sent_at').eq('company_id', req.companyId).eq('period_key', result.window.period)
      .eq('file_name', name).eq('mode', result.mode).in('status', ['sent', 'received', 'accepted', 'accepted_with_warnings', 'rejected']);
    if (eErr) throw new Error(eErr.message);
    if ((earlier || []).length && body.confirmResend !== true) {
      return res.status(409).json({ error: `File ${name} was already sent for ${result.window.period}. Sending it again replaces it at the UIF.`,
        needsConfirm: true, earlier });
    }

    const ins = await supabase.from('payroll_uif_submissions').insert({
      company_id: req.companyId, period_key: result.window.period, mode: result.mode, file_name: name,
      uif_reference: result.reference, employee_count: result.summary.ready,
      total_gross: result.summary.gross, total_uif_base: result.summary.uifBase, total_uif: result.summary.uif,
      file_content: text, sent_to: cfg.to, reply_mailbox: cfg.replyEmail, status: 'sending',
      sent_by: (req.user && req.user.userId) || null
    }).select('id').single();
    if (ins.error) throw new Error(ins.error.message);

    const companyName = (await supabase.from('companies').select('company_name, trading_name').eq('id', req.companyId).maybeSingle()).data || {};
    const sent = await Email.sendEmail({
      to: cfg.to,
      subject: 'Declaration',
      body: `UIF electronic declaration (E03)${result.mode === 'TEST' ? ' — TEST' : ''}\n`
        + `Employer: ${companyName.trading_name || companyName.company_name || ''}\nUIF reference: ${result.reference}\n`
        + `Payroll month: ${result.window.payrollMonth}\nFile: ${name}\nEmployees: ${result.summary.ready}\n`
        + `Please send the receipt and any rejection / warning messages to ${cfg.replyEmail}.`,
      attachments: [{ filename: name, content: Buffer.from(text, 'ascii') }],
      replyTo: cfg.replyEmail
    });
    const now = new Date().toISOString();
    await supabase.from('payroll_uif_submissions').update(sent.success
      ? { status: 'sent', sent_at: now, message_id: sent.id || null, updated_at: now }
      : { status: 'failed', status_detail: String(sent.message || 'send failed').slice(0, 500), updated_at: now }).eq('id', ins.data.id);

    try {
      await auditFromReq(req, 'SUBMIT', 'uif_declaration', ins.data.id, { module: 'payroll', metadata: {
        period: result.window.period, mode: result.mode, file: name, to: cfg.to, sent: !!sent.success,
        employees: result.summary.ready, excluded: result.summary.blocked, uif: result.summary.uif,
        statusCodes: p.statusCodes, nonContributionCodes: p.nonContributionCodes
      } });
    } catch (_) { /* audit is best effort */ }

    if (!sent.success) return res.status(502).json({ error: 'The e-mail could not be sent: ' + sent.message, submissionId: ins.data.id });
    res.json({ ok: true, submissionId: ins.data.id, file: name, to: cfg.to, replyMailbox: cfg.replyEmail,
      readsReplies: UifSubmission.canRead(cfg) });
  } catch (err) {
    if (/period must be/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error('UIF declaration send error:', err);
    res.status(500).json({ error: 'Failed to send the UIF declaration: ' + err.message });
  }
});

/**
 * GET /api/payroll/recon/uif-declaration/submissions?period=YYYY-MM (period optional → last 24)
 * Sent declarations of this company with the Fund's replies.
 */
router.get('/uif-declaration/submissions', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    let q = supabase.from('payroll_uif_submissions').select(SUBMISSION_COLS).eq('company_id', req.companyId)
      .order('created_at', { ascending: false }).limit(24);
    if (req.query.period) q = q.eq('period_key', String(req.query.period));
    const { data: subs, error } = await q;
    if (error) throw new Error(error.message);
    const ids = (subs || []).map(s => s.id);
    let replies = [];
    if (ids.length) {
      const r = await supabase.from('payroll_uif_replies')
        .select('id, submission_id, from_address, subject, received_at, body_text, attachment_names, classification')
        .eq('company_id', req.companyId).in('submission_id', ids).order('received_at', { ascending: true });
      if (r.error) throw new Error(r.error.message);
      replies = r.data || [];
    }
    const cfg = UifSubmission.config();
    res.json({
      canSend: UifSubmission.canSend(cfg) && Email.isEmailConfigured(), readsReplies: UifSubmission.canRead(cfg),
      sendTo: cfg.to, replyMailbox: cfg.replyEmail || null,
      submissions: (subs || []).map(s => ({ ...s, replies: replies.filter(r => r.submission_id === s.id) }))
    });
  } catch (err) {
    console.error('UIF submissions error:', err);
    res.status(500).json({ error: 'Failed to load sent declarations: ' + err.message });
  }
});

/** POST /api/payroll/recon/uif-declaration/check-replies — read the reply mailbox now. */
router.post('/uif-declaration/check-replies', requirePermission('PAYROLL.PROCESS'), async (req, res) => {
  try {
    res.json(await UifSubmission.pollReplies());
  } catch (err) {
    console.error('UIF reply check error:', err);
    res.status(502).json({ error: 'Could not read the reply mailbox: ' + err.message });
  }
});

/**
 * Replies that could not be tied to a declaration span companies, so only super users see and
 * assign them. GET …/replies/unmatched · POST …/replies/:id/assign { submissionId }
 */
router.get('/uif-declaration/replies/unmatched', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  if (!(req.user && req.user.isSuperAdmin)) return res.status(403).json({ error: 'Super users only' });
  const { data, error } = await supabase.from('payroll_uif_replies')
    .select('id, from_address, subject, received_at, body_text, attachment_names, classification')
    .is('submission_id', null).order('received_at', { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ replies: data || [] });
});

router.post('/uif-declaration/replies/:id/assign', requirePermission('PAYROLL.PROCESS'), async (req, res) => {
  if (!(req.user && req.user.isSuperAdmin)) return res.status(403).json({ error: 'Super users only' });
  const replyId = parseInt(req.params.id, 10), subId = parseInt((req.body || {}).submissionId, 10);
  if (!replyId || !subId) return res.status(400).json({ error: 'reply id and submissionId are required' });
  try {
    const [{ data: reply }, { data: sub }] = await Promise.all([
      supabase.from('payroll_uif_replies').select('id, classification, received_at, subject, submission_id').eq('id', replyId).maybeSingle(),
      supabase.from('payroll_uif_submissions').select('id, company_id, status').eq('id', subId).maybeSingle()
    ]);
    if (!reply || !sub) return res.status(404).json({ error: 'Reply or submission not found' });
    if (reply.submission_id) return res.status(409).json({ error: 'This reply is already assigned' });
    await supabase.from('payroll_uif_replies').update({ submission_id: sub.id, company_id: sub.company_id, match_method: 'manual' }).eq('id', reply.id);
    const status = UifSubmission.nextStatus(sub.status, reply.classification);
    const upd = { last_reply_at: reply.received_at, updated_at: new Date().toISOString() };
    if (status !== sub.status) { upd.status = status; upd.status_detail = `${reply.classification} reply: ${reply.subject || ''}`.slice(0, 500); }
    await supabase.from('payroll_uif_submissions').update(upd).eq('id', sub.id);
    try { await auditFromReq(req, 'UPDATE', 'uif_declaration_reply', reply.id, { module: 'payroll', metadata: { submissionId: sub.id, status } }); } catch (_) { /* best effort */ }
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: 'Failed to assign the reply: ' + err.message });
  }
});

// ─── SARS / Bank submitted values (H1) ──────────────────────────────────────

/**
 * GET /api/payroll/recon/submitted?taxYear=YYYY/YYYY
 * Returns { submitted: { 'YYYY-MM': { paye_submitted, uif_submitted, sdl_submitted,
 *                                      paye_bank, uif_bank, sdl_bank } } }
 */
router.get('/submitted', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    const { taxYear } = req.query;
    if (!taxYear) return res.status(400).json({ error: 'taxYear required' });
    let startDate, endDate;
    try { ({ startDate, endDate } = taxYearToDateRange(taxYear)); } catch(e) {
      return res.status(400).json({ error: e.message });
    }
    const periods = generatePeriods(startDate, endDate);
    const { data, error } = await supabase
      .from('payroll_recon_submitted')
      .select('period_key, paye_submitted, uif_submitted, sdl_submitted, paye_bank, uif_bank, sdl_bank')
      .eq('company_id', req.companyId)
      .in('period_key', periods);
    if (error) return res.status(500).json({ error: error.message });
    const submitted = {};
    for (const row of (data || [])) {
      submitted[row.period_key] = {
        paye_submitted: row.paye_submitted || 0,
        uif_submitted:  row.uif_submitted  || 0,
        sdl_submitted:  row.sdl_submitted  || 0,
        paye_bank:      row.paye_bank      || 0,
        uif_bank:       row.uif_bank       || 0,
        sdl_bank:       row.sdl_bank       || 0
      };
    }
    res.json({ submitted });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/payroll/recon/submitted
 * Body: { period_key, paye_submitted?, uif_submitted?, sdl_submitted?,
 *                     paye_bank?, uif_bank?, sdl_bank? }
 */
router.put('/submitted', requirePermission('PAYROLL.APPROVE'), async (req, res) => {
  try {
    const { period_key, paye_submitted, uif_submitted, sdl_submitted,
            paye_bank, uif_bank, sdl_bank } = req.body;
    if (!period_key) return res.status(400).json({ error: 'period_key required' });
    const payload = {
      company_id:     req.companyId,
      period_key,
      updated_at:     new Date().toISOString()
    };
    if (paye_submitted !== undefined) payload.paye_submitted = parseFloat(paye_submitted) || 0;
    if (uif_submitted  !== undefined) payload.uif_submitted  = parseFloat(uif_submitted)  || 0;
    if (sdl_submitted  !== undefined) payload.sdl_submitted  = parseFloat(sdl_submitted)  || 0;
    if (paye_bank      !== undefined) payload.paye_bank      = parseFloat(paye_bank)      || 0;
    if (uif_bank       !== undefined) payload.uif_bank       = parseFloat(uif_bank)       || 0;
    if (sdl_bank       !== undefined) payload.sdl_bank       = parseFloat(sdl_bank)       || 0;
    const { data, error } = await supabase
      .from('payroll_recon_submitted')
      .upsert(payload, { onConflict: 'company_id,period_key' })
      .select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── Finalized recon state (H2) ─────────────────────────────────────────────

/**
 * GET /api/payroll/recon/finalized?taxYear=YYYY/YYYY
 * Returns { finalized: { [taxYear]: { is_finalized, finalized_by, finalized_at } } }
 */
router.get('/finalized', requirePermission('PAYROLL.VIEW'), async (req, res) => {
  try {
    const { taxYear } = req.query;
    let query = supabase
      .from('payroll_recon_finalized')
      .select('tax_year, is_finalized, finalized_by, finalized_at')
      .eq('company_id', req.companyId);
    if (taxYear) query = query.eq('tax_year', taxYear);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    const finalized = {};
    for (const row of (data || [])) {
      if (row.is_finalized) {
        finalized[row.tax_year] = {
          finalized:      true,
          finalized_by:   row.finalized_by,
          finalized_at:   row.finalized_at,
          date:           row.finalized_at
        };
      }
    }
    res.json({ finalized });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/payroll/recon/finalized
 * Body: { tax_year, is_finalized, finalized_by? }
 */
router.put('/finalized', requirePermission('PAYROLL.APPROVE'), async (req, res) => {
  try {
    const { tax_year, is_finalized, finalized_by } = req.body;
    if (!tax_year) return res.status(400).json({ error: 'tax_year required' });
    const now = new Date().toISOString();
    const payload = {
      company_id:   req.companyId,
      tax_year,
      is_finalized: !!is_finalized,
      finalized_by: is_finalized ? (finalized_by || null) : null,
      finalized_at: is_finalized ? now : null,
      updated_at:   now
    };
    const { data, error } = await supabase
      .from('payroll_recon_finalized')
      .upsert(payload, { onConflict: 'company_id,tax_year' })
      .select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
