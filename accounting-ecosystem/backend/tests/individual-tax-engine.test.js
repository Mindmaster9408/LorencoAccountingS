/**
 * Firmflow — individual income tax engine (2026-12-07).
 * Golden cases worked out by hand from the SARS published tables
 * (brackets, rebates, medical credits, interest exemption, CGT, s11F, s18A).
 * Pure: no database. Fictional figures only.
 */
const { getConstants, computeTaxFromBrackets, SUPPORTED_TAX_YEARS } = require('../modules/practice/individual-tax-constants');
const E = require('../modules/practice/individual-tax-engine');

const calc = (taxYear, { income = [], deductions = [], inputs = {}, idNumber = null } = {}) =>
    E.calculateIndividualTax({ taxYear, constants: getConstants(taxYear), income, deductions, inputs, idNumber });
const inc = (income_type, gross_amount, tax_withheld = 0) => ({ income_type, gross_amount, tax_withheld });
const ded = (deduction_type, amount) => ({ deduction_type, amount });

function withLuhn(twelve) {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
        let d = Number(twelve[11 - i]);
        if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
    }
    return twelve + String((10 - (sum % 10)) % 10);
}

describe('tax tables', () => {
    test('supported years are 2023–2027; an unknown year has no figures (no silent fallback)', () => {
        expect(SUPPORTED_TAX_YEARS).toEqual([2023, 2024, 2025, 2026, 2027]);
        expect(getConstants(2028)).toBeNull();
        expect(() => E.calculateIndividualTax({ taxYear: 2028, constants: null })).toThrow(/2028/);
    });
    test('2023 rebates are the 2023 figures (were 2022 figures before)', () => {
        expect(getConstants(2023).rebates).toEqual({ primary: 16425, secondary: 9000, tertiary: 2997 });
    });
    test('2027 = Budget 2026 figures', () => {
        const c = getConstants(2027);
        expect(c.rebates).toEqual({ primary: 17820, secondary: 9765, tertiary: 3249 });
        expect(c.medical_credits_monthly).toEqual({ main_and_first_dependant: 376, additional_dependant: 254 });
        expect(c.retirement.cap).toBe(430000);
        expect(c.cgt.annual_exclusion).toBe(50000);
        expect(getConstants(2026).retirement.cap).toBe(350000);
        expect(getConstants(2026).cgt.annual_exclusion).toBe(40000);
    });
    test('bracket boundaries match SARS "base + rate × amount above"', () => {
        const b = getConstants(2027).brackets;
        expect(computeTaxFromBrackets(245100, b)).toBe(44118);
        expect(computeTaxFromBrackets(245101, b)).toBe(44118.26);
        expect(computeTaxFromBrackets(1878600, b)).toBe(666339);
        expect(computeTaxFromBrackets(0, b)).toBe(0);
    });
    test('thresholds: tax at the threshold is nil after rebates', () => {
        for (const y of SUPPORTED_TAX_YEARS) {
            const c = getConstants(y);
            const tax = computeTaxFromBrackets(c.thresholds.below_65, c.brackets);
            expect(Math.abs(tax - c.rebates.primary)).toBeLessThan(1);
        }
    });
});

describe('golden returns', () => {
    test('2026, salaried, age 40: R500 000, PAYE R90 000 → payable R10 272', () => {
        const r = calc(2026, { income: [inc('salary', 500000, 90000)], inputs: { date_of_birth: '1985-05-05' } });
        expect(r.taxable_after_deductions).toBe(500000);
        expect(r.normal_tax_before_rebates).toBe(117507);
        expect(r.tax_after_rebates).toBe(100272);
        expect(r.estimated_tax_payable).toBe(10272);
        expect(r.estimated_refund).toBe(0);
        expect(r.warning_flags).not.toContain('AGE_UNKNOWN_PRIMARY_REBATE_ONLY');
    });

    test('2027, retirement contributions above 27.5% → R165 000 allowed, R35 000 carried forward', () => {
        const r = calc(2027, { income: [inc('salary', 600000)], deductions: [ded('retirement_annuity', 200000)], inputs: { date_of_birth: '1976-01-01' } });
        expect(r.detail.retirement_allowed).toBe(165000);
        expect(r.detail.retirement_carried_forward).toBe(35000);
        expect(r.taxable_after_deductions).toBe(435000);
        expect(r.normal_tax_before_rebates).toBe(96087);
        expect(r.tax_after_rebates).toBe(78267);
        expect(r.warning_flags).toContain('RETIREMENT_EXCESS_CARRIED_FORWARD');
    });

    test('2026, age 70: interest exemption R34 500, secondary rebate, 33.3% medical rule, credits not refundable', () => {
        const r = calc(2026, {
            income: [inc('pension', 200000, 15000), inc('interest', 50000)],
            deductions: [ded('medical', 5000)],
            inputs: { date_of_birth: '1955-06-01', medical_scheme_fees: 60000, medical_months: 12, medical_dependants: 1 },
        });
        expect(r.age).toBe(70);
        expect(r.detail.interest_exempt).toBe(34500);
        expect(r.taxable_after_deductions).toBe(215500);
        expect(r.normal_tax_before_rebates).toBe(38790);
        expect(r.secondary_rebate).toBe(9444);
        expect(r.tertiary_rebate).toBe(0);
        expect(r.detail.tax_after_rebates_before_credits).toBe(12111);
        expect(r.detail.medical_scheme_fees_credit_full).toBe(8736);
        expect(r.detail.additional_medical_credit_full).toBe(12917.74);
        expect(r.medical_tax_credit).toBe(8736);
        expect(r.additional_medical_credit).toBe(3375);
        expect(r.tax_after_rebates).toBe(0);
        expect(r.estimated_refund).toBe(15000);
    });

    test('2026, under 65: 25% medical rule above 7.5% of taxable income', () => {
        const r = calc(2026, {
            income: [inc('salary', 300000)],
            deductions: [ded('medical', 20000)],
            inputs: { date_of_birth: '1996-03-10', medical_scheme_fees: 30000, medical_months: 12, medical_dependants: 0 },
        });
        expect(r.normal_tax_before_rebates).toBe(59032);
        expect(r.medical_tax_credit).toBe(4368);
        expect(r.additional_medical_credit).toBe(2507);
        expect(r.tax_after_rebates).toBe(34922);
    });

    test('2027, capital gain R150 000 (R50 000 exclusion, 40%) and s18A donations capped at 10%', () => {
        const r = calc(2027, {
            income: [inc('salary', 400000), inc('capital_gain', 150000)],
            deductions: [ded('donations', 60000)],
            inputs: { date_of_birth: '1981-07-07' },
        });
        expect(r.detail.taxable_capital_gain).toBe(40000);
        expect(r.detail.donations_allowed).toBe(44000);
        expect(r.detail.donations_carried_forward).toBe(16000);
        expect(r.taxable_after_deductions).toBe(396000);
        expect(r.normal_tax_before_rebates).toBe(83997);
        expect(r.tax_after_rebates).toBe(66177);
    });

    test('local dividends are exempt; below the threshold no tax is due', () => {
        const r = calc(2026, { income: [inc('salary', 90000), inc('dividends', 40000)], inputs: { date_of_birth: '1990-01-01' } });
        expect(r.taxable_after_deductions).toBe(90000);
        expect(r.tax_after_rebates).toBe(0);
    });

    test('provisional tax paid is subtracted', () => {
        const r = calc(2026, { income: [inc('business', 500000)], inputs: { date_of_birth: '1985-05-05', provisional_tax_paid: 60000 } });
        expect(r.tax_after_rebates).toBe(100272);
        expect(r.estimated_tax_payable).toBe(40272);
        expect(r.warning_flags).toContain('MISSING_IRP5_INCOME_ENTRY');
    });

    test('unknown age → primary rebate only, with a warning', () => {
        const r = calc(2026, { income: [inc('pension', 200000)] });
        expect(r.age).toBeNull();
        expect(r.secondary_rebate).toBe(0);
        expect(r.warning_flags).toContain('AGE_UNKNOWN_PRIMARY_REBATE_ONLY');
    });

    test('75 and older gets both secondary and tertiary rebates and the 65+ interest exemption', () => {
        const r = calc(2027, { income: [inc('pension', 250000), inc('interest', 30000)], inputs: { date_of_birth: '1945-01-01' } });
        expect(r.age).toBe(82);
        expect(r.secondary_rebate).toBe(9765);
        expect(r.tertiary_rebate).toBe(3249);
        expect(r.detail.interest_exempt).toBe(30000);
    });
});

describe('travel allowance logbook (phase 2)', () => {
    const car = (o = {}) => Object.assign({ method: 'deemed', vehicle_value: 350000, total_km: 40000, business_km: 16000 }, o);

    test('2026 cost scale: R350 000 car, 16 000 of 40 000 km → R86 557.20, tax follows', () => {
        // band R300 001–R400 000: fixed 111 273, fuel 191.4c, maintenance 71.4c
        // 111 273 × 16 000/40 000 = 44 509.20; (1.914 + 0.714) × 16 000 = 42 048 → 86 557.20
        const r = calc(2026, { income: [inc('salary', 480000), inc('travel_allowance', 120000)], inputs: { date_of_birth: '1985-05-05', travel: car() } });
        expect(r.detail.travel_deduction).toBe(86557.2);
        expect(r.detail.travel_rate_per_km).toBe(5.4098);
        expect(r.detail.travel_remuneration_share).toBe(0.8);
        expect(r.taxable_after_deductions).toBe(513442.8);
        expect(r.normal_tax_before_rebates).toBe(121706.41);
        expect(r.tax_after_rebates).toBe(104471.41);
        expect(r.warning_flags).not.toContain('TRAVEL_ALLOWANCE_NO_LOGBOOK');
    });

    test('2027: part year (146 days), maintenance plan, 90% business → 20% remuneration share', () => {
        // band ≤ R230 000: fixed 68 487 × 146/365 = 27 394.80 → × 9 000/10 000 = 24 655.32; fuel 1.484 × 9 000 = 13 356 → 38 011.32
        const r = calc(2027, {
            income: [inc('salary', 300000), inc('travel_allowance', 60000)],
            inputs: { date_of_birth: '1985-05-05', travel: car({ vehicle_value: 200000, days_used: 146, total_km: 10000, business_km: 9000, maintenance_borne: false }) },
        });
        expect(r.detail.travel_deduction).toBe(38011.32);
        expect(r.detail.travel_remuneration_share).toBe(0.2);
        expect(r.detail.remuneration_for_retirement).toBe(312000);
    });

    test('the deduction never exceeds the allowance', () => {
        const r = calc(2026, { income: [inc('salary', 480000), inc('travel_allowance', 20000)], inputs: { travel: car() } });
        expect(r.detail.travel_claim).toBe(86557.2);
        expect(r.detail.travel_deduction).toBe(20000);
    });

    test('actual-cost method: business share of the actual costs', () => {
        const r = calc(2026, {
            income: [inc('salary', 400000), inc('travel_allowance', 100000)],
            inputs: { travel: { method: 'actual', total_km: 50000, business_km: 20000,
                actual_costs: { fuel: 30000, maintenance: 10000, insurance: 12000, wear_and_tear: 48000 } } },
        });
        expect(r.detail.travel_deduction).toBe(40000);
        expect(r.detail.travel_method).toBe('actual');
    });

    test('allowance without a logbook → fully taxable, with a warning', () => {
        const r = calc(2026, { income: [inc('salary', 400000), inc('travel_allowance', 50000)] });
        expect(r.detail.travel_deduction).toBe(0);
        expect(r.taxable_after_deductions).toBe(450000);
        expect(r.warning_flags).toContain('TRAVEL_ALLOWANCE_NO_LOGBOOK');
    });

    // Gazette scales, R350 000 car, 16 000 of 40 000 km, full year, fuel + maintenance borne:
    //   2025 (Notice 4456): 113 436 × 0.4 = 45 374.40 + (1.979 + 0.693) × 16 000 = 42 752 → 88 126.40
    //   2024 (Notice 3112): 110 554 × 0.4 = 44 221.60 + (1.846 + 0.659) × 16 000 = 40 080 → 84 301.60
    //   2023 (GN 1848, R285 001–R380 000 band): 96 197 × 0.4 = 38 478.80 + (1.718 + 0.615) × 16 000 = 37 328 → 75 806.80
    test.each([[2025, 88126.4], [2024, 84301.6], [2023, 75806.8]])('%i Gazette cost scale: R350 000 car → R%d', (year, expected) => {
        const r = calc(year, { income: [inc('salary', 400000), inc('travel_allowance', 100000)], inputs: { travel: car() } });
        expect(r.detail.travel_deduction).toBe(expected);
        expect(r.warning_flags).not.toContain('TRAVEL_COST_SCALE_NOT_LOADED_FOR_YEAR');
    });

    test('2023 uses R95 000 bands: R95 000 is band 1, R95 001 band 2, above R665 000 = last band', () => {
        const scale = getConstants(2023).travel_cost_scale;
        const one = (value) => E.vehicleClaim({ method: 'deemed', vehicle_value: value, total_km: 10000, business_km: 10000 }, scale, 0);
        expect(one(95000).claim).toBe(47096);   // 29 836 + (131.7c + 40.9c = 172.6c) × 10 000 km = R17 260
        expect(one(95001).claim).toBe(72699);   // 52 889 + 198.1c × 10 000 = R19 810
        expect(one(900000).claim).toBe(191381);  // 159 031 + 323.5c × 10 000 = R32 350
    });

    test('a year without a cost scale refuses the deemed method; actual still works', () => {
        const deemed = E.travelDeduction({ allowance: 100000, travel: car(), scale: null });
        expect(deemed.deduction).toBe(0);
        expect(deemed.warnings).toContain('TRAVEL_COST_SCALE_NOT_LOADED_FOR_YEAR');
        const actual = E.travelDeduction({ allowance: 100000, scale: null,
            travel: { method: 'actual', total_km: 10000, business_km: 5000, actual_costs: { fuel: 20000 } } });
        expect(actual.deduction).toBe(10000);
    });

    test('above the top band uses the top band (2027 maintenance 126.9c as printed)', () => {
        const t = E.travelDeduction({ allowance: 999999, travel: car({ vehicle_value: 1000000, total_km: 10000, business_km: 10000 }), scale: getConstants(2027).travel_cost_scale });
        expect(t.band.maint).toBe(126.9);
        expect(t.claim).toBe(237679 + (2.201 + 1.269) * 10000);
    });

    test('logbook without an allowance, and a double claim, are flagged', () => {
        const a = calc(2026, { income: [inc('salary', 400000)], inputs: { travel: car() } });
        expect(a.warning_flags).toContain('TRAVEL_LOGBOOK_WITHOUT_ALLOWANCE');
        const b = calc(2026, { income: [inc('salary', 480000), inc('travel_allowance', 120000)], deductions: [ded('travel', 5000)], inputs: { travel: car() } });
        expect(b.warning_flags).toContain('TRAVEL_CLAIMED_TWICE_LOGBOOK_AND_MANUAL');
    });

    test('travel inputs are validated (vehicles array; a single `travel` still accepted)', () => {
        expect(E.normaliseTaxInputs({ travel: { total_km: 100, business_km: 200 } }).error).toMatch(/Vehicle 1: business km cannot be more/);
        expect(E.normaliseTaxInputs({ vehicles: [car(), { days_used: 400, total_km: 1 }] }).error).toMatch(/Vehicle 2: days used .* 0 to 365/);
        expect(E.normaliseTaxInputs({ vehicles: [{ vehicle_value: -1 }] }).error).toMatch(/0 or more/);
        expect(E.normaliseTaxInputs({ vehicles: [1, 2, 3, 4, 5, 6].map(() => car()) }).error).toMatch(/At most 5/);
        expect(E.normaliseTaxInputs({ travel: {} }).inputs.vehicles).toEqual([]);
        const ok = E.normaliseTaxInputs({ travel: { method: 'actual', total_km: '1000', business_km: '500', fuel_borne: 'false', actual_costs: { fuel: '123.456', bogus: 5 } } }).inputs.vehicles[0];
        expect(ok).toMatchObject({ method: 'actual', total_km: 1000, business_km: 500, fuel_borne: false, actual_costs: { fuel: 123.46 } });
        expect(ok.actual_costs.bogus).toBeUndefined();
        expect(E.normaliseTaxInputs({ reimbursive: { business_km: '5000', simplified: 'true' } }).inputs.reimbursive)
            .toEqual({ business_km: 5000, simplified: true, other_compensation: false });
        expect(E.normaliseTaxInputs({ reimbursive: {} }).inputs.reimbursive).toBeNull();
    });

    test('two vehicles: claims add up, limited to the allowance; business share over both', () => {
        const vehicles = [car({ label: 'Bakkie' }), { method: 'actual', label: 'Sedan', total_km: 10000, business_km: 5000, actual_costs: { fuel: 20000 } }];
        const r = calc(2026, { income: [inc('salary', 400000), inc('travel_allowance', 200000)], inputs: { vehicles } });
        expect(r.detail.travel_method).toBe('multiple');
        expect(r.detail.travel_vehicles.map(v => v.claim)).toEqual([86557.2, 10000]);
        expect(r.detail.travel_deduction).toBe(96557.2);
        expect(r.detail.travel_remuneration_share).toBe(0.8);   // 21 000 / 50 000 km = 42% business
        const capped = calc(2026, { income: [inc('salary', 400000), inc('travel_allowance', 50000)], inputs: { vehicles } });
        expect(capped.detail.travel_deduction).toBe(50000);
    });
});

describe('simplified rate (reimbursive allowance, no other compensation)', () => {
    test('2027: 5 000 km × 495c = R24 750; excess over the rate counts as remuneration', () => {
        const r = calc(2027, { income: [inc('salary', 300000), inc('reimbursive_travel', 30000)],
            inputs: { reimbursive: { business_km: 5000, simplified: true } } });
        expect(r.detail.travel_simplified).toBe(true);
        expect(r.detail.travel_deduction).toBe(24750);
        expect(r.detail.remuneration_for_retirement).toBe(305250);
        expect(r.taxable_after_deductions).toBe(305250);
        expect(r.calculation_lines.some(l => /simplified rate/.test(l.label))).toBe(true);
    });
    test('2026 rate is 476c', () => {
        const r = calc(2026, { income: [inc('salary', 300000), inc('reimbursive_travel', 10000)],
            inputs: { reimbursive: { business_km: 1000, simplified: true } } });
        expect(r.detail.travel_deduction).toBe(4760);
    });
    test('limited to the reimbursive allowance', () => {
        const r = calc(2027, { income: [inc('salary', 300000), inc('reimbursive_travel', 10000)],
            inputs: { reimbursive: { business_km: 5000, simplified: true } } });
        expect(r.detail.travel_claim).toBe(24750);
        expect(r.detail.travel_deduction).toBe(10000);
    });
    test('refused when a fixed allowance or other compensation is paid → logbook instead', () => {
        const a = calc(2027, { income: [inc('salary', 300000), inc('travel_allowance', 20000), inc('reimbursive_travel', 10000)],
            inputs: { reimbursive: { business_km: 5000, simplified: true } } });
        expect(a.warning_flags).toContain('TRAVEL_SIMPLIFIED_NOT_ALLOWED_OTHER_COMPENSATION');
        expect(a.warning_flags).toContain('TRAVEL_ALLOWANCE_NO_LOGBOOK');
        expect(a.detail.travel_deduction).toBe(0);
        const b = calc(2027, { income: [inc('salary', 300000), inc('reimbursive_travel', 10000)],
            inputs: { reimbursive: { business_km: 5000, simplified: true, other_compensation: true }, vehicles: [{ method: 'actual', total_km: 10000, business_km: 5000, actual_costs: { fuel: 8000 } }] } });
        expect(b.warning_flags).toContain('TRAVEL_SIMPLIFIED_NOT_ALLOWED_OTHER_COMPENSATION');
        expect(b.detail.travel_deduction).toBe(4000);   // logbook used instead
    });
    test.each([[2025, 4840], [2024, 4640], [2023, 4180]])('%i Gazette simplified rate: 1 000 km → R%d', (year, expected) => {
        // 484c (Notice 4456) / 464c (Notice 3112) / 418c (GN 1848)
        const r = calc(year, { income: [inc('salary', 300000), inc('reimbursive_travel', 10000)],
            inputs: { reimbursive: { business_km: 1000, simplified: true } } });
        expect(r.detail.travel_method).toBe('simplified');
        expect(r.detail.travel_deduction).toBe(expected);
    });
    test('a year without a loaded simplified rate refuses it', () => {
        const r = E.travelDeduction({ reimbursive: 10000, reimb: { business_km: 1000, simplified: true }, scale: null, simplifiedRateC: null });
        expect(r.warnings).toContain('TRAVEL_SIMPLIFIED_RATE_NOT_LOADED_FOR_YEAR');
        expect(r.deduction).toBe(0);
    });
});

describe('age and inputs', () => {
    test('date of birth from a valid SA ID number; age on the last day of February', () => {
        const id1955 = withLuhn('550601580008');
        expect(E.dobFromSaId(id1955, 2026)).toBe('1955-06-01');
        expect(E.dobFromSaId(withLuhn('050301580008'), 2026)).toBe('2005-03-01');
        expect(E.dobFromSaId('123', 2026)).toBeNull();
        expect(E.ageAtYearEnd('1961-02-28', 2026)).toBe(65);
        expect(E.ageAtYearEnd('1961-03-01', 2026)).toBe(64);
        expect(E.yearEnd(2024)).toBe('2024-02-29');
        const r = calc(2026, { income: [inc('pension', 200000)], idNumber: id1955 });
        expect(r.age).toBe(70);
        expect(r.secondary_rebate).toBe(9444);
    });
    test('an ID number with a wrong check digit is not used', () => {
        const good = withLuhn('550601580008');
        const bad = good.slice(0, 12) + String((Number(good[12]) + 1) % 10);
        expect(E.dobFromSaId(bad, 2026)).toBeNull();
    });
    test('normaliseTaxInputs validates', () => {
        expect(E.normaliseTaxInputs({ medical_months: 13 }).error).toMatch(/0 to 12/);
        expect(E.normaliseTaxInputs({ medical_scheme_fees: -1 }).error).toMatch(/0 or more/);
        expect(E.normaliseTaxInputs({ date_of_birth: '1990-02-30' }).error).toMatch(/date/);
        const ok = E.normaliseTaxInputs({ medical_months: '12', medical_scheme_fees: '1234.567', disability: 'true' });
        expect(ok.inputs).toMatchObject({ medical_months: 12, medical_scheme_fees: 1234.57, disability: true, date_of_birth: null });
    });
    test('medical scheme fees credit: first two persons at the main rate, others at the additional rate', () => {
        const rates = getConstants(2027).medical_credits_monthly;
        expect(E.medicalSchemeFeesCredit(12, 0, rates)).toBe(4512);
        expect(E.medicalSchemeFeesCredit(12, 1, rates)).toBe(9024);
        expect(E.medicalSchemeFeesCredit(6, 3, rates)).toBe((752 + 2 * 254) * 6);
        expect(E.medicalSchemeFeesCredit(0, 3, rates)).toBe(0);
    });
});
