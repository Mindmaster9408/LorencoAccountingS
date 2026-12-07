/* =============================================================
   Individual Income Tax Constants — SA (SARS) per year of assessment

   Year key = the year of assessment's END year (SARS naming):
     2026 = 1 March 2025 – 28 February 2026.

   Sources (checked 2026-12-07):
     • SARS "Rates of Tax for Individuals" page (brackets, rebates, thresholds)
     • SARS "Medical Tax Credit Rates" page
     • SARS "Interest and dividends" + "Capital Gains Tax" pages
     • SARS Budget 2026 Tax Guide (2027 year: retirement cap R430 000,
       CGT annual exclusion R50 000)

   Bracket rule (exactly as SARS prints it):
     tax = base + rate × (taxable income − above)
     e.g. 2027: "R44 118 + 26% of taxable income above R245 100"
   `above` is the SARS "above" figure (the previous band's top), NOT the
   band's first rand — using the first rand (245 101) under-taxes by 26c.

   To add a new year: copy the previous block, update every figure from the
   SARS pages above, and add a golden case to tests/individual-tax-engine.test.js.
   A year that is not in this table is REFUSED by the engine (no silent
   fallback to another year's figures).
   ============================================================= */
'use strict';

const CONSTANTS_VERSION = 'IT-2026-12-07';

// Shared by every year since 2014 unless a year overrides it.
const INTEREST_EXEMPTION = { below_65: 23800, age_65_plus: 34500 };
const CGT_INCLUSION_RATE = 0.40;
const DONATIONS_PCT      = 0.10;
const RETIREMENT_PCT     = 0.275;

const BRACKETS_2024_TO_2026 = [
    { above: 0,       to: 237100,  base: 0,      rate: 0.18 },
    { above: 237100,  to: 370500,  base: 42678,  rate: 0.26 },
    { above: 370500,  to: 512800,  base: 77362,  rate: 0.31 },
    { above: 512800,  to: 673000,  base: 121475, rate: 0.36 },
    { above: 673000,  to: 857900,  base: 179147, rate: 0.39 },
    { above: 857900,  to: 1817000, base: 251258, rate: 0.41 },
    { above: 1817000, to: null,    base: 644489, rate: 0.45 },
];

function year(version, o) {
    return Object.assign({
        version,
        interest_exemption: INTEREST_EXEMPTION,
        cgt: { annual_exclusion: 40000, inclusion_rate: CGT_INCLUSION_RATE },
        retirement: { pct: RETIREMENT_PCT, cap: 350000 },
        donations_pct: DONATIONS_PCT,
    }, o);
}

const TAX_YEAR_CONSTANTS = {

    // ── 2023 (1 March 2022 – 28 February 2023) ──────────────────────────────
    2023: year('2023-v2', {
        brackets: [
            { above: 0,       to: 226000,  base: 0,      rate: 0.18 },
            { above: 226000,  to: 353100,  base: 40680,  rate: 0.26 },
            { above: 353100,  to: 488700,  base: 73726,  rate: 0.31 },
            { above: 488700,  to: 641400,  base: 115762, rate: 0.36 },
            { above: 641400,  to: 817600,  base: 170734, rate: 0.39 },
            { above: 817600,  to: 1731600, base: 239452, rate: 0.41 },
            { above: 1731600, to: null,    base: 614192, rate: 0.45 },
        ],
        // v1 had the 2022 rebates (15 714 / 8 613 / 2 871) — corrected 2026-12-07
        rebates: { primary: 16425, secondary: 9000, tertiary: 2997 },
        medical_credits_monthly: { main_and_first_dependant: 347, additional_dependant: 234 },
        thresholds: { below_65: 91250, age_65_74: 141250, age_75_plus: 157900 },
    }),

    // ── 2024 (1 March 2023 – 29 February 2024) ──────────────────────────────
    2024: year('2024-v2', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
    }),

    // ── 2025 (1 March 2024 – 28 February 2025) — SARS: no changes ───────────
    2025: year('2025-v2', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
    }),

    // ── 2026 (1 March 2025 – 28 February 2026) — SARS: no changes ───────────
    2026: year('2026-v2', {
        brackets: BRACKETS_2024_TO_2026,
        rebates: { primary: 17235, secondary: 9444, tertiary: 3145 },
        medical_credits_monthly: { main_and_first_dependant: 364, additional_dependant: 246 },
        thresholds: { below_65: 95750, age_65_74: 148217, age_75_plus: 165689 },
    }),

    // ── 2027 (1 March 2026 – 28 February 2027) — Budget 2026 ────────────────
    2027: year('2027-v1', {
        brackets: [
            { above: 0,       to: 245100,  base: 0,      rate: 0.18 },
            { above: 245100,  to: 383100,  base: 44118,  rate: 0.26 },
            { above: 383100,  to: 530200,  base: 79998,  rate: 0.31 },
            { above: 530200,  to: 695800,  base: 125599, rate: 0.36 },
            { above: 695800,  to: 887000,  base: 185215, rate: 0.39 },
            { above: 887000,  to: 1878600, base: 259783, rate: 0.41 },
            { above: 1878600, to: null,    base: 666339, rate: 0.45 },
        ],
        rebates: { primary: 17820, secondary: 9765, tertiary: 3249 },
        medical_credits_monthly: { main_and_first_dependant: 376, additional_dependant: 254 },
        thresholds: { below_65: 99000, age_65_74: 153250, age_75_plus: 171300 },
        cgt: { annual_exclusion: 50000, inclusion_rate: CGT_INCLUSION_RATE },
        retirement: { pct: RETIREMENT_PCT, cap: 430000 },
    }),
};

const SUPPORTED_TAX_YEARS = Object.keys(TAX_YEAR_CONSTANTS).map(Number);

// Kept for the screens that pre-fill a year; NEVER used as a calculation fallback.
const DEFAULT_TAX_YEAR = 2026;

/** Figures for a year of assessment, or null when the year is not supported. */
function getConstants(taxYear) {
    return TAX_YEAR_CONSTANTS[Number(taxYear)] || null;
}

/**
 * Normal tax from a SARS bracket table. Accepts { above } (SARS wording) and,
 * for older DB rows, { from } (treated the same way).
 */
function computeTaxFromBrackets(taxableIncome, brackets) {
    if (!(taxableIncome > 0) || !Array.isArray(brackets) || brackets.length === 0) return 0;
    const sorted = brackets.slice().sort((a, b) => lowerOf(a) - lowerOf(b));
    for (let i = sorted.length - 1; i >= 0; i--) {
        const b = sorted[i];
        const lo = lowerOf(b);
        if (taxableIncome > lo || (i === 0)) {
            return Math.round((b.base + (taxableIncome - lo) * b.rate) * 100) / 100;
        }
    }
    return 0;
}
function lowerOf(b) { return Number(b.above != null ? b.above : b.from) || 0; }

module.exports = {
    TAX_YEAR_CONSTANTS,
    SUPPORTED_TAX_YEARS,
    DEFAULT_TAX_YEAR,
    CONSTANTS_VERSION,
    getConstants,
    computeTaxFromBrackets,
};
