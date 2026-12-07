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
