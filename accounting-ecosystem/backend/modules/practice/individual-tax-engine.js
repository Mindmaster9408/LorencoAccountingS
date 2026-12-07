/* =============================================================
   Individual Income Tax — calculation engine (pure, no database)
   Built 2026-12-07 to replace the CB28 "foundation" calculation.

   ESTIMATE for accountant review — not a SARS assessment, not eFiling.

   Order of calculation (Income Tax Act):
     1. Gross income per entry type
     2. Exempt: local dividends (s10(1)(k)); SA interest up to the
        interest exemption (R23 800 / R34 500 at 65+)
     3. Less: other deductions as captured (business, rental, travel,
        home office, wear & tear, other)            → A
     4. Less: retirement fund contributions (s11F):
        min(contributions, 27.5% × max(remuneration, A), annual cap, A)
     5. Plus: taxable capital gain = inclusion × max(0, net gain − exclusion)  → B
     6. Less: s18A donations, max 10% × B          → taxable income
     7. Normal tax from the year's brackets
     8. Less rebates: primary; secondary at 65; tertiary at 75 (age on the
        last day of the year of assessment)
     9. Less medical scheme fees credit (s6A) and additional medical
        expenses credit (s6B) — non-refundable, never below zero
    10. Less PAYE withheld and provisional tax paid → payable / refund

   Not modelled (shown as warnings): travel allowance logbook calculation,
   foreign tax credits, foreign dividend partial exemption, assessed losses
   brought forward, lump sums, capital losses carried forward.
   ============================================================= */
'use strict';

const { computeTaxFromBrackets } = require('./individual-tax-constants');

const REMUNERATION_TYPES = ['salary', 'pension', 'annuity'];
const OTHER_DEDUCTION_TYPES = ['travel', 'home_office', 'wear_and_tear', 'business_expense', 'other'];

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

// ─── Age ──────────────────────────────────────────────────────────────────────

/**
 * Date of birth from a 13-digit SA ID number (YYMMDD…). The century is the
 * latest one that does not put the birth after the end of the tax year.
 * Returns 'YYYY-MM-DD' or null when the number is not a valid ID.
 */
function dobFromSaId(idNumber, taxYear) {
    const id = String(idNumber || '').replace(/\s+/g, '');
    if (!/^\d{13}$/.test(id) || !luhnOk(id)) return null;
    const yy = Number(id.slice(0, 2)), mm = Number(id.slice(2, 4)), dd = Number(id.slice(4, 6));
    let y = 2000 + yy;
    if (y > Number(taxYear)) y -= 100;
    const iso = `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    return validIso(iso) ? iso : null;
}

function luhnOk(digits) {
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
        let d = Number(digits[digits.length - 1 - i]);
        if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
    }
    return sum % 10 === 0;
}

function validIso(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Last day of the year of assessment (28/29 February of the end year). */
function yearEnd(taxYear) {
    const y = Number(taxYear);
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return `${y}-02-${leap ? 29 : 28}`;
}

/** Age in whole years on the last day of the year of assessment. */
function ageAtYearEnd(dobIso, taxYear) {
    if (!validIso(dobIso)) return null;
    const [by, bm, bd] = dobIso.split('-').map(Number);
    const [ey, em, ed] = yearEnd(taxYear).split('-').map(Number);
    let age = ey - by;
    if (em < bm || (em === bm && ed < bd)) age -= 1;
    return age >= 0 ? age : null;
}

// ─── Medical credits ─────────────────────────────────────────────────────────

/** s6A medical scheme fees tax credit for the year. */
function medicalSchemeFeesCredit(months, dependants, rates) {
    const m = Math.max(0, Math.min(12, Math.floor(num(months))));
    const deps = Math.max(0, Math.floor(num(dependants)));
    if (m === 0) return 0;
    const persons = 1 + deps;
    const monthly = rates.main_and_first_dependant * Math.min(persons, 2)
                  + rates.additional_dependant * Math.max(0, persons - 2);
    return r2(monthly * m);
}

/**
 * s6B additional medical expenses tax credit.
 *  65+ or disability: 33.3% × (fees − 3 × MTC) + 33.3% × QME
 *  otherwise:         25% × [(fees − 4 × MTC) + QME − 7.5% × taxable income]
 * "fees − n × MTC" counts only the amount by which the fees exceed n × MTC.
 */
function additionalMedicalCredit({ fees, mtc, qme, taxableIncome, age65OrDisabled }) {
    fees = num(fees); qme = num(qme);
    if (age65OrDisabled) {
        return r2(0.333 * Math.max(0, fees - 3 * mtc) + 0.333 * qme);
    }
    const base = Math.max(0, fees - 4 * mtc) + qme - 0.075 * num(taxableIncome);
    return r2(0.25 * Math.max(0, base));
}

// ─── Travel allowance (s8(1)(b)) ─────────────────────────────────────────────

/**
 * One vehicle's logbook claim (no allowance limit here).
 *  deemed: fixed cost (× days used / 365) × business/total km
 *          + (fuel c/km if fuel borne + maintenance c/km if maintenance borne) × business km
 *  actual: actual vehicle costs × business km ÷ total km
 */
function vehicleClaim(v, scale, idx) {
    const t = v || {};
    const label = (t.label && String(t.label).trim()) || ('Vehicle ' + (idx + 1));
    const out = { label, method: t.method === 'actual' ? 'actual' : 'deemed', claim: 0, rate_per_km: null, band: null,
                  total_km: 0, business_km: 0, warnings: [], note: '' };
    const total = num(t.total_km), business = num(t.business_km);
    if (!(total > 0 && business > 0)) { out.note = label + ': no logbook km — no claim.'; return out; }
    if (business > total) {
        out.warnings.push('TRAVEL_BUSINESS_KM_EXCEEDS_TOTAL');
        out.note = label + ': business km exceed total km — no claim until the logbook is corrected.';
        return out;
    }
    out.total_km = total; out.business_km = business;

    if (out.method === 'actual') {
        const totalCost = r2(Object.values(t.actual_costs || {}).reduce((s, x) => s + num(x), 0));
        if (totalCost <= 0) { out.warnings.push('TRAVEL_ACTUAL_COSTS_MISSING'); out.note = label + ': actual-cost method chosen but no costs captured.'; return out; }
        out.claim = r2(totalCost * business / total);
        out.note = `${label}: actual costs R${totalCost.toLocaleString('en-ZA')} × ${business.toLocaleString('en-ZA')} / ${total.toLocaleString('en-ZA')} km.`;
        return out;
    }
    if (!Array.isArray(scale) || scale.length === 0) {
        out.warnings.push('TRAVEL_COST_SCALE_NOT_LOADED_FOR_YEAR');
        out.note = label + ': the SARS cost scale for this year is not loaded — use the actual-cost method.';
        return out;
    }
    const value = num(t.vehicle_value);
    if (value <= 0) { out.warnings.push('TRAVEL_VEHICLE_VALUE_MISSING'); out.note = label + ': vehicle value missing — no claim.'; return out; }
    const band = scale.find(b => b.up_to == null || value <= b.up_to) || scale[scale.length - 1];
    const days = t.days_used == null || t.days_used === '' ? 365 : Math.max(0, Math.min(365, Math.floor(num(t.days_used))));
    const fixed = band.fixed * days / 365;
    const fuel  = t.fuel_borne === false ? 0 : band.fuel / 100;
    const maint = t.maintenance_borne === false ? 0 : band.maint / 100;
    out.band = band;
    // Claim from the unrounded rate; the rate is shown to 4 decimals.
    out.claim = r2(fixed * business / total + (fuel + maint) * business);
    out.rate_per_km = Math.round((fixed / total + fuel + maint) * 10000) / 10000;
    out.note = `${label}: SARS cost scale — fixed R${band.fixed.toLocaleString('en-ZA')}${days < 365 ? ' × ' + days + '/365 days' : ''} ÷ ${total.toLocaleString('en-ZA')} km` +
        (fuel ? ` + fuel ${band.fuel}c` : ' (fuel not borne)') + (maint ? ` + maintenance ${band.maint}c` : ' (maintenance not borne)') +
        ` = R${out.rate_per_km.toFixed(4)}/km × ${business.toLocaleString('en-ZA')} business km = R${out.claim.toLocaleString('en-ZA')}.`;
    return out;
}

/**
 * Travel deduction against travel allowances (s8(1)(b)).
 *  allowance   = fixed travel allowance (IRP5 3701)
 *  reimbursive = taxable reimbursive travel allowance (IRP5 3702)
 *  vehicles    = logbook per vehicle (or `travel` for one vehicle — older inputs)
 *  reimb       = { business_km, simplified, other_compensation }
 *
 * Simplified method (Rate per Kilometre Schedule §1.4): only for a reimbursive
 * allowance with NO other compensation (no fixed allowance, no other reimbursement
 * except parking / tolls): deduction = business km × the year's simplified rate.
 * Otherwise every vehicle's logbook claim is added up. The deduction never exceeds
 * the allowances. Also returns the remuneration counted for the s11F limit:
 * 80% of the fixed allowance (20% when business use is at least 80%), plus the
 * reimbursive amount above the simplified rate when that can be worked out.
 */
function travelDeduction({ allowance = 0, reimbursive = 0, travel = null, vehicles = null, reimb = {}, scale, simplifiedRateC = null }) {
    const fixedA = num(allowance), reimbA = num(reimbursive), totalA = r2(fixedA + reimbA);
    const list = Array.isArray(vehicles) ? vehicles : (travel ? [travel] : []);
    const out = { claim: 0, deduction: 0, method: null, rate_per_km: null, band: null, business_share: null,
                  remuneration_share: 0.8, remuneration_for_retirement: 0, simplified: false,
                  vehicles: [], warnings: [], note: '' };
    const rate = num(simplifiedRateC) > 0 ? num(simplifiedRateC) / 100 : 0;
    const reimbKm = num(reimb && reimb.business_km);
    const reimbRemuneration = rate > 0 && reimbKm > 0 ? r2(Math.max(0, reimbA - reimbKm * rate)) : 0;
    const finish = () => {
        out.remuneration_for_retirement = r2(fixedA * out.remuneration_share + reimbRemuneration);
        return out;
    };
    const hasLogbook = list.some(v => v && num(v.total_km) > 0 && num(v.business_km) > 0);

    if (totalA <= 0) {
        if (hasLogbook || reimbKm > 0) out.warnings.push('TRAVEL_LOGBOOK_WITHOUT_ALLOWANCE');
        return finish();
    }

    // ── Simplified rate (reimbursive allowance only) ─────────────────────────
    if (reimb && reimb.simplified) {
        let refuse = null;
        if (!(rate > 0)) refuse = ['TRAVEL_SIMPLIFIED_RATE_NOT_LOADED_FOR_YEAR', 'the simplified rate for this year is not loaded'];
        else if (reimbA <= 0) refuse = ['TRAVEL_SIMPLIFIED_NEEDS_REIMBURSIVE_ALLOWANCE', 'it needs a reimbursive travel allowance (IRP5 3702)'];
        else if (fixedA > 0 || reimb.other_compensation) refuse = ['TRAVEL_SIMPLIFIED_NOT_ALLOWED_OTHER_COMPENSATION', 'other travel compensation was paid'];
        else if (!(reimbKm > 0)) refuse = ['TRAVEL_SIMPLIFIED_NO_BUSINESS_KM', 'no business km captured for the reimbursive allowance'];
        if (!refuse) {
            out.simplified = true;
            out.method = 'simplified';
            out.rate_per_km = rate;
            out.claim = r2(reimbKm * rate);
            out.deduction = r2(Math.min(out.claim, reimbA));
            out.note = `Simplified rate ${simplifiedRateC}c × ${reimbKm.toLocaleString('en-ZA')} business km = R${out.claim.toLocaleString('en-ZA')}` +
                (out.claim > reimbA ? '; limited to the allowance.' : '.');
            return finish();
        }
        out.warnings.push(refuse[0]);
        out.note = `Simplified rate not used: ${refuse[1]}. `;
    }

    // ── Logbook, per vehicle ─────────────────────────────────────────────────
    if (!hasLogbook) {
        out.warnings.push('TRAVEL_ALLOWANCE_NO_LOGBOOK');
        out.note += 'No logbook kilometres captured — the full allowance is taxable.';
        return finish();
    }
    let totalKm = 0, businessKm = 0;
    list.forEach((v, i) => {
        const vc = vehicleClaim(v, scale, i);
        out.vehicles.push(vc);
        vc.warnings.forEach(w => { if (!out.warnings.includes(w)) out.warnings.push(w); });
        out.claim = r2(out.claim + vc.claim);
        totalKm += vc.total_km; businessKm += vc.business_km;
    });
    if (totalKm > 0) {
        out.business_share = businessKm / totalKm;
        if (out.business_share >= 0.8) out.remuneration_share = 0.2;
    }
    if (out.vehicles.length === 1) {
        out.method = out.vehicles[0].method;
        out.rate_per_km = out.vehicles[0].rate_per_km;
        out.band = out.vehicles[0].band;
    } else {
        out.method = 'multiple';
    }
    out.deduction = r2(Math.min(out.claim, totalA));
    out.note += out.vehicles.map(v => v.note).join(' ') + (out.claim > totalA ? ' Total limited to the allowance.' : '');
    return finish();
}

// ─── Main calculation ────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {number} p.taxYear
 * @param {object} p.constants   getConstants(taxYear) (optionally overlaid by an active DB config)
 * @param {Array}  p.income      [{ income_type, gross_amount, tax_withheld }]
 * @param {Array}  p.deductions  [{ deduction_type, amount }]
 * @param {object} p.inputs      return.settings.tax_inputs (see normaliseTaxInputs)
 * @param {string} [p.idNumber]  taxpayer profile ID number (fallback for date of birth)
 */
function calculateIndividualTax({ taxYear, constants, income = [], deductions = [], inputs = {}, idNumber = null }) {
    if (!constants || !Array.isArray(constants.brackets) || constants.brackets.length === 0) {
        throw Object.assign(new Error(`No tax tables for the ${taxYear} year of assessment.`), { code: 'TAX_YEAR_UNSUPPORTED' });
    }
    const C = constants;
    const warnings = ['REVIEW_REQUIRED'];
    const lines = [];
    const line = (label, amount, note) => lines.push({ label, amount: amount == null ? null : r2(amount), note: note || '' });
    const sumType = (rows, field, types) => r2(rows.filter(e => types.includes(e.income_type || e.deduction_type))
        .reduce((s, e) => s + num(e[field]), 0));

    // ── Age ──────────────────────────────────────────────────────────────────
    let dob = inputs.date_of_birth && validIso(inputs.date_of_birth) ? inputs.date_of_birth : null;
    let dobSource = dob ? 'captured' : null;
    if (!dob && idNumber) { dob = dobFromSaId(idNumber, taxYear); if (dob) dobSource = 'ID number'; }
    const age = dob ? ageAtYearEnd(dob, taxYear) : null;
    if (age == null) warnings.push('AGE_UNKNOWN_PRIMARY_REBATE_ONLY');
    const is65 = age != null && age >= 65;
    const is75 = age != null && age >= 75;

    // ── 1–2. Income and exemptions ───────────────────────────────────────────
    const byType = t => sumType(income, 'gross_amount', [t]);
    const remuneration  = sumType(income, 'gross_amount', REMUNERATION_TYPES);
    const interest      = byType('interest');
    const dividends     = byType('dividends');
    const rental        = byType('rental');
    const business      = byType('business');
    const foreignIncome = byType('foreign_income');
    const otherIncome   = byType('other');
    const capitalGain   = byType('capital_gain');
    const fixedTravelAllowance = byType('travel_allowance');
    const reimbursiveTravel    = byType('reimbursive_travel');
    const travelAllowance = r2(fixedTravelAllowance + reimbursiveTravel);
    const grossIncome   = r2(remuneration + travelAllowance + interest + dividends + rental + business + foreignIncome + otherIncome + capitalGain);
    const payeWithheld  = r2(income.reduce((s, e) => s + num(e.tax_withheld), 0));

    const interestCap      = is65 ? C.interest_exemption.age_65_plus : C.interest_exemption.below_65;
    const interestExempt   = r2(Math.min(interest, interestCap));
    const dividendsExempt  = dividends;
    const incomeExclCgt    = r2(remuneration + travelAllowance + (interest - interestExempt) + rental + business + foreignIncome + otherIncome);

    const travel = travelDeduction({
        allowance: fixedTravelAllowance, reimbursive: reimbursiveTravel,
        vehicles: Array.isArray(inputs.vehicles) ? inputs.vehicles : null, travel: inputs.travel || null,
        reimb: inputs.reimbursive || {}, scale: C.travel_cost_scale, simplifiedRateC: C.travel_simplified_rate_c,
    });
    warnings.push(...travel.warnings);
    // Remuneration for the s11F limit includes 80% (or 20%) of the fixed allowance
    // and the reimbursive amount above the simplified rate
    const remunerationForRetirement = r2(remuneration + travel.remuneration_for_retirement);

    line('Remuneration (salary, pension, annuity)', remuneration, 'IRP5 / IT3(a) income.');
    if (fixedTravelAllowance) line('Travel allowance (IRP5 3701)', fixedTravelAllowance);
    if (reimbursiveTravel) line('Reimbursive travel allowance (IRP5 3702)', reimbursiveTravel);
    if (interest)      line('Interest (SA source)', interest);
    if (interestExempt) line('Less: interest exemption', -interestExempt, `Up to R${interestCap.toLocaleString('en-ZA')} (${is65 ? '65 and older' : 'under 65'}).`);
    if (dividends)     line('Local dividends — exempt', 0, `R${dividends.toLocaleString('en-ZA')} exempt (dividends tax already withheld). Foreign dividends belong under Foreign income.`);
    if (rental)        line('Rental income', rental);
    if (business)      line('Business / trade income', business);
    if (foreignIncome) line('Foreign income', foreignIncome, 'Foreign tax credits (s6quat) and the foreign dividend exemption are NOT applied.');
    if (otherIncome)   line('Other income', otherIncome);

    // ── 3. Other deductions ──────────────────────────────────────────────────
    if (travelAllowance || travel.warnings.length) {
        line(travel.simplified ? 'Less: travel deduction (simplified rate)' : 'Less: travel deduction (logbook)', -travel.deduction, travel.note);
    }
    const otherDeductions = sumType(deductions, 'amount', OTHER_DEDUCTION_TYPES);
    if (otherDeductions) line('Less: other deductions (as captured)', -otherDeductions, 'Business, rental, travel, home office, wear & tear and other deductions are taken as captured — check they are allowable.');
    if (travel.deduction > 0 && deductions.some(e => e.deduction_type === 'travel')) warnings.push('TRAVEL_CLAIMED_TWICE_LOGBOOK_AND_MANUAL');
    let A = r2(incomeExclCgt - travel.deduction - otherDeductions);
    if (A < 0) { warnings.push('LOSS_BEFORE_RETIREMENT_DEDUCTION_SET_TO_ZERO'); A = 0; }
    line('Income after other deductions', A);

    // ── 4. Retirement fund contributions (s11F) ──────────────────────────────
    const raCaptured   = sumType(deductions, 'amount', ['retirement_annuity']);
    const raBroughtFwd = r2(num(inputs.retirement_carry_forward));
    const raClaimed    = r2(raCaptured + raBroughtFwd);
    const raPctLimit   = r2(C.retirement.pct * Math.max(remunerationForRetirement, A));
    const raAllowed    = r2(Math.max(0, Math.min(raClaimed, raPctLimit, C.retirement.cap, A)));
    const raCarriedFwd = r2(raClaimed - raAllowed);
    if (raClaimed) {
        line('Less: retirement fund contributions', -raAllowed,
            `Claimed R${raClaimed.toLocaleString('en-ZA')}${raBroughtFwd ? ' (incl. R' + raBroughtFwd.toLocaleString('en-ZA') + ' brought forward)' : ''}; limit = lesser of 27.5% × R${Math.max(remunerationForRetirement, A).toLocaleString('en-ZA')}, R${C.retirement.cap.toLocaleString('en-ZA')} and income.` +
            (raCarriedFwd > 0 ? ` R${raCarriedFwd.toLocaleString('en-ZA')} carries forward to next year.` : ''));
    }

    // ── 5. Taxable capital gain ──────────────────────────────────────────────
    const cgtExclusion = r2(Math.min(capitalGain, C.cgt.annual_exclusion));
    const taxableCapitalGain = r2(Math.max(0, capitalGain - C.cgt.annual_exclusion) * C.cgt.inclusion_rate);
    if (capitalGain) {
        line('Plus: taxable capital gain', taxableCapitalGain,
            `Net gain R${capitalGain.toLocaleString('en-ZA')} − annual exclusion R${cgtExclusion.toLocaleString('en-ZA')}, × ${Math.round(C.cgt.inclusion_rate * 100)}% inclusion. Capture the year's NET gain (losses not supported).`);
    }
    const B = r2(A - raAllowed + taxableCapitalGain);

    // ── 6. Donations (s18A) ──────────────────────────────────────────────────
    const donCaptured  = sumType(deductions, 'amount', ['donations']);
    const donBroughtFwd = r2(num(inputs.donations_carry_forward));
    const donClaimed   = r2(donCaptured + donBroughtFwd);
    const donLimit     = r2(Math.max(0, B) * C.donations_pct);
    const donAllowed   = r2(Math.min(donClaimed, donLimit));
    const donCarriedFwd = r2(donClaimed - donAllowed);
    if (donClaimed) {
        line('Less: s18A donations', -donAllowed, `Limited to ${Math.round(C.donations_pct * 100)}% of R${B.toLocaleString('en-ZA')}.` +
            (donCarriedFwd > 0 ? ` R${donCarriedFwd.toLocaleString('en-ZA')} carries forward to next year.` : ''));
    }

    const taxableIncome = r2(Math.max(0, B - donAllowed));
    line('Taxable income', taxableIncome);

    // ── 7. Normal tax ────────────────────────────────────────────────────────
    const normalTax = computeTaxFromBrackets(taxableIncome, C.brackets);
    line('Normal tax', normalTax, `${C.version} SARS tax table.`);

    // ── 8. Rebates ───────────────────────────────────────────────────────────
    const primary   = C.rebates.primary;
    const secondary = is65 ? C.rebates.secondary : 0;
    const tertiary  = is75 ? C.rebates.tertiary : 0;
    const rebatesTotal = r2(primary + secondary + tertiary);
    line('Less: primary rebate', -primary);
    if (secondary) line('Less: secondary rebate (65+)', -secondary);
    if (tertiary)  line('Less: tertiary rebate (75+)', -tertiary);
    const taxAfterRebates = r2(Math.max(0, normalTax - rebatesTotal));
    line('Tax after rebates', taxAfterRebates, age != null ? `Age ${age} on ${yearEnd(taxYear)} (date of birth from ${dobSource}).` : 'Age unknown — only the primary rebate was applied. Capture the date of birth or a valid ID number.');

    // ── 9. Medical credits ───────────────────────────────────────────────────
    const fees   = r2(num(inputs.medical_scheme_fees));
    const months = num(inputs.medical_months);
    const qme    = sumType(deductions, 'amount', ['medical']);
    const disabled = !!inputs.disability;
    const mtc  = medicalSchemeFeesCredit(months, inputs.medical_dependants, C.medical_credits_monthly);
    if ((fees > 0) !== (months > 0)) warnings.push('MEDICAL_FEES_AND_MONTHS_BOTH_NEEDED');
    const mtcUsed = fees > 0 ? r2(Math.min(mtc, taxAfterRebates)) : 0;
    const amtc = (fees > 0 || qme > 0)
        ? additionalMedicalCredit({ fees, mtc: fees > 0 ? mtc : 0, qme, taxableIncome, age65OrDisabled: is65 || disabled })
        : 0;
    const amtcUsed = r2(Math.min(amtc, Math.max(0, taxAfterRebates - mtcUsed)));
    if (mtcUsed) line('Less: medical scheme fees credit (s6A)', -mtcUsed, `${Math.min(12, Math.floor(months))} months × ${1 + Math.max(0, Math.floor(num(inputs.medical_dependants)))} person(s).`);
    if (amtc)    line('Less: additional medical expenses credit (s6B)', -amtcUsed,
        (is65 || disabled ? '33.3% rule (65+ / disability).' : '25% rule, above 7.5% of taxable income.') +
        (amtcUsed < amtc ? ' Limited to the tax left (credits are not refundable).' : ''));
    const taxAfterCredits = r2(Math.max(0, taxAfterRebates - mtcUsed - amtcUsed));
    line('Normal tax liability', taxAfterCredits);

    // ── 10. Payments ─────────────────────────────────────────────────────────
    const provisional = r2(num(inputs.provisional_tax_paid));
    line('Less: PAYE withheld', -payeWithheld, 'From the income entries (IRP5 tax).');
    if (provisional) line('Less: provisional tax paid', -provisional);
    const diff = r2(taxAfterCredits - payeWithheld - provisional);
    const payable = diff > 0 ? diff : 0;
    const refund  = diff < 0 ? -diff : 0;
    line(diff >= 0 ? 'Estimated amount payable to SARS' : 'Estimated refund from SARS', Math.abs(diff), 'ESTIMATE — review against the SARS assessment.');

    // ── Warnings ─────────────────────────────────────────────────────────────
    if (grossIncome === 0) warnings.push('NO_INCOME_DATA');
    if (!income.some(e => REMUNERATION_TYPES.includes(e.income_type))) warnings.push('MISSING_IRP5_INCOME_ENTRY');
    if (deductions.some(e => e.deduction_type === 'travel')) warnings.push('TRAVEL_DEDUCTION_TAKEN_AS_CAPTURED');
    if (deductions.some(e => e.deduction_type === 'home_office')) warnings.push('HOME_OFFICE_TAKEN_AS_CAPTURED');
    if (rental || business) warnings.push('RENTAL_OR_BUSINESS_EXPENSES_NOT_DETAILED');
    if (foreignIncome) warnings.push('FOREIGN_TAX_CREDIT_NOT_APPLIED');
    if (raCarriedFwd > 0) warnings.push('RETIREMENT_EXCESS_CARRIED_FORWARD');
    if (donCarriedFwd > 0) warnings.push('DONATIONS_EXCESS_CARRIED_FORWARD');
    if (qme > 0 && fees === 0) warnings.push('MEDICAL_EXPENSES_WITHOUT_SCHEME_FEES');

    const assumptions = [
        'Interest is treated as SA-source (exemption applies); foreign interest belongs under Foreign income.',
        'Dividends are treated as local dividends (exempt); foreign dividends belong under Foreign income.',
        'Medical deduction entries are treated as qualifying out-of-pocket medical expenses; scheme fees come from the Tax inputs.',
        'Employer-paid medical and retirement contributions must already be in the IRP5 income and in the fees / contributions captured.',
        'Capital gain = the year\'s net gain after primary-residence and other exclusions; the annual exclusion is applied here.',
        'Travel: fixed (IRP5 3701) and taxable reimbursive (IRP5 3702) allowances against a logbook per vehicle (SARS cost scale or actual costs), or the simplified rate for a reimbursive allowance with no other compensation. Non-taxable reimbursive amounts (3703) must not be captured as income.',
        'Assessed losses brought forward, lump sums and foreign tax credits are not modelled.',
    ];

    return {
        age, date_of_birth: dob,
        gross_income_total:        grossIncome,
        taxable_income_total:      r2(grossIncome - interestExempt - dividendsExempt - cgtExclusion),
        deduction_total:           r2(travel.deduction + otherDeductions + raAllowed + donAllowed),
        taxable_after_deductions:  taxableIncome,
        normal_tax_before_rebates: normalTax,
        primary_rebate:            primary,
        secondary_rebate:          secondary,
        tertiary_rebate:           tertiary,
        medical_tax_credit:        mtcUsed,
        additional_medical_credit: amtcUsed,
        tax_after_rebates:         taxAfterCredits,
        paye_withheld:             payeWithheld,
        provisional_tax_paid:      provisional,
        estimated_tax_payable:     payable,
        estimated_refund:          refund,
        detail: {
            remuneration, interest_exempt: interestExempt, dividends_exempt: dividendsExempt,
            other_deductions: otherDeductions, retirement_claimed: raClaimed, retirement_allowed: raAllowed,
            retirement_carried_forward: raCarriedFwd, taxable_capital_gain: taxableCapitalGain,
            donations_claimed: donClaimed, donations_allowed: donAllowed, donations_carried_forward: donCarriedFwd,
            medical_scheme_fees_credit_full: mtc, additional_medical_credit_full: amtc,
            tax_after_rebates_before_credits: taxAfterRebates,
            travel_allowance: travelAllowance, travel_method: travel.method, travel_rate_per_km: travel.rate_per_km,
            travel_claim: travel.claim, travel_deduction: travel.deduction,
            travel_remuneration_share: travel.remuneration_share, remuneration_for_retirement: remunerationForRetirement,
            travel_simplified: travel.simplified,
            travel_vehicles: travel.vehicles.map(v => ({ label: v.label, method: v.method, claim: v.claim, rate_per_km: v.rate_per_km })),
        },
        warning_flags:     warnings,
        calculation_lines: lines,
        assumptions,
    };
}

// ─── Tax inputs (stored in practice_individual_tax_returns.settings.tax_inputs) ─

const TAX_INPUT_FIELDS = {
    date_of_birth:            'date',
    medical_months:           'int0_12',
    medical_dependants:       'int0_20',
    medical_scheme_fees:      'money',
    disability:               'bool',
    provisional_tax_paid:     'money',
    retirement_carry_forward: 'money',
    donations_carry_forward:  'money',
};

/** Validate + normalise tax inputs from a request body. Returns { inputs } or { error }. */
function normaliseTaxInputs(body) {
    const out = {};
    for (const [k, kind] of Object.entries(TAX_INPUT_FIELDS)) {
        let v = body ? body[k] : undefined;
        if (v === undefined || v === null || v === '') { out[k] = kind === 'bool' ? false : null; continue; }
        if (kind === 'date') {
            if (!validIso(String(v))) return { error: `${k} must be a date (YYYY-MM-DD)` };
            out[k] = String(v);
        } else if (kind === 'bool') {
            out[k] = v === true || v === 'true' || v === 1 || v === '1';
        } else {
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) return { error: `${k} must be a number of 0 or more` };
            if (kind === 'int0_12' && (!Number.isInteger(n) || n > 12)) return { error: `${k} must be a whole number from 0 to 12` };
            if (kind === 'int0_20' && (!Number.isInteger(n) || n > 20)) return { error: `${k} must be a whole number from 0 to 20` };
            out[k] = kind === 'money' ? r2(n) : n;
        }
    }
    try {
        // Vehicles: `vehicles` (array) — or `travel` (one vehicle, older screens)
        const raw = body && Array.isArray(body.vehicles) ? body.vehicles : (body && body.travel ? [body.travel] : []);
        if (raw.length > MAX_VEHICLES) throw new Error(`At most ${MAX_VEHICLES} vehicles`);
        out.vehicles = raw.map((v, i) => normaliseVehicle(v, i)).filter(Boolean);
        out.reimbursive = normaliseReimbursive(body ? body.reimbursive : null);
    } catch (e) {
        return { error: e.message };
    }
    return { inputs: out };
}

const TRAVEL_COST_KEYS = ['fuel', 'maintenance', 'insurance', 'licence', 'finance_charges', 'lease', 'wear_and_tear'];
const MAX_VEHICLES = 5;

function nonNegOrNull(label, v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a number of 0 or more`);
    return n;
}
const isFalse = v => v === false || v === 'false' || v === 0 || v === '0';
const isTrue  = v => v === true || v === 'true' || v === 1 || v === '1';

/** One vehicle of the travel logbook. null when nothing captured. Throws on invalid input. */
function normaliseVehicle(t, i) {
    if (!t || typeof t !== 'object') return null;
    const p = `Vehicle ${i + 1}: `;
    const out = {
        label:         t.label ? String(t.label).trim().slice(0, 60) : null,
        method:        t.method === 'actual' ? 'actual' : 'deemed',
        vehicle_value: nonNegOrNull(p + 'vehicle value', t.vehicle_value),
        days_used:     nonNegOrNull(p + 'days used', t.days_used),
        total_km:      nonNegOrNull(p + 'total km', t.total_km),
        business_km:   nonNegOrNull(p + 'business km', t.business_km),
        fuel_borne:        !isFalse(t.fuel_borne),
        maintenance_borne: !isFalse(t.maintenance_borne),
        actual_costs: {},
    };
    if (out.days_used != null && (!Number.isInteger(out.days_used) || out.days_used > 365)) throw new Error(p + 'days used must be a whole number from 0 to 365');
    if (out.total_km != null && out.business_km != null && out.business_km > out.total_km) throw new Error(p + 'business km cannot be more than total km');
    const costs = t.actual_costs || {};
    for (const k of TRAVEL_COST_KEYS) { const v = nonNegOrNull(p + k.replace(/_/g, ' '), costs[k]); if (v != null) out.actual_costs[k] = r2(v); }
    const empty = out.vehicle_value == null && out.total_km == null && out.business_km == null && Object.keys(out.actual_costs).length === 0;
    return empty ? null : out;
}

/** Reimbursive allowance details (business km for it, simplified-rate election). */
function normaliseReimbursive(r) {
    if (!r || typeof r !== 'object') return null;
    const out = {
        business_km:        nonNegOrNull('Reimbursive business km', r.business_km),
        simplified:         isTrue(r.simplified),
        other_compensation: isTrue(r.other_compensation),
    };
    return out.business_km == null && !out.simplified && !out.other_compensation ? null : out;
}

module.exports = {
    calculateIndividualTax,
    normaliseTaxInputs,
    medicalSchemeFeesCredit,
    additionalMedicalCredit,
    travelDeduction,
    vehicleClaim,
    TRAVEL_COST_KEYS,
    MAX_VEHICLES,
    dobFromSaId,
    ageAtYearEnd,
    yearEnd,
    TAX_INPUT_FIELDS,
};
