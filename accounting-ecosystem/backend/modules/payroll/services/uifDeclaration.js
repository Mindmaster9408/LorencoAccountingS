'use strict';

/**
 * ============================================================================
 * Paytime RS-08 — UIF monthly declaration file (uFiling / UI-19 electronic)
 * ============================================================================
 * Ruan 2026-12-09: "ja, bou dit". One file per company per payroll month, built from the
 * LOCKED payroll snapshots only (same source as EMP201 / e@syFile), for upload on uFiling.
 *
 * Format source of truth: Department of Labour "UIF Electronic Declaration Specifications",
 * Version E031 (16 Sept 2002, mandatory from 1 April 2003; version code in the file = E03),
 * labour.gov.za. Section refs below (§) are to that document.
 * Cross-checked against a declaration file written by Pastel Payroll (format only — no data kept).
 *
 *   Creator  8000 "UICR" 8010 "U1" (SARS code,value format) 8015 "E03" 8020 UIF ref 8030 LIVE|TEST
 *            8040 contact 8050 phone 8060 e-mail 8070 CCYYMM
 *   Employee 8001 "UIWK" 8110 ref 8200 ID 8210 other no. 8220 alternate (employee code)
 *            8230 surname 8240 first names 8250 DOB 8260 employed from 8270 employed to
 *            8280 status 8290 non-contribution reason 8300 gross taxable (= IRP5 3699)
 *            8310 remuneration subject to UIF 8320 UIF (employee + employer = 2% of 8310)
 *            8330 branch 8340 account 8350 account type
 *   Employer 8002 "UIEM" 8115 ref 8120 PAYE no. 8130/8135/8140 totals 8150 count 8160 e-mail
 *
 * File rules (§5): ASCII, comma between code and value, alphanumeric values in double quotes,
 * numeric values bare, a decimal point only when there are cents, a blank or zero field is left
 * out together with its code (SARS format), every record ends with a carriage return.
 * File name (§12): last 8 digits of the UIF reference + '.' + 3-digit file number.
 *
 * Pure functions only (no DB). The route loads company, employees and locked snapshots.
 * ============================================================================
 */

const Easyfile = require('./easyfileExport');
const { clean, idNumberError } = require('../../../shared/utils/saIdentity');

// ─── code tables (§8) ────────────────────────────────────────────────────────

/** 8280 Employment status as at month end. */
const STATUS_CODES = {
  '01': 'Active', '02': 'Deceased', '03': 'Retired', '04': 'Dismissed', '05': 'Contract Expired',
  '06': 'Resigned', '07': 'Constructively Dismissed', '08': 'Employers Insolvency',
  '09': 'Maternity / Adoption leave', '10': 'Illness leave', '11': 'Retrenched',
  '12': 'Transfer to another branch', '13': 'Absconded', '14': 'Business Closed',
  '15': 'Death of Domestic employer', '16': 'Voluntary Severance Package',
  '17': 'Reduced Working Time', '19': 'Parental Leave'
};
/** Statuses where the person is still employed — 8270 must then be absent (§9 warnings on 8270). */
const STILL_EMPLOYED = new Set(['01', '09', '10']);

/** 8290 Reason for non-contribution (required when the UIF contribution is zero). */
const NON_CONTRIBUTION_CODES = {
  '01': 'Temporary employees (less than 24 hours per month)',
  '02': 'Learners in terms of the Skills Development Act',
  '03': 'Employees in the national and provincial spheres of government',
  '04': 'Employees who are repatriated at the end of their contract of service',
  '05': 'Employees who earn commission only',
  '06': 'No income paid for the payroll period'
};

/** 8350 ACB account types accepted by the Fund. Paytime stores the same numbers (5, 7 are not valid here). */
const ACCOUNT_TYPES = { 1: 'Current (Cheque)', 2: 'Savings', 3: 'Transmission', 4: 'Bond', 6: 'Subscription Share' };

// ─── helpers ─────────────────────────────────────────────────────────────────

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const cents = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const s = (v) => (v == null ? '' : String(v)).trim();
const digits = (v) => s(v).replace(/\D/g, '');

/** Alphanumeric value: no double quote, comma or line break inside the quotes; max length. */
function alpha(v, max) {
  const out = s(v).replace(/["\r\n\t,]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return max ? out.slice(0, max).trim() : out;
}

/** Numeric money value (§5): bare, a point only with cents ("17500", "354.24"). */
function money(n) {
  const c = cents(n);
  return Number.isInteger(c) ? String(c) : c.toFixed(2);
}

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
function parseDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s(v));
  return m ? utc(+m[1], +m[2], +m[3]) : null;
}
/** DOB from a 13-digit SA ID (a two-digit year after the declared year is 19xx). */
function dobFromId(id, refYear) {
  if (!/^\d{13}$/.test(id)) return null;
  const yy = +id.slice(0, 2), mm = +id.slice(2, 4), dd = +id.slice(4, 6);
  const d = utc((yy > refYear % 100 ? 1900 : 2000) + yy, mm, dd);
  return d.getUTCMonth() === mm - 1 && d.getUTCDate() === dd ? d : null;
}

// ─── UIF reference number (§8 rule 8020 + Appendix A) ────────────────────────

/**
 * The Labour UIF reference, zero-filled to 9 digits without the slash ("264875/7" → "002648757", the spec's Appendix A example).
 * Check digit (Appendix A) — defined for a 6-digit number + 1 check digit: weights 2,4,5,7,8,2,
 * each product's remainder after ÷ 11 is added; a total < 10 is the check digit, otherwise its
 * last digit. A reference of another length cannot be verified with the published formula.
 * @returns {{ref: string, valid: boolean, verified: boolean, problem: string|null}}
 */
function uifReference(raw) {
  const d = digits(raw);
  if (!d) return { ref: '', valid: false, verified: false, problem: 'The Labour UIF reference number is missing (Company Details → UIF Number (Dept of Labour))' };
  if (d.length > 9) return { ref: d, valid: false, verified: false, problem: 'The Labour UIF reference number has more than 9 digits' };
  const ref = d.padStart(9, '0');
  const sig = ref.replace(/^0+/, '');
  if (sig.length !== 7) return { ref, valid: true, verified: false, problem: null };
  const w = [2, 4, 5, 7, 8, 2];
  let total = 0;
  for (let i = 0; i < 6; i++) total += (Number(sig[i]) * w[i]) % 11;
  const check = total < 10 ? total : total % 10;
  if (check !== Number(sig[6])) {
    return { ref, valid: false, verified: true, problem: 'The Labour UIF reference number fails the check digit — check it on your UIF registration letter' };
  }
  return { ref, valid: true, verified: true, problem: null };
}

/** File number (§12): unique per submission; the same month always gets the same number, so a
 *  corrected re-export of that month overwrites the earlier file at the Fund (§13). */
function defaultFileNumber(period) {
  const [y, m] = period.split('-').map(Number);
  return String((y * 12 + m) % 1000).padStart(3, '0');
}

function fileName(ref, fileNumber) {
  return `${ref.slice(-8)}.${String(fileNumber).padStart(3, '0').slice(-3)}`;
}

/** 'YYYY-MM' → window. Throws on a bad value. */
function monthWindow(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(s(period));
  if (!m || +m[2] < 1 || +m[2] > 12) throw new Error('period must be YYYY-MM, e.g. 2026-11');
  const y = +m[1], mo = +m[2];
  return { period: m[0], ccyymm: y * 100 + mo, start: utc(y, mo, 1), end: utc(y, mo + 1, 0), year: y };
}

// ─── amounts from the month's locked snapshots ───────────────────────────────

/**
 * 8300 = the IRP5 3699 amount (taxable income codes, 100% of travel allowance — §8 rule 8300),
 * 8310 = remuneration UIF was calculated on: min(uifApplicableGross, cap ÷ rate) exactly as
 *        core/payroll-engine.js calculateUIF does, from the rate + cap frozen in the snapshot,
 *        and 0 where no UIF was deducted (exempt / contractor / company not registered),
 * 8320 = employee + employer UIF from the snapshot (the amounts paid with the EMP201).
 */
function monthAmounts(snaps, codeSource) {
  let gross = 0, uifBase = 0, uif = 0;
  const missing = new Set();
  let paidAnything = false;
  for (const snap of snaps) {
    const out = snap.calculation_output || {};
    const a = Easyfile.snapshotAmounts(snap, codeSource);
    Object.entries(a.income).forEach(([code, v]) => { if (!Easyfile.NON_TAXABLE.has(Number(code))) gross += v; });
    a.missing.forEach(d => missing.add(d));
    if (num(out.gross) > 0) paidAnything = true;

    const emp = num(out.uif);
    const er = typeof out.uif_employer === 'number' ? out.uif_employer : emp;
    uif += emp + er;
    if (emp > 0) {
      const tt = (out._meta && out._meta.taxTable && out._meta.taxTable.uif) || [];
      const rate = num(tt[0]) > 0 ? num(tt[0]) : 0.01;
      const cap = num(out.uif_monthly_cap) > 0 ? num(out.uif_monthly_cap) : (num(tt[1]) > 0 ? num(tt[1]) : 177.12);
      const base = out.uifApplicableGross != null ? num(out.uifApplicableGross) : num(out.gross);
      uifBase += Math.min(base, cents(cap / rate));
    }
  }
  return { gross: cents(gross), uifBase: cents(uifBase), uif: cents(uif), missing: [...missing], paidAnything };
}

// ─── build ───────────────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {object} p.company           companies row
 * @param {Array}  p.employees         employees rows of the company
 * @param {Array}  p.snapshots         locked snapshots of the month (latest per employee)
 * @param {Array}  p.codeSource        payroll items master (IRP5 codes)
 * @param {string} p.period            'YYYY-MM'
 * @param {'LIVE'|'TEST'} p.mode
 * @param {object} [p.statusCodes]     { employeeId: '04' } — 8280 per employee (required for leavers)
 * @param {object} [p.nonContributionCodes] { employeeId: '01' } — 8290 where UIF is zero but income was paid
 * @param {string} [p.replyEmail]      overrides 8060 + 8160 (the mailbox Paytime reads for the Fund's replies)
 */
function build(p) {
  const win = monthWindow(p.period);
  const company = p.company || {};
  const mode = String(p.mode || '').toUpperCase() === 'TEST' ? 'TEST' : 'LIVE';
  const statusIn = p.statusCodes || {};
  const reasonIn = p.nonContributionCodes || {};
  const codeSource = p.codeSource || [];

  // ── company ──
  const companyIssues = [], companyWarnings = [];
  if (company.uif_registered === false) companyIssues.push('The company is marked as not registered for UIF (Company Details)');
  const ref = uifReference(company.labour_uif_number);
  if (ref.problem) companyIssues.push(ref.problem);
  else if (!ref.verified) companyWarnings.push('The UIF reference number cannot be verified with the published check-digit formula — make sure it matches your UIF registration');
  const paye = digits(company.paye_reference_number || company.paye_reference);
  if (paye && !(/^7\d{9}$/.test(paye) && Easyfile.sarsRefOk(paye))) companyWarnings.push('PAYE reference number is not a valid SARS PAYE number (10 digits starting with 7) — it is left out of the file');
  const contact = alpha(company.contact_person, 30);
  const phone = alpha(company.contact_phone || company.phone, 16);
  // 8060 / 8160: where the Fund sends its receipt and rejection messages (§11). When Paytime
  // e-mails the file itself this is the dedicated reply mailbox it reads (uifSubmission.js).
  const email = alpha(p.replyEmail || company.contact_email || company.email, 50);
  if (!contact) companyWarnings.push('Contact person is missing (Company Details)');
  if (!phone) companyWarnings.push('Contact telephone number is missing (Company Details)');

  // ── who is declared (§1: every employee, contributor or not; not independent contractors) ──
  const snapsByEmp = {};
  (p.snapshots || []).forEach(sn => { (snapsByEmp[sn.employee_id] = snapsByEmp[sn.employee_id] || []).push(sn); });
  const people = (p.employees || []).filter(e => {
    if (e.is_contractor === true) return false;
    if (snapsByEmp[e.id]) return true;
    const hired = parseDate(e.hire_date), left = parseDate(e.termination_date);
    if (hired && hired > win.end) return false;
    if (left && left < win.start) return false;
    return e.is_active !== false || (left && left >= win.start);
  });

  const records = people.map(e => employeeRecord(e, snapsByEmp[e.id] || [], { win, ref, codeSource, statusIn, reasonIn }));
  records.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const included = records.filter(r => r.ready);
  const totals = included.reduce((t, r) => ({
    gross: t.gross + r.amounts.gross, uifBase: t.uifBase + r.amounts.uifBase, uif: t.uif + r.amounts.uif
  }), { gross: 0, uifBase: 0, uif: 0 });

  const creator = [[8000, 'UICR', 'a'], [8010, 'U1', 'a'], [8015, 'E03', 'a'], [8020, ref.ref, 'a'], [8030, mode, 'a'],
    [8040, contact, 'a'], [8050, phone, 'a'], [8060, email, 'a'], [8070, String(win.ccyymm), 'n']];
  const employer = [[8002, 'UIEM', 'a'], [8115, ref.ref, 'a'],
    [8120, paye && /^7\d{9}$/.test(paye) && Easyfile.sarsRefOk(paye) ? paye : '', 'n'],
    [8130, money(totals.gross), 'n'], [8135, money(totals.uifBase), 'n'], [8140, money(totals.uif), 'n'],
    [8150, String(included.length), 'n'], [8160, email, 'a']];

  return {
    window: { period: win.period, payrollMonth: win.ccyymm },
    mode,
    reference: ref.ref,
    companyIssues, companyWarnings,
    creator, employer,
    employees: records,
    summary: {
      employees: records.length,
      ready: included.length,
      blocked: records.length - included.length,
      gross: cents(totals.gross), uifBase: cents(totals.uifBase), uif: cents(totals.uif)
    }
  };
}

function employeeRecord(e, snaps, ctx) {
  const { win, ref, codeSource, statusIn, reasonIn } = ctx;
  const issues = [], warnings = [];
  const name = `${s(e.first_name)} ${s(e.last_name)}`.trim();
  const a = snaps.length ? monthAmounts(snaps, codeSource) : { gross: 0, uifBase: 0, uif: 0, missing: [], paidAnything: false };
  a.missing.forEach(d => warnings.push(`Payroll item "${d}" has no IRP5 code — not counted in gross taxable remuneration`));

  // ── identity (§8 rules 8200–8220: at least one valid number) ──
  const idRaw = clean(e.id_number);
  const isSaId = /^\d{13}$/.test(idRaw) && !idNumberError(idRaw);
  const other = !isSaId && idRaw ? alpha(idRaw, 16) : '';
  const alternate = alpha(e.employee_code, 25);
  if (/^\d{13}$/.test(idRaw) && !isSaId) warnings.push('ID number fails the SA ID check — sent as "other number"');
  if (!isSaId && !other && !alternate) issues.push('No ID, passport or employee number');
  const surname = alpha(e.last_name, 120), first = alpha(e.first_name, 90);
  if (!surname) warnings.push('Surname is missing');
  if (!first) warnings.push('First names are missing');
  const dob = parseDate(e.date_of_birth) || (isSaId ? dobFromId(idRaw, win.year) : null);
  if (!dob) warnings.push('Date of birth is missing');
  const hired = parseDate(e.hire_date);
  if (!hired) warnings.push('Date employed (hire date) is missing');

  // ── status (8280) and date employed to (8270) ──
  const left = parseDate(e.termination_date);
  const leftThisMonthOrBefore = left && left <= win.end;
  let status = statusIn[e.id] != null ? String(statusIn[e.id]).padStart(2, '0') : (leftThisMonthOrBefore ? null : '01');
  let needsStatus = false;
  if (status && !STATUS_CODES[status]) { issues.push(`Employment status code ${status} is not valid`); status = null; }
  if (!status) { needsStatus = true; issues.push('Left the company — choose the UIF reason (employment status)'); }
  let employedTo = '';
  if (status && !STILL_EMPLOYED.has(status)) {
    if (!left) issues.push('A termination date is needed for this employment status');
    else if (hired && left < hired) issues.push('Termination date is before the hire date');
    else employedTo = ymd(left);
  }
  if (status && STILL_EMPLOYED.has(status) && leftThisMonthOrBefore) {
    issues.push(`Status "${STATUS_CODES[status]}" but a termination date of ${s(e.termination_date)} — choose the leaving reason`);
    needsStatus = true;
  }

  // ── non-contribution (8290) ──
  let reason = '';
  let needsReason = false;
  if (a.uif <= 0) {
    if (reasonIn[e.id] != null) {
      reason = String(reasonIn[e.id]).padStart(2, '0');
      if (!NON_CONTRIBUTION_CODES[reason]) { issues.push(`Non-contribution reason ${reason} is not valid`); reason = ''; }
    } else if (!a.paidAnything) {
      reason = '06';                                     // no income paid for the payroll period
    } else {
      needsReason = true;
      issues.push('No UIF was deducted — choose the reason for non-contribution');
    }
  } else if (Math.abs(a.uif - a.uifBase * 0.02) > 0.02 * Math.max(snaps.length, 1)) {
    warnings.push(`UIF (${money(a.uif)}) is not 2% of the remuneration subject to UIF (${money(a.uifBase)})`);
  }

  // ── bank (optional; all three or none) ──
  const branch = digits(e.branch_code), account = digits(e.account_number);
  const type = parseInt(e.bank_account_type, 10);
  let bank = [];
  if (branch || account || e.bank_account_type != null) {
    if (branch && account && ACCOUNT_TYPES[type] && branch.length <= 8 && account.length <= 16) {
      bank = [[8330, branch, 'n'], [8340, account, 'n'], [8350, String(type), 'n']];
    } else {
      warnings.push(ACCOUNT_TYPES[type] || e.bank_account_type == null
        ? 'Bank details incomplete — left out (optional field)'
        : 'Bank account type is not one the UIF accepts (cheque, savings, transmission, bond, subscription share) — bank details left out');
    }
  }

  const fields = [[8001, 'UIWK', 'a'], [8110, ref.ref, 'a'],
    [8200, isSaId ? idRaw : '', 'n'], [8210, other, 'a'], [8220, alternate, 'a'],
    [8230, surname, 'a'], [8240, first, 'a'],
    [8250, dob ? ymd(dob) : '', 'n'], [8260, hired ? ymd(hired) : '', 'n'], [8270, employedTo, 'n'],
    [8280, status || '', 'n'], [8290, reason, 'n'],
    [8300, money(a.gross), 'n'], [8310, money(a.uifBase), 'n'], [8320, money(a.uif), 'n'],
    ...bank];

  return {
    employee_id: e.id, name, employee_number: alternate || null,
    sortKey: (alternate || '~') + ' ' + surname + ' ' + first,
    status, statusText: status ? STATUS_CODES[status] : null,
    nonContribution: reason || null,
    needsStatus, needsReason,
    terminationDate: s(e.termination_date) || null,
    amounts: { gross: a.gross, uifBase: a.uifBase, uif: a.uif },
    fields, issues, warnings,
    ready: issues.length === 0
  };
}

// ─── file ────────────────────────────────────────────────────────────────────

/** One record: code,value pairs; blank / zero values left out with their code (§4, §5). */
function record(fields) {
  const parts = [];
  for (const [code, value, kind] of fields) {
    const v = s(value);
    if (!v) continue;
    if (kind === 'n' && /^-?0*(\.0*)?$/.test(v)) continue;
    parts.push(String(code), kind === 'a' ? `"${v}"` : v);
  }
  return parts.join(',');
}

/** The whole file: creator, the ready employees, employer — each record ends with CR LF (§5). */
function writeFile(result) {
  const lines = [record(result.creator)];
  result.employees.filter(r => r.ready).forEach(r => lines.push(record(r.fields)));
  lines.push(record(result.employer));
  return lines.join('\r\n') + '\r\n';
}

module.exports = {
  build, writeFile, record, money, uifReference, defaultFileNumber, fileName, monthWindow, monthAmounts,
  STATUS_CODES, NON_CONTRIBUTION_CODES, ACCOUNT_TYPES, STILL_EMPLOYED
};
